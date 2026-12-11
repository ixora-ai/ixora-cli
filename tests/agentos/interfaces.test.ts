import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `ixora interfaces` drives the instance's /interfaces routes through
// client.request. Asserts the write-only PUT for a Slack bot (bot token and
// signing secret from two stdin lines, or two masked prompts), the target
// flags, the failures before any request, and the list/remove routes.

const requestFn = vi.fn();
const passwordFn = vi.fn();
const selectFn = vi.fn();
const inputFn = vi.fn();
const confirmFn = vi.fn();

vi.mock("@inquirer/prompts", async () => {
  const actual =
    await vi.importActual<typeof import("@inquirer/prompts")>(
      "@inquirer/prompts",
    );
  return { ...actual, password: passwordFn, select: selectFn, input: inputFn, confirm: confirmFn };
});

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
  }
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
  class StubError extends Error {}
  return {
    AgentOSClient,
    APIError,
    NotFoundError,
    AuthenticationError: StubError,
    BadRequestError: StubError,
    ConflictError: StubError,
    InternalServerError: StubError,
    RateLimitError: StubError,
    RemoteServerUnavailableError: StubError,
    UnprocessableEntityError: StubError,
  };
});

const { NotFoundError } = await import("@ibm/agentos-sdk");
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import(
  "../../src/lib/agentos-context.js"
);

const BASE = ["--url", "http://test"];
const BOT = {
  type: "slack",
  kind: "agent",
  target_id: "ibmi-agent",
  default_role: null,
  reply_to_thread_after_mention: false,
  events_path: "/slack/ibmi-agent/events",
  interactions_path: "/slack/ibmi-agent/interactions",
  status: "restart",
  created_at: "2026-01-02T03:04:05.123456Z",
  updated_at: "2026-01-02T03:04:05.123456Z",
};
const ASSISTANT = {
  ...BOT,
  kind: "team",
  target_id: "superagent",
  default_role: "member",
  reply_to_thread_after_mention: true,
  events_path: "/slack/superagent/events",
  interactions_path: "/slack/superagent/interactions",
  status: "mounted",
};

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const realStdin = process.stdin;

function pipeStdin(text: string): void {
  Object.defineProperty(process, "stdin", {
    value: Readable.from([text]),
    configurable: true,
  });
}

/** A terminal on stdin and on stderr, where prompts draw; no identity line on exit. */
function setStdinTTY(isTTY: boolean): void {
  for (const stream of [process.stdin, process.stderr]) {
    Object.defineProperty(stream, "isTTY", { value: isTTY ? true : undefined, configurable: true });
  }
  if (isTTY) process.env.IXORA_NO_IDENTITY = "1";
  else delete process.env.IXORA_NO_IDENTITY;
}

async function run(args: string[]): Promise<void> {
  const program = createProgram();
  program.exitOverride();
  try {
    await program.parseAsync(["node", "ixora", ...args, ...BASE]);
  } catch (err) {
    if (!(err instanceof Error && err.message === "__exit__")) throw err;
  }
}

