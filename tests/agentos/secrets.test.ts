import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `ixora secrets` drives the instance vault's /secrets routes through
// client.request. Asserts the write-only PUT (value from --value-stdin with
// one trailing newline dropped, or a masked prompt), name validation, the
// model provider settings refused, and the no-terminal failure before any
// request, and the list/remove routes.

const requestFn = vi.fn();
const passwordFn = vi.fn();

vi.mock("@inquirer/prompts", async () => {
  const actual =
    await vi.importActual<typeof import("@inquirer/prompts")>(
      "@inquirer/prompts",
    );
  return { ...actual, password: passwordFn };
});

vi.mock("@worksofadam/agentos-sdk", () => {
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

const { NotFoundError } = await import("@worksofadam/agentos-sdk");
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import(
  "../../src/lib/agentos-context.js"
);

const BASE = ["--url", "http://test"];
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const realStdin = process.stdin;

function pipeStdin(text: string): void {
  Object.defineProperty(process, "stdin", {
    value: Readable.from([text]),
    configurable: true,
  });
}

function setStdinTTY(isTTY: boolean): void {
  Object.defineProperty(process.stdin, "isTTY", {
    value: isTTY ? true : undefined,
    configurable: true,
  });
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

describe("secrets commands", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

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
    exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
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

  describe("set", () => {
    it.each([
      ["prl-123\n", "prl-123"],
      ["prl-123\r\n", "prl-123"],
      ["line1\nline2\n\n", "line1\nline2\n"],
    ])("PUTs the value from --value-stdin (%j)", async (piped, value) => {
      pipeStdin(piped);
      requestFn.mockResolvedValueOnce(undefined);

      await run(["secrets", "set", "PARALLEL_API_KEY", "--value-stdin", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith(
        "PUT",
        "/secrets/PARALLEL_API_KEY",
        expect.objectContaining({ body: { value } }),
      );
      expect(stderr()).toContain("Stored PARALLEL_API_KEY on test. Restart the instance");
      expect(stderr()).not.toContain("prl-");
    });

    it("prompts for the value (masked) on a terminal", async () => {
      setStdinTTY(true);
      passwordFn.mockResolvedValueOnce("typed");
      requestFn.mockResolvedValueOnce(undefined);

      await run(["secrets", "set", "SLACK_TOKEN"]);

      expect(passwordFn).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Value for SLACK_TOKEN:", mask: "*" }),
        { output: process.stderr },
      );
      expect(requestFn).toHaveBeenCalledWith(
        "PUT",
        "/secrets/SLACK_TOKEN",
        expect.objectContaining({ body: { value: "typed" } }),
      );
      expect(JSON.parse(stdout())).toEqual({ name: "SLACK_TOKEN", action: "set" });
    });

    it("fails before any request without a terminal or --value-stdin", async () => {
      await run(["secrets", "set", "SLACK_TOKEN"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Pipe it with --value-stdin");
      expect(process.exitCode).toBe(1);
    });

    it("refuses --value-stdin when stdin is a terminal", async () => {
      setStdinTTY(true);

      await run(["secrets", "set", "SLACK_TOKEN", "--value-stdin"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("--value-stdin reads the value from stdin");
      expect(process.exitCode).toBe(1);
    });

    it("refuses an empty value on stdin", async () => {
      pipeStdin("\n");

      await run(["secrets", "set", "SLACK_TOKEN", "--value-stdin"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("nothing was piped on stdin");
      expect(process.exitCode).toBe(1);
    });

    it.each([
      ["ANTHROPIC_API_KEY", "anthropic"],
      ["OPENAI_BASE_URL", "openai"],
      ["GEMINI_API_KEY", "google"],
    ])("refuses the model provider setting %s before the prompt", async (name, provider) => {
      setStdinTTY(true);

      await run(["secrets", "set", name]);

      expect(passwordFn).not.toHaveBeenCalled();
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain(
        `${name} is a model provider setting and cannot be an instance secret. Add the provider with: ixora models providers add ${provider}`,
      );
      expect(process.exitCode).toBe(1);
    });

    it.each(["anthropic_api_key", "1KEY", "A", "BAD-NAME"])(
      "rejects the name %j before any request",
      async (name) => {
        await run(["secrets", "set", name, "--value-stdin"]);

        expect(requestFn).not.toHaveBeenCalled();
        expect(stderr()).toContain("environment variable name");
        expect(exitSpy).toHaveBeenCalledWith(1);
      },
    );
  });

  describe("list", () => {
    it("shows names and timestamps, never values", async () => {
      const secrets = [
        {
          name: "ANTHROPIC_API_KEY",
          created_at: "2026-09-20T09:00:00.000001Z",
          updated_at: "2026-09-23T10:22:05Z",
        },
      ];
      requestFn.mockResolvedValueOnce(secrets);

      await run(["secrets", "list", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith("GET", "/secrets");
      const out = stdout();
      expect(out).toContain("ANTHROPIC_API_KEY");
      expect(out).toContain("2026-09-20T09:00:00Z");
      expect(out).toContain("2026-09-23T10:22:05Z");
    });

    it("passes the payload through as {data} in JSON mode", async () => {
      requestFn.mockResolvedValueOnce([]);

      await run(["secrets", "list"]);

      expect(JSON.parse(stdout())).toEqual({ data: [] });
    });
  });

  describe("remove", () => {
    it("DELETEs the secret", async () => {
      requestFn.mockResolvedValueOnce(undefined);

      await run(["secrets", "remove", "OPENAI_API_KEY", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith("DELETE", "/secrets/OPENAI_API_KEY");
      expect(stderr()).toContain("Removed OPENAI_API_KEY on test. Restart the instance");
    });

    it("points at `secrets list` for an unknown secret", async () => {
      requestFn.mockRejectedValueOnce(new NotFoundError("not found"));

      await run(["secrets", "remove", "GHOST_KEY"]);

      expect(stderr()).toContain("Secret 'GHOST_KEY' not found");
      expect(stderr()).toContain("ixora secrets list");
      expect(process.exitCode).toBe(1);
    });
  });
});
