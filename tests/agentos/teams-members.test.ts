import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// `teams get` lists the member ids `teams set-model --member` accepts (agno
// derives them from the member name, so they differ from agent ids), and the
// set-model member 404 hint points there.

const teamsGetFn = vi.fn();
const requestFn = vi.fn();
const componentsGetFn = vi.fn();

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
    teams = { get: teamsGetFn };
    components = { get: componentsGetFn };
    request = requestFn;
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

const { NotFoundError } = await import("@ibm/agentos-sdk");

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("teams get members", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    // A code-defined team has no stored members route: 404, no member table.
    requestFn.mockRejectedValue(new NotFoundError("Not Found"));
    componentsGetFn.mockRejectedValue(new NotFoundError("Not Found"));
    stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("table shows member ids, nested teams' members included", async () => {
    teamsGetFn.mockResolvedValue({
      id: "ibmi-team",
      name: "IBM i Team",
      mode: "coordinate",
      members: [
        { id: "ibm-i-agent", name: "IBM i Agent" },
        // agno's AgentResponse.id is optional; a member without one is skipped.
        { name: "Unnamed Helper" },
        {
          id: "audit-team",
          name: "Audit Team",
          members: [{ id: "security-agent", name: "Security Agent" }],
        },
      ],
    });
    await createProgram().parseAsync([
      "node",
      "ixora",
      "teams",
      "get",
      "ibmi-team",
      "-o",
      "table",
      "--url",
      "http://test",
    ]);

    const out = stripAnsi(stdoutSpy.mock.calls.map((c) => String(c[0])).join(""));
    expect(out).toMatch(/^Members:\s+ibm-i-agent, audit-team, security-agent$/m);
  });
});
