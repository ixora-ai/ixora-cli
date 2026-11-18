import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// `sessions get` / `sessions create` fill the Type row. agno's session detail
// responses carry no type field (only list rows have session_type), so get
// derives it from the per-type id key and create echoes --type.

const getFn = vi.fn();
const createFn = vi.fn();
const requestFn = vi.fn();
const listFn = vi.fn();
const selectFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    sessions = { get: getFn, create: createFn, list: listFn };
    request = requestFn;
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
    NotFoundError: StubError,
    RateLimitError: StubError,
    RemoteServerUnavailableError: StubError,
    UnprocessableEntityError: StubError,
  };
});

vi.mock("@inquirer/prompts", () => ({
  checkbox: vi.fn(),
  confirm: vi.fn(),
  input: vi.fn(),
  password: vi.fn(),
  select: selectFn,
}));

const { APIError } = await import("@worksofadam/agentos-sdk");
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");

const BASE = ["--url", "http://test"];
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

async function run(args: string[]): Promise<void> {
  const program = createProgram();
  program.exitOverride();
  await program.parseAsync(["node", "ixora", ...args, "-o", "table", ...BASE]);
}

describe("sessions Type row", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  const stdout = () => strip(outSpy.mock.calls.map((c) => String(c[0])).join(""));

  beforeEach(() => {
    vi.clearAllMocks();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    outSpy = vi.spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["agent", { agent_session_id: "s1", agent_id: "ibmi-sysadmin" }],
    ["team", { team_id: "ibmi-ops-team" }],
    ["workflow", { workflow_id: "nightly-checks" }],
  ])("get shows Type %s from a detail response", async (type, fields) => {
    getFn.mockResolvedValueOnce({ session_id: "s1", session_name: "demo", ...fields });

    await run(["sessions", "get", "s1"]);

    expect(stdout()).toMatch(new RegExp(`Type:\\s+${type}\\n`));
  });

  it("create shows the --type it created", async () => {
    createFn.mockResolvedValueOnce({ session_id: "s2", session_name: "new" });

    await run(["sessions", "create", "--type", "team", "--component-id", "ibmi-ops-team"]);

    expect(stdout()).toMatch(/Type:\s+team\n/);
  });
});

describe("sessions compactions", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  const stdout = () => strip(outSpy.mock.calls.map((c) => String(c[0])).join(""));
  const stderr = () => strip(errSpy.mock.calls.map((c) => String(c[0])).join(""));

  beforeEach(() => {
    vi.clearAllMocks();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    outSpy = vi.spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    errSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  it("lists the session's compactions with the filters it was given", async () => {
    requestFn.mockResolvedValueOnce([
      {
        id: "c-1",
        run_id: "run-1",
        messages_compacted: 14,
        tokens_before: 52000,
        tokens_after: 6100,
        created_at: "2026-11-18T10:00:00Z",
        archived: true,
      },
    ]);

    await run(["sessions", "compactions", "s 1", "--type", "agent", "--user-id", "devuser"]);

    expect(requestFn).toHaveBeenCalledWith("GET", "/sessions/s%201/compactions?type=agent&user_id=devuser");
    expect(stdout()).toMatch(/c-1\s+run-1\s+14\s+52000\s+6100/);
  });

  it("without a session ID in a terminal picks the session", async () => {
    const stdin = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const stderrTty = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    Object.defineProperty(process.stderr, "isTTY", { value: true, configurable: true });
    process.env.IXORA_NO_IDENTITY = "1";
    try {
      listFn.mockResolvedValueOnce({ data: [{ session_id: "s1", session_name: "demo" }], meta: { total_count: 1 } });
      selectFn.mockResolvedValueOnce("s1");
      requestFn.mockResolvedValueOnce([]);

      await run(["sessions", "compactions"]);

      expect(selectFn).toHaveBeenCalledOnce();
      expect(requestFn).toHaveBeenCalledWith("GET", "/sessions/s1/compactions");
    } finally {
      if (stdin) Object.defineProperty(process.stdin, "isTTY", stdin);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
      if (stderrTty) Object.defineProperty(process.stderr, "isTTY", stderrTty);
      else delete (process.stderr as { isTTY?: boolean }).isTTY;
      delete process.env.IXORA_NO_IDENTITY;
    }
  });

  it("a server without the route says it needs agno 3.2.1", async () => {
    requestFn.mockRejectedValueOnce(new APIError(404, "Not Found"));

    await run(["sessions", "compactions", "s1"]);

    expect(stderr()).toContain("does not list compactions: its AgentOS needs agno 3.2.1 or later");
    expect(process.exitCode).toBe(1);
  });
});