describe("interfaces commands", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;

  const stdout = () => strip(outSpy.mock.calls.map((c) => String(c[0])).join(""));
  const stderr = () => strip(errSpy.mock.calls.map((c) => String(c[0])).join(""));

  beforeEach(() => {
    vi.clearAllMocks();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    outSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((() => true) as never);
    errSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((() => true) as never);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(process, "stdin", {
      value: realStdin,
      configurable: true,
    });
    setStdinTTY(false);
    process.exitCode = 0;
  });

  describe("add slack", () => {
    it.each([
      ["xoxb-1\nsign-1\n"],
      ["xoxb-1\r\nsign-1\r\n"],
      ["xoxb-1\nsign-1"],
    ])("PUTs the two lines of --credentials-stdin (%j)", async (piped) => {
      pipeStdin(piped);
      requestFn.mockResolvedValueOnce(BOT);

      await run(["interfaces", "add", "slack", "--agent", "ibmi-agent", "--credentials-stdin", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith(
        "PUT",
        "/interfaces/slack/agent/ibmi-agent",
        expect.objectContaining({
          body: { token: "xoxb-1", signing_secret: "sign-1", default_role: null, reply_to_thread_after_mention: false },
        }),
      );
      expect(stderr()).toContain("Stored the Slack bot for agent:ibmi-agent on test. Restart the instance");
      expect(stderr()).toContain("<instance URL>/slack/ibmi-agent/events");
      expect(stderr()).toContain("<instance URL>/slack/ibmi-agent/interactions");
      expect(stderr()).not.toContain("xoxb-");
      expect(stderr()).not.toContain("sign-1");
    });

    it("sends --team and --default-role, and prints the bot as JSON", async () => {
      pipeStdin("xoxb-1\nsign-1\n");
      requestFn.mockResolvedValueOnce(ASSISTANT);

      await run(["interfaces", "add", "slack", "--team", "superagent", "--default-role", "member", "--credentials-stdin"]);

      expect(requestFn).toHaveBeenCalledWith(
        "PUT",
        "/interfaces/slack/team/superagent",
        expect.objectContaining({
          body: { token: "xoxb-1", signing_secret: "sign-1", default_role: "member", reply_to_thread_after_mention: false },
        }),
      );
      expect(JSON.parse(stdout())).toEqual({ ...ASSISTANT, action: "added" });
    });

    it("sends --thread-follow-ups as reply_to_thread_after_mention", async () => {
      pipeStdin("xoxb-1\nsign-1\n");
      requestFn.mockResolvedValueOnce(ASSISTANT);

      await run([
        "interfaces",
        "add",
        "slack",
        "--team",
        "superagent",
        "--default-role",
        "member",
        "--thread-follow-ups",
        "--credentials-stdin",
      ]);

      expect(requestFn).toHaveBeenCalledWith(
        "PUT",
        "/interfaces/slack/team/superagent",
        expect.objectContaining({
          body: { token: "xoxb-1", signing_secret: "sign-1", default_role: "member", reply_to_thread_after_mention: true },
        }),
      );
    });

    it("fails when the returned bot does not carry thread follow-ups", async () => {
      pipeStdin("xoxb-1\nsign-1\n");
      // An instance without the option drops the field.
      const { reply_to_thread_after_mention: _dropped, ...older } = BOT;
      requestFn.mockResolvedValueOnce(older);

      await run(["interfaces", "add", "slack", "--agent", "ibmi-agent", "--thread-follow-ups", "--credentials-stdin"]);

      expect(stderr()).toContain(
        "test does not support thread follow-ups. It stored the Slack bot for agent:ibmi-agent without the option.",
      );
      expect(stderr()).not.toContain("Stored the Slack bot for agent:ibmi-agent on test");
      expect(process.exitCode).toBe(1);
    });

    it("prompts for both values (masked) on a terminal", async () => {
      setStdinTTY(true);
      passwordFn.mockResolvedValueOnce("xoxb-typed").mockResolvedValueOnce("sign-typed");
      requestFn.mockResolvedValueOnce(BOT);

      await run(["interfaces", "add", "slack", "--agent", "ibmi-agent"]);

      expect(passwordFn).toHaveBeenCalledTimes(2);
      expect(passwordFn).toHaveBeenLastCalledWith(
        expect.objectContaining({ message: "Signing secret:", mask: "*" }),
        { output: process.stderr },
      );
      expect(requestFn).toHaveBeenCalledWith(
        "PUT",
        "/interfaces/slack/agent/ibmi-agent",
        expect.objectContaining({
          body: { token: "xoxb-typed", signing_secret: "sign-typed", default_role: null, reply_to_thread_after_mention: false },
        }),
      );
    });

    it.each([
      [[], "--agent <id> or --team <id>"],
      [["--agent", "a", "--team", "t"], "Give --agent or --team, not both."],
    ])("needs exactly one target (%j)", async (flags, message) => {
      pipeStdin("xoxb-1\nsign-1\n");

      await run(["interfaces", "add", "slack", ...flags, "--credentials-stdin"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain(message);
      expect(process.exitCode).toBe(1);
    });

    it("fails before any request without a terminal or --credentials-stdin", async () => {
      await run(["interfaces", "add", "slack", "--agent", "ibmi-agent"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Pipe them with --credentials-stdin");
      expect(process.exitCode).toBe(1);
    });

    it.each([["xoxb-1\n"], ["xoxb-1\n\n"], ["xoxb-1\nsign-1\nextra\n"]])(
      "refuses stdin that is not two lines (%j)",
      async (piped) => {
        pipeStdin(piped);

        await run(["interfaces", "add", "slack", "--agent", "ibmi-agent", "--credentials-stdin"]);

        expect(requestFn).not.toHaveBeenCalled();
        expect(stderr()).toContain("reads two lines: the bot token, then the signing secret");
        expect(process.exitCode).toBe(1);
      },
    );

    it("names the list command when the agent is unknown", async () => {
      pipeStdin("xoxb-1\nsign-1\n");
      requestFn.mockRejectedValueOnce(new NotFoundError("No agent nope."));

      await run(["interfaces", "add", "slack", "--agent", "nope", "--credentials-stdin"]);

      expect(stderr()).toContain("Agent 'nope' not found");
      expect(stderr()).toContain("ixora agents list");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("list", () => {
    it("prints the bots as a table", async () => {
      requestFn.mockResolvedValueOnce([BOT, ASSISTANT]);

      await run(["interfaces", "list", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith("GET", "/interfaces");
      const out = stdout();
      expect(out).toContain("agent:ibmi-agent");
      expect(out).toContain("/slack/ibmi-agent/events");
      expect(out).toContain("team:superagent");
      expect(out).toContain("member");
      expect(out).toContain("mounted");
      expect(out).toContain("2026-01-02T03:04:05Z");
      expect(out).toContain("THREAD FOLLOW-UPS");
      expect(out).toMatch(/team:superagent\s+member\s+✓/);
    });

    it("prints the route's rows as JSON", async () => {
      requestFn.mockResolvedValueOnce([BOT]);

      await run(["interfaces", "list"]);

      expect(JSON.parse(stdout()).data).toEqual([BOT]);
    });
  });

  describe("remove slack", () => {
    it("DELETEs the bot named by --team", async () => {
      requestFn.mockResolvedValueOnce(undefined);

      await run(["interfaces", "remove", "slack", "--team", "superagent", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith("DELETE", "/interfaces/slack/team/superagent");
      expect(stderr()).toContain("Removed the Slack bot for team:superagent on test. Restart the instance");
    });

    it("needs a target without a terminal, before any request", async () => {
      await run(["interfaces", "remove", "slack"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain(
        "Give --agent <id> or --team <id>, or run in a terminal to be asked (ixora interfaces list)",
      );
      expect(process.exitCode).toBe(1);
    });

    it("chooses a bot and confirms in a terminal", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce([BOT, ASSISTANT]).mockResolvedValueOnce(undefined);
      selectFn.mockResolvedValueOnce({ kind: "team", id: "superagent" });
      confirmFn.mockResolvedValueOnce(true);

      await run(["interfaces", "remove", "slack", "-o", "table"]);

      expect(confirmFn).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Remove the Slack bot for team:superagent on test?" }),
        { output: process.stderr },
      );
      expect(requestFn).toHaveBeenLastCalledWith("DELETE", "/interfaces/slack/team/superagent");
    });

    it("changes nothing when the confirmation is declined", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce([BOT]);
      selectFn.mockResolvedValueOnce({ kind: "agent", id: "ibmi-agent" });
      confirmFn.mockResolvedValueOnce(false);

      await run(["interfaces", "remove", "slack", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(stderr()).toContain("Nothing changed.");
    });

    it("names the list command when the bot does not exist", async () => {
      requestFn.mockRejectedValueOnce(new NotFoundError("No Slack bot."));

      await run(["interfaces", "remove", "slack", "--agent", "nope"]);

      expect(stderr()).toContain("Slack bot 'agent:nope' not found");
      expect(stderr()).toContain("ixora interfaces list");
      expect(process.exitCode).toBe(1);
    });
  });
});
