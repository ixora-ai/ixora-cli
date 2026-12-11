import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Regression coverage for #69: `<resource> cancel <id> <run_id>` must not
// report success for a run that does not exist. The AgentOS cancel endpoint
// stores a cancellation *intent* and returns HTTP 200 unconditionally, so the
// CLI now GETs the run first (using the session_id from --session-id or the
// background-run cache) and only cancels a run that is real and still active.

const tmpHome = mkdtempSync(join(tmpdir(), "ixora-cancel-verify-"));
mkdirSync(join(tmpHome, ".ixora"), { recursive: true });

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/constants.js")
  >("../../src/lib/constants.js");
  return { ...actual, IXORA_DIR: join(tmpHome, ".ixora") };
});

// A real class so `isNotFoundError`'s `instanceof NotFoundError` matches the
// instances thrown from the tests (both resolve to this mocked export).
class NotFoundError extends Error {}

const requestFn = vi.fn();

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    agents = {
      get: vi.fn().mockResolvedValue({ id: "demo-agent" }),
    };
    teams = {
      get: vi.fn().mockResolvedValue({ id: "demo-team" }),
    };
    workflows = {
      get: vi.fn().mockResolvedValue({ id: "demo-wf" }),
    };
  }
  class StubError extends Error {}
  class APIError extends Error {
    status: number;
    constructor(status: number, message = "") {
      super(message);
      this.status = status;
    }
  }
  return {
    AgentOSClient,
    APIError,
    AuthenticationError: StubError,
    BadRequestError: StubError,
    InternalServerError: StubError,
    NotFoundError,
    RateLimitError: StubError,
    RemoteServerUnavailableError: StubError,
    UnprocessableEntityError: StubError,
  };
});

const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import(
  "../../src/lib/agentos-context.js"
);
const { writeBackgroundRun, listBackgroundRuns, deleteBackgroundRun } =
  await import("../../src/lib/agentos-background-runs.js");

type BgState = Parameters<typeof writeBackgroundRun>[0];

function cacheRun(overrides: Partial<BgState> = {}): void {
  writeBackgroundRun({
    run_id: "run-1",
    resource_type: "agent",
    resource_id: "demo-agent",
    session_id: "sess-1",
    status: "RUNNING",
    prompt: "do a thing",
    started_at: new Date().toISOString(),
    bypass_confirmations: false,
    ...overrides,
  });
}

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | undefined;
}

async function run(argv: string[]): Promise<RunResult> {
  process.exitCode = 0;
  resetClient();
  clearAgentOSContext();
  const stdoutSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation(() => true);
  const stderrSpy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation(() => true);
  const program = createProgram();
  await program.parseAsync([
    "node",
    "ixora",
    ...argv,
    "--url",
    "http://test",
  ]);
  const stdout = stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
  const stderr = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
  stdoutSpy.mockRestore();
  stderrSpy.mockRestore();
  return { stdout, stderr, code: process.exitCode };
}

/** The cancel POSTs the CLI sent (the SDK's `request` is the mock). */
function cancelCalls(): unknown[][] {
  return requestFn.mock.calls.filter((call) => call[0] === "POST");
}

