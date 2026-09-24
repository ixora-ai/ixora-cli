import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// approvals list/get read agno's ApprovalResponse fields (approval_type,
// source_type + the source id, tool_name, tool_args, context) — not the
// `type` / `details` fields agno never returns.

const getFn = vi.fn();
const listFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    approvals = { get: getFn, list: listFn };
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
// agno 3.0 ApprovalResponse (os/routers/approvals/schema.py).
const APPROVAL = {
  id: "apr-1",
  run_id: "run-1",
  session_id: "sess-1",
  status: "pending",
  source_type: "agent",
  approval_type: "required",
  pause_type: "confirmation",
  tool_name: "validate_and_run_sql",
  tool_args: { statement: "DELETE FROM ACMEDEV.ORDERS" },
  agent_id: "ibmi-agent",
  requirements: [],
  context: { tool_names: ["validate_and_run_sql"] },
  created_at: 1_756_000_000,
};

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

async function run(args: string[]): Promise<void> {
  const program = createProgram();
  await program.parseAsync(["node", "ixora", "approvals", ...args, ...BASE]);
}

describe("approvals field mapping", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.env.IXORA_FEATURE_APPROVALS = "1";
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
    delete process.env.IXORA_FEATURE_APPROVALS;
    vi.restoreAllMocks();
  });

  const stdout = () =>
    stripAnsi(stdoutSpy.mock.calls.map((c) => String(c[0])).join(""));

  it("get renders type, source, tool, tool args and context", async () => {
    getFn.mockResolvedValue(APPROVAL);
    await run(["get", "apr-1", "-o", "table"]);

    const out = stdout();
    expect(out).toMatch(/^Type:\s+required$/m);
    expect(out).toMatch(/^Source:\s+agent ibmi-agent$/m);
    expect(out).toMatch(/^Run ID:\s+run-1$/m);
    expect(out).toMatch(/^Tool:\s+validate_and_run_sql$/m);
    expect(out).toContain("DELETE FROM ACMEDEV.ORDERS");
    expect(out).toMatch(/^Context:\s+\{"tool_names":\["validate_and_run_sql"\]\}$/m);
  });

  it("list rows carry approval_type, source and tool_name", async () => {
    listFn.mockResolvedValue({
      data: [{ ...APPROVAL, agent_id: null, team_id: "ibmi-team", source_type: "team" }],
      meta: { page: 1, limit: 20, total_pages: 1, total_count: 1 },
    });
    await run(["list", "-o", "json"]);

    const rows = (JSON.parse(stdout()) as { data: Record<string, unknown>[] })
      .data;
    expect(rows[0]).toMatchObject({
      id: "apr-1",
      approval_type: "required",
      source: "team ibmi-team",
      tool_name: "validate_and_run_sql",
    });
  });
});
