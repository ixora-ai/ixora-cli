import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Asserts the `metrics` subcommands against agno 3.0's refresh contract:
//   * refresh prints the recalculated day table, "already up to date" for an
//     empty list, and a warning (never a success line) for already_running
//   * --background passes through to the SDK and prints the started status
//   * refresh-status renders the status detail
//   * --json emits the raw body
//   * get --user-id threads userId through client.metrics.get

const getFn = vi.fn();
const refreshFn = vi.fn();
const refreshStatusFn = vi.fn();

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
    metrics = {
      get: getFn,
      refresh: refreshFn,
      refreshStatus: refreshStatusFn,
    };
  }
  class StubError extends Error {}
  return {
    AgentOSClient,
    APIError: StubError,
    AuthenticationError: StubError,
    BadRequestError: StubError,
    InternalServerError: StubError,
    NotFoundError: StubError,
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

const BASE = ["--url", "http://test"];
const DAY = {
  id: "2026-09-04_daily",
  date: "2026-09-04T00:00:00",
  agent_runs_count: 3,
  team_runs_count: 1,
  workflow_runs_count: 0,
  users_count: 2,
};

async function run(args: string[]): Promise<void> {
  const program = createProgram();
  await program.parseAsync(["node", "ixora", "metrics", ...args, ...BASE]);
}

describe("metrics refresh", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const stdout = () => stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
  const stderr = () => stderrSpy.mock.calls.map((c) => String(c[0])).join("");

  it("prints the refreshed days as the metrics table", async () => {
    refreshFn.mockResolvedValue([DAY]);
    await run(["refresh", "-o", "table"]);

    expect(refreshFn).toHaveBeenCalledWith({
      dbId: undefined,
      background: false,
    });
    expect(stdout()).toMatch(/AGENT_RUNS/);
    expect(stdout()).toMatch(/2026-09-04/);
    expect(stderr()).not.toMatch(/Success:/);
  });

  it("reports already up to date for an empty list", async () => {
    refreshFn.mockResolvedValue([]);
    await run(["refresh", "-o", "table"]);

    expect(stdout()).toBe("");
    expect(stderr()).toMatch(/Success:.*already up to date/);
  });

  it("warns instead of succeeding when a refresh is already running", async () => {
    refreshFn.mockResolvedValue({
      status: "already_running",
      message: "A metrics refresh is already in progress",
    });
    await run(["refresh", "-o", "table"]);

    expect(stdout()).toBe("");
    expect(stderr()).toMatch(/Warning:.*already in progress/);
    expect(stderr()).toMatch(/refresh-status/);
    expect(stderr()).not.toMatch(/Success:/);
  });

  it("exits 1 when metrics are disabled or the refresh failed, in a table and in JSON", async () => {
    for (const status of ["disabled", "failed"]) {
      for (const format of ["table", "json"]) {
        process.exitCode = 0;
        stderrSpy.mockClear();
        refreshFn.mockResolvedValue({ status, message: "Metrics calculation is turned off" });
        await run(["refresh", "-o", format]);
        expect(stderr()).not.toMatch(/Success:/);
        if (format === "table") expect(stderr()).toMatch(/Error: Metrics calculation is turned off\./);
        expect(process.exitCode).toBe(1);
      }
    }
  });

  it("--background passes through and prints the started status", async () => {
    refreshFn.mockResolvedValue({
      status: "started",
      message: "Metrics refresh started in background",
    });
    await run(["refresh", "--background", "-o", "table"]);

    expect(refreshFn).toHaveBeenCalledWith({
      dbId: undefined,
      background: true,
    });
    expect(stderr()).toMatch(/Success:.*started in background/);
    expect(stderr()).toMatch(/refresh-status/);
  });

  it("-o json emits the raw body", async () => {
    refreshFn.mockResolvedValue([DAY]);
    await run(["refresh", "-o", "json"]);

    expect(stdout()).toBe(`${JSON.stringify([DAY], null, 2)}\n`);
    expect(stderr()).toBe("");
  });
});

describe("metrics refresh-status", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders the status detail and passes --db-id through", async () => {
    refreshStatusFn.mockResolvedValue({
      status: "completed",
      started_at: "2026-09-04T10:00:00Z",
      finished_at: "2026-09-04T10:00:02Z",
      error: null,
    });
    await run(["refresh-status", "--db-id", "ai_x", "-o", "table"]);

    expect(refreshStatusFn).toHaveBeenCalledWith({ dbId: "ai_x" });
    const out = stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(out).toMatch(/Status:[^\n]*completed/);
    expect(out).toMatch(/Finished At:[^\n]*2026-09-04T10:00:02Z/);
  });
});

describe("metrics get --user-id", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("threads userId through client.metrics.get", async () => {
    getFn.mockResolvedValue({ metrics: [DAY] });
    await run(["get", "--user-id", "key-1", "-o", "table"]);

    expect(getFn).toHaveBeenCalledWith({
      startingDate: undefined,
      endingDate: undefined,
      userId: "key-1",
      dbId: undefined,
    });
  });
});
