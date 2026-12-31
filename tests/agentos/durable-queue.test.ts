import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Background runs on an AgentOS with agno's durable queue
// (QueueConfig(durable=True)): approving a paused run goes through the queue,
// a PENDING run names the run it waits behind, and a full queue refuses a
// start with 429.

const requestFn = vi.fn();
const agentContinueFn = vi.fn();
const teamContinueFn = vi.fn();
const workflowContinueFn = vi.fn();

vi.mock("@ibm/agentos-sdk", async (importOriginal) => {
  class AgentOSClient {
    request = requestFn;
    agents = { continue: agentContinueFn };
    teams = { continue: teamContinueFn };
    workflows = { continue: workflowContinueFn };
  }
  return {
    ...(await importOriginal<typeof import("@ibm/agentos-sdk")>()),
    AgentOSClient,
  };
});

const tmpHome = mkdtempSync(join(tmpdir(), "ixora-durable-queue-"));
mkdirSync(join(tmpHome, ".ixora"), { recursive: true });

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/constants.js")
  >("../../src/lib/constants.js");
  return { ...actual, IXORA_DIR: join(tmpHome, ".ixora") };
});

const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import(
  "../../src/lib/agentos-context.js"
);
const { writeBackgroundRun, listBackgroundRuns, deleteBackgroundRun } =
  await import("../../src/lib/agentos-background-runs.js");
const { mergePausedRun, readPausedRun, listPausedRuns, deletePausedRun } = await import(
  "../../src/lib/agentos-paused-runs.js"
);
const { ConflictError, RateLimitError } = await import(
  "@ibm/agentos-sdk"
);

// agno 3.2's details (os/job_queue.py, routers/*/router.py).
const QUEUE_409 = new ConflictError(
  "Run run-1 was submitted through the durable queue; continue it with background=true (the queue owns its continuations). If background=true cannot find the run, its row is missing while the ticket survives: cancel the run and requeue the ticket from the /queue operations surface.",
);
const QUEUED_409 = new ConflictError(
  "A continuation of run run-1 is already queued or executing; poll the run or attach via a background=true continue",
);
// agno 3.3.3: a queue worker still holds the run.
const WORKER_409 = new ConflictError(
  "Run run-1 is executing on a queue worker; poll the run. If that worker was lost, the run is retried or marked failed within 60 seconds of its last sign of life, and can be continued then.",
  undefined,
  { "retry-after": "2" },
);
const QUEUED = { run_id: "run-1", session_id: "sess-1", status: "PENDING" };

const PENDING_TOOL = {
  tool_call_id: "tc-1",
  tool_name: "end_job",
  tool_args: { job: "123456/QUSER/NIGHTLY" },
  requires_confirmation: true,
  confirmed: null,
};
const PAUSED = {
  run_id: "run-1",
  session_id: "sess-1",
  status: "PAUSED",
  tools: [PENDING_TOOL],
};

function seed(
  bypass: boolean,
  kind: "agent" | "team" | "workflow" = "agent",
  resourceId = "ag-1",
): void {
  writeBackgroundRun({
    run_id: "run-1",
    resource_type: kind,
    resource_id: resourceId,
    session_id: "sess-1",
    status: "PENDING",
    prompt: "end the nightly job",
    started_at: new Date().toISOString(),
    bypass_confirmations: bypass,
  });
}

async function run(...args: string[]): Promise<void> {
  await createProgram().parseAsync([
    "node",
    "ixora",
    ...args,
    "--url",
    "http://test",
  ]);
}

/** Route client.request by method + path prefix. */
function serve(
  handler: (method: string, path: string) => unknown,
): void {
  requestFn.mockImplementation(async (method: string, path: string) => {
    const result = handler(method, path);
    if (result instanceof Error) throw result;
    return result;
  });
}

