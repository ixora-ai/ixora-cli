import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `agents pending` re-reads each cached paused run from the instance: a run
// that has since finished (driven by --bypass-confirmations, approved
// elsewhere, cancelled) leaves the cache and the list; one the instance does
// not answer for stays.

const tmpHome = mkdtempSync(join(tmpdir(), "ixora-pending-refresh-"));
mkdirSync(join(tmpHome, ".ixora"), { recursive: true });

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/constants.js")
  >("../../src/lib/constants.js");
  return { ...actual, IXORA_DIR: join(tmpHome, ".ixora") };
});

const requestFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
  }
  class StubError extends Error {}
  return {
    AgentOSClient,
    APIError: StubError,
    AuthenticationError: StubError,
    BadRequestError: StubError,
    ConflictError: StubError,
    InternalServerError: StubError,
    NotFoundError: StubError,
    RateLimitError: StubError,
    RemoteServerUnavailableError: StubError,
    UnprocessableEntityError: StubError,
  };
});

const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");
const { writePausedRun, readPausedRun, listPausedRuns, deletePausedRun } =
  await import("../../src/lib/agentos-paused-runs.js");

function cache(runId: string): void {
  writePausedRun({
    agent_id: "ibmi-agent",
    run_id: runId,
    session_id: `sess-${runId}`,
    resource_type: "agent",
    paused_at: new Date().toISOString(),
    tools: [{ tool_call_id: "tc-1", tool_name: "validate_and_run_sql", tool_args: {} }],
  });
}

describe("agents pending", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetClient();
    clearAgentOSContext();
    requestFn.mockReset();
    process.exitCode = 0;
    outSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    for (const s of listPausedRuns()) deletePausedRun(s.run_id);
    vi.restoreAllMocks();
  });

  it("drops runs the instance reports finished and keeps paused or unanswered ones", async () => {
    cache("run-paused");
    cache("run-done");
    cache("run-cancelled");
    cache("run-elsewhere");
    requestFn.mockImplementation(async (_method: string, path: string) => {
      if (path.includes("run-paused")) return { status: "PAUSED" };
      if (path.includes("run-done")) return { status: "COMPLETED" };
      if (path.includes("run-cancelled")) return { status: "CANCELLED" };
      throw new Error("404 No runs found");
    });

    await createProgram().parseAsync([
      "node", "ixora", "agents", "pending", "-o", "json", "--url", "http://test",
    ]);

    const out = JSON.parse(outSpy.mock.calls.map((c) => String(c[0])).join(""));
    const ids = (out.data as Array<{ run_id: string }>).map((r) => r.run_id).sort();
    expect(ids).toEqual(["run-elsewhere", "run-paused"]);
    expect(readPausedRun("run-done")).toBeNull();
    expect(readPausedRun("run-cancelled")).toBeNull();
    expect(readPausedRun("run-paused")).not.toBeNull();
    expect(requestFn).toHaveBeenCalledWith(
      "GET",
      "/agents/ibmi-agent/runs/run-done?session_id=sess-run-done",
    );
    const err = errSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(err).toContain("ixora company routines runs <id>");
  });
});
