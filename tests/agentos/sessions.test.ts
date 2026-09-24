import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// `sessions get` / `sessions create` fill the Type row. agno's session detail
// responses carry no type field (only list rows have session_type), so get
// derives it from the per-type id key and create echoes --type.

const getFn = vi.fn();
const createFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    sessions = { get: getFn, create: createFn };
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
