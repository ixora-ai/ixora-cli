import { describe, it, expect, vi, beforeEach } from "vitest";

// `agents set-approval` (an agent, or --default for the instance default):
//   * set-approval PUTs /agents/{id}/approval-mode with {mode}; --clear sends {mode: null}
//   * an invalid mode, or a mode with --clear, errors client-side (no request)
//   * a missing mode outside a terminal names the argument (no request)
//   * 404 is an actionable error; a 403 not_agent_owner prints the server's detail (exit 1)
//   * --default sets with PUT /approval-mode, clears with DELETE, and with no
//     mode outside a terminal shows the default (GET); it is not gated

const requestFn = vi.fn();
const agentsListFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    agents = { list: agentsListFn };
  }
  class StubError extends Error {}
  class APIError extends Error {
    status: number;
    errorId?: string;
    constructor(
      status: number,
      message = "",
      _requestId?: string,
      _headers?: Record<string, string>,
      options?: { errorId?: string },
    ) {
      super(message);
      this.status = status;
      this.errorId = options?.errorId;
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

const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");
const { APIError } = await import("@worksofadam/agentos-sdk");
const { BYPASS_HELP } = await import("../../src/lib/approval-mode.js");

const BASE = ["--url", "http://test"];

async function run(args: string[]): Promise<void> {
  const program = createProgram();
  program.exitOverride();
  await program.parseAsync(["node", "ixora", ...args, ...BASE]);
}

describe("approval mode commands", () => {
  let errSpy: ReturnType<typeof vi.spyOn>;
  let outSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    errSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    outSpy = vi.spyOn(process.stdout, "write").mockImplementation((() => true) as never);
  });

  const stderr = () => errSpy.mock.calls.map((c) => String(c[0])).join("");
  const stdout = () => outSpy.mock.calls.map((c) => String(c[0])).join("");
  const stubExit = () => vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

  describe("agents set-approval", () => {
    it("PUTs the agent's mode and names it with its source", async () => {
      requestFn.mockResolvedValueOnce({ mode: "bypass", rule: "override" });

      await run(["agents", "set-approval", "ibmi-agent", "bypass", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith(
        "PUT",
        "/agents/ibmi-agent/approval-mode",
        expect.objectContaining({ body: { mode: "bypass" } }),
      );
      expect(stderr()).toContain(
        "Agent 'ibmi-agent' approval mode set to bypass (agent setting) on test.",
      );
      expect(stderr()).toContain("Set by its owner, this covers the owner's runs; set by an admin, everyone's.");
      expect(process.exitCode).toBe(0);
    });

    it("--clear PUTs a null mode and names the mode now in force", async () => {
      requestFn.mockResolvedValueOnce({ mode: "confirm", rule: "default" });

      await run(["agents", "set-approval", "ibmi-agent", "--clear", "-o", "json"]);

      expect(requestFn).toHaveBeenCalledWith(
        "PUT",
        "/agents/ibmi-agent/approval-mode",
        expect.objectContaining({ body: { mode: null } }),
      );
      expect(JSON.parse(stdout())).toEqual({ agent_id: "ibmi-agent", mode: "confirm", rule: "default" });
    });

    it("refuses a mode together with --clear", async () => {
      await run(["agents", "set-approval", "ibmi-agent", "bypass", "--clear"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(stderr()).toContain("Pass a mode or --clear, not both.");
    });

    it("rejects an unknown mode client-side", async () => {
      await run(["agents", "set-approval", "ibmi-agent", "auto"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(stderr()).toContain("Invalid mode 'auto'. Expected confirm or bypass.");
    });

    it("requires a mode outside a terminal", async () => {
      const exitSpy = stubExit();
      await run(["agents", "set-approval", "ibmi-agent", "-o", "table"]);
      exitSpy.mockRestore();

      expect(requestFn).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(stderr()).toContain("Error: Give a mode: confirm or bypass, or run in a terminal to be asked");
    });

    it("maps 404 to an actionable error", async () => {
      requestFn.mockRejectedValueOnce(new APIError(404, "not found"));

      await run(["agents", "set-approval", "ghost-agent", "confirm"]);

      expect(process.exitCode).toBe(1);
      expect(stderr()).toContain("Agent 'ghost-agent' not found");
      expect(stderr()).toContain("ixora agents list");
    });

    it("prints a not_agent_owner refusal as the server words it", async () => {
      const detail = "ibmi-agent is shared (it has no owner): only an admin may change it";
      requestFn.mockRejectedValueOnce(
        new APIError(403, detail, undefined, undefined, { errorId: "not_agent_owner" }),
      );
      const exitSpy = stubExit();

      await run(["agents", "set-approval", "ibmi-agent", "bypass"]);
      exitSpy.mockRestore();

      expect(process.exitCode).toBe(1);
      expect(stderr()).toContain(detail);
    });
  });

  describe("agents set-approval --default", () => {
    it("sets the instance default with no feature enabled", async () => {
      requestFn.mockResolvedValueOnce({ mode: "bypass", source: "api", previous: "confirm" });

      await run(["agents", "set-approval", "--default", "bypass", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith(
        "PUT",
        "/approval-mode",
        expect.objectContaining({ body: { mode: "bypass" } }),
      );
      expect(stderr()).toContain("Default approval mode on test is now bypass (was confirm).");
      expect(stderr()).toContain("run without asking, on the caller's IBM i profile");
      expect(process.exitCode).toBe(0);
    });

    it("emits the PUT response as JSON", async () => {
      const result = { mode: "confirm", source: "api", previous: "bypass" };
      requestFn.mockResolvedValueOnce(result);

      await run(["agents", "set-approval", "--default", "confirm", "-o", "json"]);

      expect(JSON.parse(stdout())).toEqual(result);
    });

    it("with no mode and no terminal, GETs and shows the default", async () => {
      requestFn.mockResolvedValueOnce({ mode: "bypass", source: "api" });

      await run(["agents", "set-approval", "--default", "-o", "json"]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(requestFn).toHaveBeenCalledWith("GET", "/approval-mode");
      expect(JSON.parse(stdout())).toEqual({ mode: "bypass", source: "api" });
      expect(process.exitCode).toBe(0);
    });

    it("--clear DELETEs the default and shows the mode now in force", async () => {
      requestFn.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ mode: "confirm", source: "builtin" });

      await run(["agents", "set-approval", "--default", "--clear", "-o", "json"]);

      expect(requestFn).toHaveBeenNthCalledWith(1, "DELETE", "/approval-mode");
      expect(JSON.parse(stdout())).toEqual({ mode: "confirm", source: "builtin" });
    });

    it("rejects an unknown mode, a mode with --clear, and an agent id before any request", async () => {
      await run(["agents", "set-approval", "--default", "auto"]);
      await run(["agents", "set-approval", "--default", "bypass", "--clear"]);
      await run(["agents", "set-approval", "--default", "ibmi-agent", "bypass"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Invalid mode 'auto'. Expected confirm or bypass.");
      expect(stderr()).toContain("Pass a mode or --clear, not both.");
      expect(stderr()).toContain("With --default, pass only the mode.");
      expect(process.exitCode).toBe(1);
    });

    it("a member's PUT refusal exits 1", async () => {
      requestFn.mockRejectedValueOnce(new APIError(403, "Missing scope config:write"));
      const exitSpy = stubExit();

      await run(["agents", "set-approval", "--default", "bypass"]);
      exitSpy.mockRestore();

      expect(process.exitCode).toBe(1);
      expect(stderr()).toContain("Error:");
    });
  });

  // The platform runs a team leader's confirmation-required tools under the
  // instance default (ibmi-team and stored teams). Only Ixora Assistant's own
  // confirmations always pause.
  it("set-approval help says a team leader follows the instance default", () => {
    const help = BYPASS_HELP.replace(/\s+/g, " ");
    expect(help).toContain("its leader's tools follow the instance default");
    expect(help).toContain("Ixora Assistant's own confirmations always pause");
    expect(help).not.toMatch(/leader's tools still pause/);
  });
});
