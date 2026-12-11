import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Asserts the schedules projections carry agno 3.0's provenance fields:
//   * get renders Owner, Managed By, Target (<type>:<id>) and Disabled Reason
//   * get leaves Target blank for rows that have no target_type/target_id
//   * list rows (and therefore `list --json`) include user_id and disabled_reason

const getFn = vi.fn();
const listFn = vi.fn();

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
    schedules = { get: getFn, list: listFn };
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
const FIXTURE = {
  id: "sch-1",
  name: "nightly",
  user_id: "key-1",
  managed_by: "agent-builder",
  cron: "0 2 * * *",
  cron_expr: "0 2 * * *",
  endpoint: "/agents/x/runs",
  method: "POST",
  enabled: false,
  disabled_reason: "target_archived:agent:x",
  target_type: "agent",
  target_id: "x",
  timezone: "UTC",
  next_run_at: null,
  created_at: 1_756_000_000,
};

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

async function run(args: string[]): Promise<void> {
  const program = createProgram();
  await program.parseAsync(["node", "ixora", "schedules", ...args, ...BASE]);
}

describe("schedules provenance projection", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.env.IXORA_FEATURE_SCHEDULES = "1";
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
    delete process.env.IXORA_FEATURE_SCHEDULES;
    vi.restoreAllMocks();
  });

  const stdout = () =>
    stripAnsi(stdoutSpy.mock.calls.map((c) => String(c[0])).join(""));

  it("get renders owner, managed_by, target and disabled_reason", async () => {
    getFn.mockResolvedValue(FIXTURE);
    await run(["get", "sch-1", "-o", "table"]);

    const out = stdout();
    expect(out).toMatch(/^Owner:\s+key-1$/m);
    expect(out).toMatch(/^Cron:\s+0 2 \* \* \*$/m);
    expect(out).toMatch(/^Managed By:\s+agent-builder$/m);
    expect(out).toMatch(/^Target:\s+agent:x$/m);
    expect(out).toMatch(/^Enabled:\s+false$/m);
    expect(out).toMatch(/^Disabled Reason:\s+target_archived:agent:x$/m);
  });

  it("get leaves Target blank when the row has no target", async () => {
    const { target_type: _t, target_id: _i, ...untargeted } = FIXTURE;
    getFn.mockResolvedValue({ ...untargeted, disabled_reason: null });
    await run(["get", "sch-1", "-o", "table"]);

    const out = stdout();
    expect(out).toMatch(/^Target:\s*$/m);
    expect(out).toMatch(/^Disabled Reason:\s*$/m);
  });

  it("get -o json shows the cron expression as cron only", async () => {
    getFn.mockResolvedValue(FIXTURE);
    await run(["get", "sch-1", "-o", "json"]);

    const shown = JSON.parse(stdout()) as Record<string, unknown>;
    expect(shown.cron).toBe("0 2 * * *");
    expect(shown).not.toHaveProperty("cron_expr");
  });

  it("list rows carry user_id and disabled_reason", async () => {
    listFn.mockResolvedValue({
      data: [FIXTURE],
      meta: { page: 1, limit: 20, total_pages: 1, total_count: 1 },
    });
    await run(["list", "-o", "json"]);

    const rows = (JSON.parse(stdout()) as { data: Record<string, unknown>[] })
      .data;
    expect(rows[0]).toMatchObject({
      id: "sch-1",
      cron: "0 2 * * *",
      user_id: "key-1",
      disabled_reason: "target_archived:agent:x",
    });
  });
});