describe("background runs on a durable-queue AgentOS", () => {
  let stdout: string[];
  let stderr: string[];
  let originalExitCode: number | string | undefined;
  /** The waits between polls, in ms. Each one passes at once. */
  let waits: number[];

  beforeEach(() => {
    waits = [];
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms = 0) => {
      waits.push(ms);
      return realSetTimeout(fn, 0);
    }) as never);
    resetClient();
    clearAgentOSContext();
    requestFn.mockReset();
    agentContinueFn.mockReset();
    teamContinueFn.mockReset();
    workflowContinueFn.mockReset();
    for (const r of listBackgroundRuns()) deleteBackgroundRun(r.run_id);
    for (const r of listPausedRuns()) deletePausedRun(r.run_id);
    // `workflows` is feature-gated; enable it so its subcommands mount.
    process.env.IXORA_FEATURE_WORKFLOWS = "1";
    originalExitCode = process.exitCode;
    process.exitCode = 0;
    stdout = [];
    stderr = [];
    vi.spyOn(process.stdout, "write").mockImplementation((s) => {
      stdout.push(String(s));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((s) => {
      stderr.push(String(s));
      return true;
    });
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("process.exit");
    }) as never);
  });

  afterEach(() => {
    delete process.env.IXORA_FEATURE_WORKFLOWS;
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
  });

  it("runs --watch approves once through the queue and waits out the still-PAUSED row", async () => {
    seed(true);
    agentContinueFn.mockRejectedValue(QUEUE_409);
    const polls = [PAUSED, PAUSED, { ...PAUSED, status: "COMPLETED", tools: [] }];
    serve((method, path) => {
      if (method === "GET") return polls.shift();
      if (path.endsWith("/continue")) {
        return { run_id: "run-1", session_id: "sess-1", status: "PENDING" };
      }
      return new Error(`unexpected ${method} ${path}`);
    });

    await run("agents", "runs", "run-1", "--watch", "--interval", "1");

    expect(agentContinueFn).toHaveBeenCalledOnce();
    const continues = requestFn.mock.calls.filter((c) =>
      String(c[1]).endsWith("/continue"),
    );
    expect(continues).toHaveLength(1);
    const form = (continues[0]![2] as { body: FormData }).body;
    expect(form.get("background")).toBe("true");
    expect(form.get("session_id")).toBe("sess-1");
    expect(stderr.join("")).toContain("(approval queued)");
    expect(process.exitCode).toBe(0);
  });

  it("runs --watch shows the run a PENDING run waits on", async () => {
    seed(false);
    const polls = [
      { run_id: "run-1", status: "PENDING", waiting_on: "run-0" },
      { run_id: "run-1", status: "COMPLETED", content: "done" },
    ];
    serve(() => polls.shift());

    await run("agents", "runs", "run-1", "--watch", "--interval", "1");

    expect(stderr.join("")).toContain(
      "[poll] status=PENDING  (waiting on run run-0)",
    );
    expect(process.exitCode).toBe(0);
  });

  it("a single poll in a table names the run it waits on", async () => {
    seed(false);
    serve(() => ({ run_id: "run-1", status: "PENDING", waiting_on: "run-0" }));

    await run("agents", "runs", "run-1", "-o", "table");

    expect(stdout.join("")).toContain("status: PENDING\nwaiting on run: run-0\n");
    expect(process.exitCode).toBe(0);
  });

  it("a full job queue refuses a background start with a clear message and exit 2", async () => {
    serve(() => new RateLimitError("Job queue is full"));

    await expect(
      run("agents", "run", "ag-1", "end the nightly job", "--background"),
    ).rejects.toThrow("process.exit");

    expect(stderr.join("")).toContain(
      "The instance's job queue is full, so the run was not started.",
    );
    expect(process.exitCode).toBe(2);
    expect(listBackgroundRuns()).toHaveLength(0);
  });

  it("agents continue --confirm --stream on a queued run continues it in the background", async () => {
    mergePausedRun({
      agent_id: "ag-1",
      run_id: "run-1",
      session_id: "sess-1",
      resource_type: "agent",
      paused_at: new Date().toISOString(),
      tools: [PENDING_TOOL],
    });
    agentContinueFn.mockRejectedValue(QUEUE_409);
    serve(() => ({ run_id: "run-1", session_id: "sess-1", status: "PENDING" }));

    await run("agents", "continue", "run-1", "--confirm", "--stream", "-o", "json");

    expect(agentContinueFn.mock.calls[0]![2]).toMatchObject({ stream: true });
    const [method, path, options] = requestFn.mock.calls[0]!;
    expect([method, path]).toEqual(["POST", "/agents/ag-1/runs/run-1/continue"]);
    const form = (options as { body: FormData }).body;
    expect(form.get("background")).toBe("true");
    expect(form.get("stream")).toBe("false");
    expect(JSON.parse(form.get("tools") as string)[0]).toMatchObject({
      tool_call_id: "tc-1",
      confirmed: true,
    });
    expect(JSON.parse(stdout.join(""))).toMatchObject({ status: "PENDING" });
    expect(process.exitCode).toBe(0);
  });
  it("agents continue on a queued run it has no background cache for makes the run pollable", async () => {
    mergePausedRun({
      agent_id: "ag-1",
      run_id: "run-1",
      session_id: "sess-1",
      resource_type: "agent",
      paused_at: new Date().toISOString(),
      prompt: "end the nightly job",
      tools: [PENDING_TOOL],
    });
    agentContinueFn.mockRejectedValue(QUEUE_409);
    serve(() => QUEUED);

    await run("agents", "continue", "run-1", "--confirm", "--stream", "-o", "table");

    expect(stdout.join("")).toBe("status: PENDING\n");
    expect(stderr.join("")).toContain("Poll:   ixora agents runs run-1");
    expect(process.exitCode).toBe(0);
    expect(readPausedRun("run-1")).toBeNull();
    expect(listBackgroundRuns()).toEqual([
      expect.objectContaining({
        run_id: "run-1",
        resource_type: "agent",
        resource_id: "ag-1",
        session_id: "sess-1",
        status: "PENDING",
        prompt: "end the nightly job",
        bypass_confirmations: false,
      }),
    ]);

    // The poll it names now resolves the run.
    stdout = [];
    serve(() => ({ ...QUEUED, status: "COMPLETED", content: "done" }));
    await run("agents", "runs", "run-1", "-o", "table");
    expect(requestFn).toHaveBeenLastCalledWith(
      "GET",
      "/agents/ag-1/runs/run-1?session_id=sess-1",
    );
    expect(stdout.join("")).toContain("status: COMPLETED\ndone\n");
    expect(process.exitCode).toBe(0);
  });

  it("runs --watch right after a queued continue waits for the worker instead of reporting the pause", async () => {
    mergePausedRun({
      agent_id: "ag-1",
      run_id: "run-1",
      session_id: "sess-1",
      resource_type: "agent",
      paused_at: new Date().toISOString(),
      tools: [PENDING_TOOL],
    });
    agentContinueFn.mockRejectedValue(QUEUE_409);
    serve(() => QUEUED);
    await run("agents", "continue", "run-1", "--confirm");

    // The row reads PAUSED on the approved call until the worker claims it.
    stdout = [];
    stderr = [];
    serve(() => PAUSED);
    await run("agents", "runs", "run-1", "-o", "json");
    expect(stderr.join("")).toContain("The continue is queued");
    expect(stderr.join("")).not.toContain("To confirm");
    expect(process.exitCode).toBe(0);

    stderr = [];
    const polls = [PAUSED, { ...PAUSED, status: "COMPLETED", tools: [], content: "done" }];
    serve(() => polls.shift());
    await run("agents", "runs", "run-1", "--watch", "--interval", "1");
    expect(stderr.join("")).toContain("[poll] status=PAUSED  (continuation queued)");
    expect(stderr.join("")).not.toContain("To confirm");
    expect(process.exitCode).toBe(0);

    // A pause on a new call after the continuation is a pause to act on.
    stderr = [];
    const next = { ...PENDING_TOOL, tool_call_id: "tc-2" };
    serve(() => ({ ...PAUSED, tools: [next] }));
    await run("agents", "runs", "run-1", "--watch", "--interval", "1");
    expect(stderr.join("")).toContain("To confirm");
    expect(process.exitCode).toBe(4);
  });

  it("agents continue --confirm with agent_id reads a pause it never cached from the server", async () => {
    // A Company Task's run: this machine neither started it nor saw it pause.
    agentContinueFn.mockRejectedValue(QUEUE_409);
    serve((method, path) => {
      if (method === "GET") {
        expect(path).toBe("/agents/ag-1/runs/run-1?session_id=sess-1");
        return { ...PAUSED, requirements: [{ tool_execution: PENDING_TOOL }] };
      }
      return QUEUED;
    });

    await run("agents", "continue", "ag-1", "run-1", "--confirm", "--session-id", "sess-1");

    const post = requestFn.mock.calls.find((c) => c[0] === "POST")!;
    const form = (post[2] as { body: FormData }).body;
    expect(JSON.parse(form.get("tools") as string)).toEqual([
      expect.objectContaining({ tool_call_id: "tc-1", confirmed: true }),
    ]);
    expect(JSON.parse(stdout.join(""))).toMatchObject({ status: "PENDING" });
    expect(process.exitCode).toBe(0);
  });

  it("agents continue --confirm on a run it never cached asks for the session before reading it", async () => {
    await run("agents", "continue", "ag-1", "run-1", "--confirm");

    expect(stderr.join("")).toContain(
      "Run run-1 did not pause on this machine, so the CLI does not know its session. Pass it: ixora agents continue ag-1 run-1 --confirm --session-id <session_id>",
    );
    expect(requestFn).not.toHaveBeenCalled();
    expect(agentContinueFn).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("agents continue --confirm on a run that is not paused says so", async () => {
    serve(() => ({ ...QUEUED, status: "COMPLETED" }));

    await run("agents", "continue", "ag-1", "run-1", "--confirm", "--session-id", "sess-1");

    expect(stderr.join("")).toContain("Run run-1 is not waiting for a tool confirmation (status COMPLETED).");
    expect(agentContinueFn).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("teams continue on a queued run goes through the queue and names the poll", async () => {
    teamContinueFn.mockRejectedValue(QUEUE_409);
    serve(() => QUEUED);

    await run(
      "teams", "continue", "crew", "run-1",
      "--requirements", '[{"id":"req-1"}]',
      "--session-id", "sess-1",
      "-o", "table",
    );

    const [method, path, options] = requestFn.mock.calls[0]!;
    expect([method, path]).toEqual(["POST", "/teams/crew/runs/run-1/continue"]);
    const form = (options as { body: FormData }).body;
    expect(form.get("background")).toBe("true");
    expect(form.get("requirements")).toBe('[{"id":"req-1"}]');
    expect(stdout.join("")).toBe("status: PENDING\n");
    expect(stderr.join("")).toContain("Poll:   ixora teams runs run-1");
    expect(listBackgroundRuns()[0]).toMatchObject({
      resource_type: "team",
      resource_id: "crew",
      session_id: "sess-1",
    });
    expect(process.exitCode).toBe(0);
  });

  it("workflows continue on a queued run goes through the queue and prints the 202 body as JSON", async () => {
    workflowContinueFn.mockRejectedValue(QUEUE_409);
    serve(() => QUEUED);

    await run(
      "workflows", "continue", "wf-1", "run-1", '[{"step_id":"st-1","confirmed":true}]',
      "--session-id", "sess-1",
      "-o", "json",
    );

    const [, path, options] = requestFn.mock.calls[0]!;
    expect(path).toBe("/workflows/wf-1/runs/run-1/continue");
    expect((options as { body: FormData }).body.get("step_requirements")).toBe(
      '[{"step_id":"st-1","confirmed":true}]',
    );
    expect(JSON.parse(stdout.join(""))).toEqual(QUEUED);
    expect(stderr.join("")).toContain("Poll:   ixora workflows runs run-1");
    expect(process.exitCode).toBe(0);
  });

  it("runs --watch approves a team pause once while the row still reads PAUSED", async () => {
    seed(true, "team", "crew");
    teamContinueFn.mockRejectedValue(QUEUE_409);
    const paused = {
      run_id: "run-1",
      session_id: "sess-1",
      status: "PAUSED",
      requirements: [{ id: "req-1", tool_execution: PENDING_TOOL }],
    };
    const polls = [paused, paused, { ...paused, status: "COMPLETED", requirements: [] }];
    serve((method) => (method === "GET" ? polls.shift() : QUEUED));

    await run("teams", "runs", "run-1", "--watch", "--interval", "1");

    expect(teamContinueFn).toHaveBeenCalledOnce();
    expect(stderr.join("")).toContain("(approval queued)");
    expect(process.exitCode).toBe(0);
  });

  it("runs --watch approves a workflow step once while the row still reads PAUSED", async () => {
    seed(true, "workflow", "wf-1");
    workflowContinueFn.mockRejectedValue(QUEUE_409);
    const paused = {
      run_id: "run-1",
      session_id: "sess-1",
      status: "PAUSED",
      step_requirements: [
        { step_id: "st-1", step_name: "apply", requires_confirmation: true, confirmed: null },
      ],
    };
    const polls = [paused, paused, { ...paused, status: "COMPLETED" }];
    serve((method) => (method === "GET" ? polls.shift() : QUEUED));

    await run("workflows", "runs", "run-1", "--watch", "--interval", "1");

    expect(workflowContinueFn).toHaveBeenCalledOnce();
    expect(stderr.join("")).toContain("(approval queued)");
    expect(process.exitCode).toBe(0);
  });

  it("runs --watch retries an approval the queue refuses while the run settles", async () => {
    seed(true);
    agentContinueFn
      .mockRejectedValueOnce(QUEUED_409)
      .mockRejectedValueOnce(QUEUE_409);
    const polls = [PAUSED, PAUSED, PAUSED, { ...PAUSED, status: "COMPLETED", tools: [] }];
    serve((method) => (method === "GET" ? polls.shift() : QUEUED));

    await run("agents", "runs", "run-1", "--watch", "--interval", "1");

    expect(waits.filter((ms) => ms >= 1000)).toEqual([1000, 1000]);
    expect(agentContinueFn).toHaveBeenCalledTimes(2);
    const continues = requestFn.mock.calls.filter((c) =>
      String(c[1]).endsWith("/continue"),
    );
    expect(continues).toHaveLength(1);
    expect(stderr.join("")).toContain("[poll] run is settling; retrying in 1s");
    expect(process.exitCode).toBe(0);
  });

  it("runs --watch waits the Retry-After seconds while a queue worker holds the run", async () => {
    seed(true);
    agentContinueFn.mockRejectedValueOnce(WORKER_409).mockRejectedValueOnce(QUEUE_409);
    const polls = [PAUSED, PAUSED, PAUSED, { ...PAUSED, status: "COMPLETED", tools: [] }];
    serve((method) => (method === "GET" ? polls.shift() : QUEUED));

    await run("agents", "runs", "run-1", "--watch", "--interval", "1");

    expect(waits.filter((ms) => ms >= 1000)).toEqual([2000, 1000]);
    expect(agentContinueFn).toHaveBeenCalledTimes(2);
    expect(stderr.join("")).toContain("[poll] run is settling; retrying in 2s");
    expect(process.exitCode).toBe(0);
  });
});
