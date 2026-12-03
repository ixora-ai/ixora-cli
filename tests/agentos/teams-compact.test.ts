import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `teams compact` posts agno 3.3's /teams/{team_id}/sessions/{session_id}/compact.
// A decline is a 200 with compacted false: the CLI shows the server's message
// and exits 1. A 404 names the team or the session from the server's detail.

const requestFn = vi.fn();

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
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
  class NotFoundError extends APIError {
    constructor(message = "") {
      super(404, message);
    }
  }
  class BadRequestError extends APIError {
    constructor(message = "") {
      super(400, message);
    }
  }
  return {
    AgentOSClient,
    APIError,
    AuthenticationError: StubError,
    BadRequestError,
    InternalServerError: StubError,
    NotFoundError,
    RateLimitError: StubError,
    RemoteServerUnavailableError: StubError,
    UnprocessableEntityError: StubError,
  };
});

const { BadRequestError, NotFoundError } = (await import("@ibm/agentos-sdk")) as unknown as {
  BadRequestError: new (message?: string) => Error;
  NotFoundError: new (message?: string) => Error;
};
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");

const BASE = ["--url", "http://test"];
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const ROUTE = "/teams/ibmi-team/sessions/s%201/compact";

const COMPACTED = {
  status: "compacted",
  message: "Compacted 18 messages (15864 -> 3981 tokens).",
  compacted: true,
  record: { messages_compacted: 18, tokens_before: 15864, tokens_after: 3981, owner_id: "ibmi-team" },
};
const DECLINED = {
  status: "no_history",
  message: "This session has no stored history yet.",
  compacted: false,
  record: null,
};

describe("teams compact", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  const stdout = () => strip(outSpy.mock.calls.map((c) => String(c[0])).join(""));
  const stderr = () => strip(errSpy.mock.calls.map((c) => String(c[0])).join(""));

  async function run(...args: string[]): Promise<void> {
    const program = createProgram();
    program.exitOverride();
    try {
      await program.parseAsync(["node", "ixora", "teams", "compact", ...args, ...BASE]);
    } catch (err) {
      if (!(err instanceof Error && err.message === "__exit__")) throw err;
    }
  }

  beforeEach(() => {
    vi.clearAllMocks();
    requestFn.mockReset();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    outSpy = vi.spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    errSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  it("posts the compact route and reports the server's message", async () => {
    requestFn.mockResolvedValueOnce(COMPACTED);
    await run("ibmi-team", "s 1", "-o", "table");
    expect(requestFn).toHaveBeenCalledWith("POST", ROUTE);
    expect(stderr()).toContain("Success: Session s 1 of team ibmi-team: Compacted 18 messages (15864 -> 3981 tokens).");
    expect(process.exitCode).toBe(0);
  });

  it("passes the response through unchanged under -o json", async () => {
    requestFn.mockResolvedValueOnce(COMPACTED);
    await run("ibmi-team", "s 1", "-o", "json");
    expect(JSON.parse(stdout())).toEqual(COMPACTED);
    expect(process.exitCode).toBe(0);
  });

  it("a decline shows the server's reason and exits 1", async () => {
    requestFn.mockResolvedValueOnce(DECLINED);
    await run("ibmi-team", "s 1", "-o", "table");
    expect(stdout()).toBe("");
    expect(stderr()).toContain("Error: Session s 1 was not compacted (no_history): This session has no stored history yet.");
    expect(stderr()).not.toContain("Success");
    expect(process.exitCode).toBe(1);
  });

  it("a decline under -o json still prints the response and exits 1", async () => {
    requestFn.mockResolvedValueOnce(DECLINED);
    await run("ibmi-team", "s 1", "-o", "json");
    expect(JSON.parse(stdout())).toEqual(DECLINED);
    expect(process.exitCode).toBe(1);
  });

  it("a missing session points at the team sessions", async () => {
    requestFn.mockRejectedValueOnce(new NotFoundError("Session not found"));
    await run("ibmi-team", "s 1");
    expect(stderr()).toContain("Session 's 1' not found. Run `ixora sessions list --type team`");
    expect(process.exitCode).toBe(1);
  });

  it("a missing team points at the teams", async () => {
    requestFn.mockRejectedValueOnce(new NotFoundError("Team not found"));
    await run("ibmi-team", "s 1");
    expect(stderr()).toContain("Team 'ibmi-team' not found. Run `ixora teams list`");
    expect(process.exitCode).toBe(1);
  });

  it("a server without the route says it needs agno 3.3", async () => {
    requestFn.mockRejectedValueOnce(new NotFoundError("Not Found"));
    await run("ibmi-team", "s 1");
    expect(stderr()).toContain("cannot compact a team session: its AgentOS needs agno 3.3 or later");
    expect(process.exitCode).toBe(1);
  });

  it("a remote team is refused with the server's sentence", async () => {
    requestFn.mockRejectedValueOnce(new BadRequestError("Compaction is not supported for remote teams"));
    await run("ibmi-team", "s 1");
    expect(stderr()).toContain("Compaction is not supported for remote teams");
    expect(process.exitCode).toBe(1);
  });
});
