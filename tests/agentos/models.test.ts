import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `ixora models` drives the instance's model catalog (/models) through
// client.request. Asserts:
//   * list: MODEL / SOURCE / PROVIDER / ADDED BY, `missing` for a null
//     provider_source, and the catalog page with its paging meta as JSON
//   * add: posts {model}; the created and unchanged lines; the missing-provider
//     hint; the server's response as JSON; the shape checked before any request
//   * remove: the model is one path segment; {removed} as JSON; a refusal
//     prints the server's detail, and model_in_use the `--clear` commands;
//     with no model, an entry added through the API chosen in a terminal with
//     table output and confirmed; otherwise the model is required

const requestFn = vi.fn();
const selectFn = vi.fn();
const inputFn = vi.fn();
const confirmFn = vi.fn();

vi.mock("@inquirer/prompts", async () => {
  const actual =
    await vi.importActual<typeof import("@inquirer/prompts")>("@inquirer/prompts");
  return { ...actual, select: selectFn, input: inputFn, confirm: confirmFn };
});

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
  }
  // The real SDK's signature: (status, message, requestId, headers, {errorId}).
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
  class NotFoundError extends APIError {
    constructor(message = "", _r?: string, _h?: Record<string, string>, options?: { errorId?: string }) {
      super(404, message, undefined, undefined, options);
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

const { APIError, NotFoundError } = await import("@worksofadam/agentos-sdk");
const refusal = (status: number, message: string, errorId: string) =>
  new APIError(status, message, undefined, undefined, { errorId });
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");

const BASE = ["--url", "http://test"];
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

const SONNET = {
  model: "anthropic:claude-sonnet-4-6",
  provider: "anthropic",
  id: "claude-sonnet-4-6",
  source: "environment",
  provider_source: "environment",
  added_by: null,
  added_at: null,
};
const LLAMA = {
  model: "vllm-lab:meta-llama/Llama-3.1-8B",
  provider: "vllm-lab",
  id: "meta-llama/Llama-3.1-8B",
  source: "api",
  provider_source: "api",
  added_by: "admin",
  added_at: "2026-09-24T18:02:11Z",
};
const GPT = {
  model: "openai:gpt-4.1",
  provider: "openai",
  id: "gpt-4.1",
  source: "api",
  provider_source: null,
  added_by: "admin",
  added_at: "2026-09-24T18:05:00Z",
};

/** A terminal on stdin and on stderr, where prompts draw; no identity line on exit. */
function setStdinTTY(isTTY: boolean): void {
  for (const stream of [process.stdin, process.stderr]) {
    Object.defineProperty(stream, "isTTY", { value: isTTY ? true : undefined, configurable: true });
  }
  if (isTTY) process.env.IXORA_NO_IDENTITY = "1";
  else delete process.env.IXORA_NO_IDENTITY;
}

const NEED_MODEL = "Give a model as provider:model-id, or run in a terminal to be asked (ixora models list)";

async function run(args: string[]): Promise<void> {
  const program = createProgram();
  program.exitOverride();
  try {
    await program.parseAsync(["node", "ixora", "models", ...args, ...BASE]);
  } catch (err) {
    if (!(err instanceof Error && err.message === "__exit__")) throw err;
  }
}

describe("models commands", () => {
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
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setStdinTTY(false);
    process.exitCode = 0;
  });

  describe("list", () => {
    it("shows MODEL, SOURCE, PROVIDER and ADDED BY, with `missing` for no provider", async () => {
      requestFn.mockResolvedValueOnce([SONNET, LLAMA, GPT]);

      await run(["list", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith("GET", "/models");
      const lines = stdout().split("\n");
      expect(lines[0]).toMatch(/MODEL\s+SOURCE\s+PROVIDER\s+ADDED BY/);
      expect(lines.find((l) => l.includes("anthropic:claude-sonnet-4-6"))).toMatch(
        /environment\s+environment/,
      );
      expect(lines.find((l) => l.includes("vllm-lab:"))).toMatch(/api\s+api\s+admin/);
      expect(lines.find((l) => l.includes("openai:gpt-4.1"))).toMatch(/api\s+missing\s+admin/);
    });

    it("emits the catalog page with its paging meta as JSON", async () => {
      requestFn.mockResolvedValueOnce([SONNET, LLAMA, GPT]);

      await run(["list", "--limit", "2", "--page", "2"]);

      expect(JSON.parse(stdout())).toEqual({
        data: [GPT],
        meta: { page: 2, limit: 2, total_pages: 2, total_count: 3 },
      });
    });
  });

  describe("add", () => {
    it("posts {model} and says agents can use it now", async () => {
      requestFn.mockResolvedValueOnce({ ...LLAMA, action: "created" });

      await run(["add", "vllm-lab:meta-llama/Llama-3.1-8B", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith(
        "POST",
        "/models",
        expect.objectContaining({ body: { model: "vllm-lab:meta-llama/Llama-3.1-8B" } }),
      );
      expect(stdout()).toBe(
        "✓ Added vllm-lab:meta-llama/Llama-3.1-8B to the catalog on test. Agents can use it now.\n",
      );
      expect(process.exitCode).toBe(0);
    });

    it("names the source of a model already in the catalog", async () => {
      requestFn.mockResolvedValueOnce({ ...SONNET, action: "unchanged" });

      await run(["add", "anthropic:claude-sonnet-4-6", "-o", "table"]);

      expect(stdout()).toBe(
        "anthropic:claude-sonnet-4-6 is already in the catalog on test (environment).\n",
      );
    });

    it("points at `models providers add` when the prefix has no provider", async () => {
      requestFn.mockResolvedValueOnce({ ...GPT, action: "created" });

      await run(["add", "openai:gpt-4.1", "-o", "table"]);

      expect(stdout()).toContain("✓ Added openai:gpt-4.1 to the catalog on test.");
      expect(stdout()).toContain(
        "No 'openai' provider on test yet. Add it: ixora models providers add openai\n",
      );
    });

    it("prints the server's response as JSON", async () => {
      const created = { ...LLAMA, action: "created" };
      requestFn.mockResolvedValueOnce(created);

      await run(["add", LLAMA.model]);

      expect(JSON.parse(stdout())).toEqual(created);
    });

    it("with no model, picks a provider and takes the typed model ID", async () => {
      setStdinTTY(true);
      const provider = { name: "vllm-lab", kind: "openai-compatible", source: "api", active: true, base_url: "https://vllm.lab.example.com/v1" };
      const shadowed = { name: "anthropic", kind: "anthropic", source: "api", active: false, base_url: null };
      requestFn.mockResolvedValueOnce([shadowed, provider]).mockResolvedValueOnce({ ...LLAMA, action: "created" });
      selectFn.mockResolvedValueOnce("vllm-lab");
      inputFn.mockResolvedValueOnce(" meta-llama/Llama-3.1-8B ");

      try {
        await run(["add", "-o", "table"]);
      } finally {
        setStdinTTY(false);
      }

      const choices = selectFn.mock.calls[0]?.[0].choices as Array<{ value: string }>;
      expect(choices.map((c) => c.value)).toEqual(["vllm-lab"]);
      const idCheck = inputFn.mock.calls[0]?.[0].validate as (v: string) => true | string;
      expect(idCheck("has space")).not.toBe(true);
      expect(requestFn).toHaveBeenLastCalledWith(
        "POST",
        "/models",
        expect.objectContaining({ body: { model: "vllm-lab:meta-llama/Llama-3.1-8B" } }),
      );
    });

    it("with no model and no providers, says to add one first", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce([]);

      try {
        await run(["add", "-o", "table"]);
      } finally {
        setStdinTTY(false);
      }

      expect(selectFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Add one first: ixora models providers add");
    });

    it("with no model and no terminal, asks for provider:model-id", async () => {
      await run(["add"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Give a model as provider:model-id");
    });

    it("with no model and -o json, asks for provider:model-id even in a terminal", async () => {
      setStdinTTY(true);

      try {
        await run(["add", "-o", "json"]);
      } finally {
        setStdinTTY(false);
      }

      expect(requestFn).not.toHaveBeenCalled();
      expect(selectFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Give a model as provider:model-id, or run in a terminal to be asked");
      expect(process.exitCode).toBe(1);
    });

    it("checks the provider:model-id shape before any request", async () => {
      await run(["add", "not-a-model"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Expected provider:model-id");
      expect(process.exitCode).toBe(1);
    });

    it("prints a model_unavailable refusal as the server words it", async () => {
      const detail = "No model provider 'mygw' on this instance. An admin adds one: ixora models providers add mygw --base-url <url>";
      requestFn.mockRejectedValueOnce(refusal(400, detail, "model_unavailable"));

      await run(["add", "mygw:x", "-o", "table"]);

      expect(stderr()).toBe(`Error: ${detail}\n`);
      expect(process.exitCode).toBe(1);
    });
  });

  describe("remove", () => {
    it("sends the model as one encoded path segment", async () => {
      requestFn.mockResolvedValueOnce(undefined);

      await run(["remove", "vllm-lab:meta-llama/Llama-3.1-8B", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith(
        "DELETE",
        "/models/vllm-lab%3Ameta-llama%2FLlama-3.1-8B",
      );
      expect(stdout()).toBe(
        "✓ Removed vllm-lab:meta-llama/Llama-3.1-8B from the catalog on test\n",
      );
      expect(confirmFn).not.toHaveBeenCalled();
    });

    it("with no model, removes the entry added through the API chosen in a terminal once confirmed", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce([SONNET, LLAMA, GPT]).mockResolvedValueOnce(undefined);
      selectFn.mockResolvedValueOnce(GPT.model);
      confirmFn.mockResolvedValueOnce(true);

      await run(["remove", "-o", "table"]);

      expect(requestFn).toHaveBeenNthCalledWith(1, "GET", "/models");
      const choices = selectFn.mock.calls[0]?.[0].choices as Array<{ value: string }>;
      expect(choices.map((c) => c.value)).toEqual([LLAMA.model, GPT.model]);
      expect(confirmFn).toHaveBeenCalledWith(
        { message: "Remove openai:gpt-4.1 from the catalog on test?", default: false },
        { output: process.stderr },
      );
      expect(requestFn).toHaveBeenNthCalledWith(2, "DELETE", "/models/openai%3Agpt-4.1");
      expect(stdout()).toBe("✓ Removed openai:gpt-4.1 from the catalog on test\n");
    });

    it("with no model, removes nothing when the removal is declined", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce([LLAMA]);
      selectFn.mockResolvedValueOnce(LLAMA.model);
      confirmFn.mockResolvedValueOnce(false);

      await run(["remove", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(stderr()).toBe("Nothing changed.\n");
      expect(stdout()).toBe("");
      expect(process.exitCode).toBe(0);
    });

    it("propagates Ctrl-C at the model picker", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce([LLAMA]);
      const cancelled = new Error("User force closed the prompt with SIGINT");
      cancelled.name = "ExitPromptError";
      selectFn.mockRejectedValueOnce(cancelled);

      await expect(run(["remove", "-o", "table"])).rejects.toBe(cancelled);
      expect(requestFn).toHaveBeenCalledTimes(1);
    });

    it("with no model and none added through the API, says to add one first", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce([SONNET]);

      await run(["remove", "-o", "table"]);

      expect(selectFn).not.toHaveBeenCalled();
      expect(confirmFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("No models added through the API on test. Add one first: ixora models add");
      expect(process.exitCode).toBe(1);
    });

    it("with no model and no terminal, says to give one before any request", async () => {
      await run(["remove"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toBe(`Error: ${NEED_MODEL}\n`);
      expect(process.exitCode).toBe(1);
    });

    it("with no model and -o json, says to give one even in a terminal", async () => {
      setStdinTTY(true);

      await run(["remove", "-o", "json"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(selectFn).not.toHaveBeenCalled();
      expect(stderr()).toContain(NEED_MODEL);
      expect(process.exitCode).toBe(1);
    });

    it("emits {removed} as JSON", async () => {
      requestFn.mockResolvedValueOnce(undefined);

      await run(["remove", "openai:gpt-4.1"]);

      expect(JSON.parse(stdout())).toEqual({ removed: "openai:gpt-4.1" });
    });

    it("prints model_in_use with the --clear command for each agent", async () => {
      const detail =
        "Model 'openai:gpt-4.1' is set on agents ibmi-agent, sql-helper with 'ixora agents set-model'. Change or clear those first (--clear).";
      requestFn.mockRejectedValueOnce(refusal(409, detail, "model_in_use"));

      await run(["remove", "openai:gpt-4.1", "-o", "table"]);

      expect(stderr()).toBe(
        `Error: ${detail}\n` +
          "  ixora agents set-model ibmi-agent --clear\n" +
          "  ixora agents set-model sql-helper --clear\n",
      );
      expect(process.exitCode).toBe(1);
    });

    it.each([
      [409, "model_from_environment", "Model 'anthropic:claude-sonnet-4-6' comes from IXORA_AGENT_MODEL: change it there and restart the instance."],
      [404, "model_not_found", "Model 'openai:gpt-9' is not in the catalog."],
    ])("prints a %i %s refusal as the server words it", async (status, errorId, detail) => {
      requestFn.mockRejectedValueOnce(
        status === 404
          ? new NotFoundError(detail, undefined, undefined, { errorId })
          : refusal(status, detail, errorId),
      );

      await run(["remove", "anthropic:claude-sonnet-4-6", "-o", "table"]);

      expect(stderr()).toBe(`Error: ${detail}\n`);
      expect(process.exitCode).toBe(1);
    });
  });
});
