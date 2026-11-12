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

vi.mock("@worksofadam/agentos-sdk", async (importOriginal) => {
  class AgentOSClient {
    request = requestFn;
    agents = { continue: agentContinueFn };
    teams = { continue: vi.fn() };
    workflows = { continue: vi.fn() };
  }
  return {
    ...(await importOriginal<typeof import("@worksofadam/agentos-sdk")>()),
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
const { mergePausedRun } = await import("../../src/lib/agentos-paused-runs.js");

const QUEUE_409 = Object.assign(
  new Error(
    "Run run-1 was submitted through the durable queue; continue it with background=true (the queue owns its continuations).",
  ),
  { status: 409 },
);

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

function seed(bypass: boolean): void {
  writeBackgroundRun({
    run_id: "run-1",
    resource_type: "agent",
    resource_id: "ag-1",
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

  beforeEach(() => {
    resetClient();
    clearAgentOSContext();
    requestFn.mockReset();
    agentContinueFn.mockReset();
    for (const r of listBackgroundRuns()) deleteBackgroundRun(r.run_id);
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
    serve(() =>
      Object.assign(new Error("Job queue is full"), { status: 429 }),
    );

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
});
