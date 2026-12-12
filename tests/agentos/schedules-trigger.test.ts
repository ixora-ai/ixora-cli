import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Asserts `schedules trigger` honours agno's blocking trigger contract (the
// route returns only once the run is terminal, polling every 30 s):
//   * without --timeout the trigger call goes through a client sized to the
//     schedule's own timeout_seconds plus one poll interval of slack
//   * with --timeout the user's bound wins and the shared client is reused
//   * a request timeout on the trigger call says the run continues
//     server-side and names `schedules runs <id>` instead of the generic API
//     error — no Success line, exit 1
//   * a timeout on the preceding schedule fetch stays the generic API error:
//     nothing was triggered, so there is no run to point at
//   * --dry-run still verifies the schedule and never triggers

const ctorFn = vi.fn();
const getFn = vi.fn();
const triggerFn = vi.fn();

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
    schedules = { get: getFn, trigger: triggerFn };
    constructor(options: unknown) {
      ctorFn(options);
    }
  }
  class APIError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  }
  class StubError extends Error {}
  return {
    AgentOSClient,
    APIError,
    AuthenticationError: StubError,
    BadRequestError: StubError,
    InternalServerError: StubError,
    NotFoundError: StubError,
    RateLimitError: StubError,
    RemoteServerUnavailableError: StubError,
    UnprocessableEntityError: StubError,
  };
});

const pollFn = vi.fn();
vi.mock("../../src/lib/agentos-background.js", () => ({ pollBackgroundRun: pollFn }));
vi.mock("../../src/lib/agentos-background-runs.js", () => ({ trackBackgroundRun: vi.fn() }));

const { APIError } = await import("@ibm/agentos-sdk");
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import(
  "../../src/lib/agentos-context.js"
);

const BASE = ["--url", "http://test"];
const SCHEDULE = {
  id: "sch-1",
  name: "nightly",
  cron: "0 2 * * *",
  cron_expr: "0 2 * * *",
  endpoint: "/agents/x/runs",
  method: "POST",
  enabled: true,
  timeout_seconds: 600,
};
const RUN = {
  id: "srun-1",
  schedule_id: "sch-1",
  attempt: 1,
  status: "success",
  run_id: "run-1",
  triggered_at: 1_756_000_000,
};

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

async function run(args: string[]): Promise<void> {
  const program = createProgram();
  await program.parseAsync(["node", "ixora", "schedules", ...args, ...BASE]);
}

function timeoutsPassedToClients(): number[] {
  // Each client also builds a non-retrying twin (maxRetries 0) for requests
  // other than GET; count the clients the command asked for.
  return ctorFn.mock.calls
    .map((c) => c[0] as { timeout: number; maxRetries?: number })
    .filter((options) => options.maxRetries !== 0)
    .map((options) => options.timeout);
}