describe("`<resource> cancel` verifies the run before reporting success (#69)", () => {
  beforeEach(() => {
    // `workflows` is feature-gated (disabled by default in CI); enable it so
    // the workflows subcommands mount.
    process.env.IXORA_FEATURE_WORKFLOWS = "1";
    requestFn.mockReset();
    for (const r of listBackgroundRuns()) deleteBackgroundRun(r.run_id);
  });

  afterEach(() => {
    delete process.env.IXORA_FEATURE_WORKFLOWS;
    for (const r of listBackgroundRuns()) deleteBackgroundRun(r.run_id);
  });

  it("errors on a fabricated run_id with no cache entry and never cancels", async () => {
    const { stderr, code } = await run([
      "agents",
      "cancel",
      "demo-agent",
      "totally-bogus-run-id",
    ]);

    expect(code).toBe(1);
    // Assert the uncolored message body separately from the `Error:` prefix,
    // which chalk may wrap in ANSI codes under FORCE_COLOR.
    expect(stderr).toMatch(/Error:/);
    // Without a session id the CLI cannot read the run, so it says that,
    // not that the run does not exist, and where to find the session.
    expect(stderr).toContain("The CLI has no session id for run 'totally-bogus-run-id'");
    expect(stderr).not.toContain("not found");
    expect(stderr).toContain(
      "ixora sessions list --type agent --component-id demo-agent",
    );
    expect(stderr).toContain(
      "ixora agents cancel demo-agent totally-bogus-run-id --session-id <session_id>",
    );
    expect(stderr).not.toMatch(/Success:/);
    expect(cancelCalls()).toEqual([]);
    // The cancel endpoint must never be probed for an unverifiable run.
    expect(requestFn).not.toHaveBeenCalled();
  });

  it("cancels a cached, still-active run and reports success", async () => {
    cacheRun({ run_id: "run-active", status: "RUNNING" });
    requestFn.mockResolvedValue({
      status: "RUNNING",
      run_id: "run-active",
      session_id: "sess-1",
    });

    const { stderr, code } = await run([
      "agents",
      "cancel",
      "demo-agent",
      "run-active",
    ]);

    expect(code).toBe(0);
    // The cancel names the run's session: AgentOS refuses a member's cancel
    // without it under user isolation.
    expect(cancelCalls()).toEqual([
      ["POST", "/agents/demo-agent/runs/run-active/cancel?session_id=sess-1"],
    ]);
    expect(stderr).toMatch(/Success:/);
    expect(stderr).toContain(
      "Cancelled run run-active for agent demo-agent",
    );
  });

  it("errors when the server reports the run does not exist (404) and never cancels", async () => {
    cacheRun({ run_id: "run-gone", status: "RUNNING" });
    requestFn.mockRejectedValue(new NotFoundError("Run not found"));

    const { stderr, code } = await run([
      "agents",
      "cancel",
      "demo-agent",
      "run-gone",
    ]);

    expect(code).toBe(1);
    expect(stderr).toMatch(/Error:/);
    expect(stderr).toContain(
      "Run 'run-gone' not found for agent 'demo-agent'.",
    );
    expect(cancelCalls()).toEqual([]);
  });

  it("errors when the run is already in a terminal state (no-op) and never cancels", async () => {
    cacheRun({ run_id: "run-done", status: "COMPLETED" });
    requestFn.mockResolvedValue({ status: "COMPLETED", run_id: "run-done" });

    const { stderr, code } = await run([
      "agents",
      "cancel",
      "demo-agent",
      "run-done",
    ]);

    expect(code).toBe(1);
    expect(stderr).toMatch(/Error:/);
    expect(stderr).toContain(
      "Run 'run-done' for agent 'demo-agent' is already COMPLETED; nothing to cancel.",
    );
    expect(cancelCalls()).toEqual([]);
  });

  it("verifies via --session-id when the run is not in the local cache", async () => {
    requestFn.mockResolvedValue({ status: "RUNNING", run_id: "run-remote" });

    const { stderr, code } = await run([
      "agents",
      "cancel",
      "demo-agent",
      "run-remote",
      "--session-id",
      "sess-remote",
    ]);

    expect(code).toBe(0);
    // The GET used the supplied session_id, then the cancel fired.
    expect(requestFn).toHaveBeenCalledWith(
      "GET",
      expect.stringContaining("session_id=sess-remote"),
    );
    expect(cancelCalls()).toEqual([
      ["POST", "/agents/demo-agent/runs/run-remote/cancel?session_id=sess-remote"],
    ]);
    expect(stderr).toMatch(/Success:/);
    expect(stderr).toContain("Cancelled run run-remote");
  });

  it("applies the same guard to `teams cancel`", async () => {
    const { stderr, code } = await run([
      "teams",
      "cancel",
      "demo-team",
      "bogus-team-run",
    ]);

    expect(code).toBe(1);
    expect(stderr).toMatch(/Error:/);
    // Without a session id the CLI cannot read the run, so it says that,
    // not that the run does not exist, and where to find the session.
    expect(stderr).toContain("The CLI has no session id for run 'bogus-team-run'");
    expect(stderr).not.toContain("not found");
    expect(stderr).toContain(
      "ixora sessions list --type team --component-id demo-team",
    );
    expect(stderr).toContain(
      "ixora teams cancel demo-team bogus-team-run --session-id <session_id>",
    );
    expect(cancelCalls()).toEqual([]);
  });

  it("applies the same guard to `workflows cancel`", async () => {
    const { stderr, code } = await run([
      "workflows",
      "cancel",
      "demo-wf",
      "bogus-wf-run",
    ]);

    expect(code).toBe(1);
    expect(stderr).toMatch(/Error:/);
    // Without a session id the CLI cannot read the run, so it says that,
    // not that the run does not exist, and where to find the session.
    expect(stderr).toContain("The CLI has no session id for run 'bogus-wf-run'");
    expect(stderr).not.toContain("not found");
    expect(stderr).toContain(
      "ixora sessions list --type workflow --component-id demo-wf",
    );
    expect(stderr).toContain(
      "ixora workflows cancel demo-wf bogus-wf-run --session-id <session_id>",
    );
    expect(cancelCalls()).toEqual([]);
  });

  it("still emits the dry-run plan without cancelling", async () => {
    const { stdout, code } = await run([
      "agents",
      "cancel",
      "demo-agent",
      "run-1",
      "--dry-run",
    ]);

    expect(code).toBe(0);
    const plan = JSON.parse(stdout);
    expect(plan).toMatchObject({
      action: "agents.cancel",
      target: "demo-agent",
      payload: { run_id: "run-1" },
    });
    expect(cancelCalls()).toEqual([]);
  });
});
