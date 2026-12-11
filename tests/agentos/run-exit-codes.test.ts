import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Run exit codes and pause hints:
//   * a streamed workflow error (agno's `WorkflowError`) exits 2; a
//     `WorkflowCancelled` does not
//   * the -o json / -o compact stream branch exits 2 on the kind's error event
//   * a non-stream run that ended with status ERROR exits 2
//   * a non-stream team / workflow pause prints its own kind's hint (not only
//     agents), and never touches the agent paused-run cache

const mergePausedRunSpy = vi.fn();
vi.mock("../../src/lib/agentos-paused-runs.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/agentos-paused-runs.js")
  >("../../src/lib/agentos-paused-runs.js");
  return {
    ...actual,
    mergePausedRun: (state: unknown) => mergePausedRunSpy(state),
    writePausedRun: vi.fn(),
    readPausedRun: vi.fn().mockReturnValue(null),
    listPausedRuns: vi.fn().mockReturnValue([]),
    deletePausedRun: vi.fn(),
  };
});

const { handleStreamRun, handleNonStreamRun, EXIT_CODE_PAUSED } = await import(
  "../../src/lib/agentos-stream.js"
);
const { Command } = await import("commander");

function fakeStream(events: Array<Record<string, unknown>>) {
  async function* gen() {
    for (const event of events) yield event;
  }
  // biome-ignore lint/suspicious/noExplicitAny: test fixture stream shape
  return Object.assign(gen(), { abort: () => {} }) as any;
}

/** A command whose `-o` resolves to `format`, the way the root program does. */
function cmdWithOutput(format: string) {
  const program = new Command().option("-o, --output <format>");
  const sub = program.command("run");
  program.parse(["node", "ixora", "run", "-o", format]);
  return sub;
}

const WORKFLOW_ERROR_STREAM = [
  { event: "WorkflowStarted", run_id: "run-W1", session_id: "sess-W1" },
  { event: "WorkflowError", run_id: "run-W1", error: "step 'apply' failed" },
];

describe("run exit codes and pause hints", () => {
  let stderr: string[];
  let stdout: string[];
  let originalExitCode: number | string | undefined;

  beforeEach(() => {
    mergePausedRunSpy.mockClear();
    originalExitCode = process.exitCode;
    process.exitCode = 0;
    stderr = [];
    stdout = [];
    vi.spyOn(process.stdout, "write").mockImplementation((s) => {
      stdout.push(String(s));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((s) => {
      stderr.push(String(s));
      return true;
    });
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
  });

  it("streamed WorkflowError exits 2 and prints the error", async () => {
    await handleStreamRun(
      cmdWithOutput("table"),
      fakeStream(WORKFLOW_ERROR_STREAM),
      "workflow",
      { resourceId: "wf-1" },
    );
    expect(process.exitCode).toBe(2);
    expect(stderr.join("")).toContain("step 'apply' failed");
  });

  it("streamed WorkflowCancelled is not an error", async () => {
    await handleStreamRun(
      cmdWithOutput("table"),
      fakeStream([
        { event: "WorkflowStarted", run_id: "run-W1" },
        { event: "WorkflowCancelled", run_id: "run-W1", reason: "user" },
      ]),
      "workflow",
      { resourceId: "wf-1" },
    );
    expect(process.exitCode).toBe(0);
  });

  it("-o compact stream exits 2 on the error event and reports status ERROR", async () => {
    await handleStreamRun(
      cmdWithOutput("compact"),
      fakeStream([
        { event: "RunStarted", run_id: "run-A1", session_id: "sess-A1" },
        { event: "RunError", run_id: "run-A1", content: "model refused" },
      ]),
      "agent",
      { resourceId: "ibmi-agent" },
    );
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(stdout.join("")).status).toBe("ERROR");
  });

  it("-o json stream exits 2 on a WorkflowError", async () => {
    await handleStreamRun(
      cmdWithOutput("json"),
      fakeStream(WORKFLOW_ERROR_STREAM),
      "workflow",
      { resourceId: "wf-1" },
    );
    expect(process.exitCode).toBe(2);
  });

  it("non-stream run with status ERROR exits 2", async () => {
    await handleNonStreamRun(
      cmdWithOutput("json"),
      { result: { run_id: "run-A1", status: "ERROR", content: "boom" } },
      { resourceType: "agent", resourceId: "ibmi-agent" },
    );
    expect(process.exitCode).toBe(2);
  });

  it("non-stream COMPLETED run exits 0", async () => {
    await handleNonStreamRun(
      cmdWithOutput("json"),
      { result: { run_id: "run-A1", status: "COMPLETED", content: "ok" } },
      { resourceType: "agent", resourceId: "ibmi-agent" },
    );
    expect(process.exitCode).toBe(0);
  });

  it("non-stream team pause prints the teams-continue hint", async () => {
    await handleNonStreamRun(
      cmdWithOutput("json"),
      {
        result: {
          run_id: "run-T1",
          session_id: "sess-T1",
          status: "PAUSED",
          requirements: [
            {
              id: "req-t1",
              tool_execution: {
                tool_call_id: "tc-t1",
                tool_name: "validate_and_run_sql",
                tool_args: {},
                requires_confirmation: true,
                confirmed: null,
              },
            },
          ],
        },
      },
      { resourceType: "team", resourceId: "ibmi-team" },
    );
    expect(process.exitCode).toBe(EXIT_CODE_PAUSED);
    const hint = stderr.join("");
    expect(hint).toContain("ixora teams continue ibmi-team run-T1 --session-id sess-T1 --confirm");
    expect(hint).toContain("ixora teams continue ibmi-team run-T1 --session-id sess-T1 --reject");
    expect(hint).not.toContain("agents continue");
    expect(mergePausedRunSpy).not.toHaveBeenCalled();
  });

  it("non-stream workflow pause prints the step_requirements hint", async () => {
    await handleNonStreamRun(
      cmdWithOutput("json"),
      {
        result: {
          run_id: "run-W1",
          session_id: "sess-W1",
          status: "PAUSED",
          step_requirements: [
            { step_id: "step-apply", step_name: "apply", confirmed: null },
          ],
        },
      },
      { resourceType: "workflow", resourceId: "wf-1" },
    );
    expect(process.exitCode).toBe(EXIT_CODE_PAUSED);
    expect(stderr.join("")).toContain(
      "ixora workflows continue wf-1 run-W1 --session-id sess-W1 '<step_requirements JSON>'",
    );
    expect(mergePausedRunSpy).not.toHaveBeenCalled();
  });

  it("non-stream agent pause still caches the tools and prints the confirm hint", async () => {
    await handleNonStreamRun(
      cmdWithOutput("json"),
      {
        result: {
          run_id: "run-A1",
          session_id: "sess-A1",
          status: "PAUSED",
          tools: [
            {
              tool_call_id: "tc-1",
              tool_name: "validate_and_run_sql",
              tool_args: {},
              requires_confirmation: true,
              confirmed: null,
            },
          ],
        },
      },
      { resourceType: "agent", resourceId: "ibmi-agent", prompt: "SELECT 1" },
    );
    expect(process.exitCode).toBe(EXIT_CODE_PAUSED);
    expect(mergePausedRunSpy).toHaveBeenCalledOnce();
    expect(stderr.join("")).toContain(
      "ixora agents continue run-A1 --confirm --stream",
    );
  });
});