describe("schedules trigger", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.env.IXORA_FEATURE_SCHEDULES = "1";
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    ctorFn.mockReset();
    getFn.mockReset();
    getFn.mockResolvedValue(SCHEDULE);
    triggerFn.mockReset();
    triggerFn.mockResolvedValue(RUN);
    stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    delete process.env.IXORA_FEATURE_SCHEDULES;
    process.exitCode = 0;
    vi.restoreAllMocks();
  });

  it("waits for the schedule's timeout_seconds plus poll slack by default", async () => {
    await run(["trigger", "sch-1", "-o", "table"]);

    expect(getFn).toHaveBeenCalledWith("sch-1");
    expect(triggerFn).toHaveBeenCalledWith("sch-1");
    // Shared client at the CLI default, then the one-off trigger client at
    // (600 + 60) s.
    expect(timeoutsPassedToClients()).toEqual([60_000, 660_000]);

    const stdout = stripAnsi(
      stdoutSpy.mock.calls.map((c) => String(c[0])).join(""),
    );
    expect(stdout).toMatch(/^Run ID:\s+srun-1$/m);
    expect(stdout).toMatch(/^Status:\s+success$/m);
    const stderr = stripAnsi(
      stderrSpy.mock.calls.map((c) => String(c[0])).join(""),
    );
    expect(stderr).toMatch(/^Success: Schedule triggered\.$/m);
    expect(process.exitCode).toBe(0);
  });

  it("exits 1 when the fire is refused, in a table and in JSON", async () => {
    const refused = {
      ...RUN,
      status: "failed",
      status_code: 409,
      run_id: null,
      error: JSON.stringify({ detail: "Agent x was applied before its sources were stored with the version. Apply its manifest again.", error_id: "agent_needs_apply" }),
    };
    triggerFn.mockResolvedValue(refused);
    for (const format of ["table", "json"]) {
      process.exitCode = 0;
      stderrSpy.mockClear();
      await run(["trigger", "sch-1", "-o", format]);
      const stderr = stripAnsi(stderrSpy.mock.calls.map((c) => String(c[0])).join(""));
      expect(stderr).toContain("Error: Schedule run failed (HTTP 409): Agent x was applied before its sources were stored with the version. Apply its manifest again.");
      expect(stderr).not.toContain("Schedule triggered");
      expect(process.exitCode).toBe(1);
    }
  });

  it("exits 4 and names the paused run's approval, in a table and in JSON", async () => {
    triggerFn.mockResolvedValue({ ...RUN, status: "paused", session_id: "s-1" });
    pollFn.mockResolvedValue({ status: "PAUSED" });
    for (const format of ["table", "json"]) {
      process.exitCode = 0;
      stderrSpy.mockClear();
      pollFn.mockClear();
      await run(["trigger", "sch-1", "-o", format]);
      const stderr = stripAnsi(stderrSpy.mock.calls.map((c) => String(c[0])).join(""));
      expect(stderr).toContain("Schedule sch-1 run is waiting for approval.");
      expect(stderr).not.toContain("Schedule triggered");
      expect(pollFn).toHaveBeenCalledWith(expect.anything(), "agent", "x", "run-1", "s-1");
      expect(process.exitCode).toBe(4);
    }
  });

  it("applies a --json field list", async () => {
    await run(["trigger", "sch-1", "--json", "id,status"]);
    const stdout = stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(JSON.parse(stdout)).toEqual({ id: "srun-1", status: "success" });
  });

  it("keeps an explicit --timeout as the bound", async () => {
    await run(["trigger", "sch-1", "--timeout", "5"]);

    expect(triggerFn).toHaveBeenCalledWith("sch-1");
    expect(timeoutsPassedToClients()).toEqual([5_000]);
  });

  it("names the follow-up when the wait runs out", async () => {
    triggerFn.mockRejectedValue(
      new APIError(0, "Request timed out after 660000ms"),
    );

    await run(["trigger", "sch-1"]);

    const stderr = stripAnsi(
      stderrSpy.mock.calls.map((c) => String(c[0])).join(""),
    );
    expect(stderr).toMatch(
      /^Error: Timed out waiting for the run to finish; the schedule is still running server-side\./m,
    );
    expect(stderr).toMatch(/ixora schedules runs sch-1/);
    expect(stderr).toMatch(/--timeout <seconds>/);
    expect(stderr).not.toMatch(/Success/);
    expect(stderr).not.toMatch(/API error \(0\)/);
    expect(process.exitCode).toBe(1);
  });

  it("reports a timeout on the schedule fetch as a plain API error", async () => {
    getFn.mockRejectedValue(
      new APIError(0, "Request timed out after 60000ms"),
    );

    await expect(run(["trigger", "sch-1"])).rejects.toThrow("__exit__");

    expect(triggerFn).not.toHaveBeenCalled();
    const stderr = stripAnsi(
      stderrSpy.mock.calls.map((c) => String(c[0])).join(""),
    );
    expect(stderr).toMatch(
      /^Error: API error \(0\): Request timed out after 60000ms$/m,
    );
    expect(stderr).not.toMatch(/still running server-side/);
    expect(stderr).not.toMatch(/ixora schedules runs/);
    expect(process.exitCode).toBe(1);
  });

  it("still routes other failures through handleError", async () => {
    triggerFn.mockRejectedValue(new APIError(409, "Schedule is disabled"));

    await expect(run(["trigger", "sch-1"])).rejects.toThrow("__exit__");

    const stderr = stripAnsi(
      stderrSpy.mock.calls.map((c) => String(c[0])).join(""),
    );
    expect(stderr).toMatch(/^Error: API error \(409\): Schedule is disabled$/m);
  });

  it("--dry-run verifies the schedule and never triggers", async () => {
    await run(["trigger", "sch-1", "--dry-run"]);

    expect(getFn).toHaveBeenCalledWith("sch-1");
    expect(triggerFn).not.toHaveBeenCalled();
    const stdout = stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(JSON.parse(stdout)).toEqual({
      dry_run: true,
      action: "schedules.trigger",
      target: "sch-1",
    });
  });
});
