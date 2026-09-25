import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `ixora models` drives the instance's model catalog (/models) through
// client.request. Asserts:
//   * list: MODEL / SOURCE / PROVIDER / ADDED BY / DEFAULT, `missing` for a
//     null provider_source, `*` on the default, and the catalog page with its
//     paging meta as JSON
//   * add: posts {model}; the created and unchanged lines; the missing-provider
//     hint; the server's response as JSON; the shape checked before any request
//   * remove: the model is one path segment; {removed} as JSON; a refusal
//     prints the server's detail, and model_in_use the `--clear` commands;
//     with no model, an entry added through the API chosen in a terminal with
//     table output and confirmed; otherwise the model is required
//   * default: PUT {model}, adding a model outside the catalog first; nothing
//     stored when the model is already the default; with no model, a pick
//     from the catalog in a terminal (starting on the default) for a caller
//     who may set it, else the default shown; --clear deletes it and shows
//     the environment default; refusals bare

const requestFn = vi.fn();
const selectFn = vi.fn();
const inputFn = vi.fn();
const confirmFn = vi.fn();
const passwordFn = vi.fn();

vi.mock("@inquirer/prompts", async () => {
  const actual =
    await vi.importActual<typeof import("@inquirer/prompts")>("@inquirer/prompts");
  return { ...actual, select: selectFn, input: inputFn, confirm: confirmFn, password: passwordFn };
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
  default: true,
};
const LLAMA = {
  model: "vllm-lab:meta-llama/Llama-3.1-8B",
  provider: "vllm-lab",
  id: "meta-llama/Llama-3.1-8B",
  source: "api",
  provider_source: "api",
  added_by: "admin",
  added_at: "2026-09-24T18:02:11Z",
  default: false,
};
const GPT = {
  model: "openai:gpt-4.1",
  provider: "openai",
  id: "gpt-4.1",
  source: "api",
  provider_source: null,
  added_by: "admin",
  added_at: "2026-09-24T18:05:00Z",
  default: false,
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

const OPENAI_PROVIDER = { id: "0c8e7d1a-2b3c-4d5e-8f90-1a2b3c4d5e6f", name: "openai", kind: "openai", source: "api", active: true, base_url: null, has_key: true, credential_version: 1, added_by: "admin", created_at: null, updated_at: null, last_checked_at: null };
const LAB_PROVIDER = { ...OPENAI_PROVIDER, name: "lab-gw", kind: "openai-compatible", base_url: "https://gw.example.com/v1", has_key: false };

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
    it("shows MODEL, SOURCE, PROVIDER, ADDED BY and DEFAULT, with `missing` for no provider", async () => {
      requestFn.mockResolvedValueOnce([SONNET, LLAMA, GPT]);

      await run(["list", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith("GET", "/models");
      const lines = stdout().split("\n");
      expect(lines[0]).toMatch(/MODEL\s+SOURCE\s+PROVIDER\s+ADDED BY\s+DEFAULT/);
      expect(lines.find((l) => l.includes("anthropic:claude-sonnet-4-6"))).toMatch(
        /environment\s+environment\s+\*/,
      );
      expect(lines.filter((l) => l.trimEnd().endsWith("*"))).toHaveLength(1);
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
      expect(choices.map((c) => c.value)).toEqual(["vllm-lab", "\u0000add-provider"]);
      const idCheck = inputFn.mock.calls[0]?.[0].validate as (v: string) => true | string;
      expect(idCheck("has space")).not.toBe(true);
      expect(requestFn).toHaveBeenLastCalledWith(
        "POST",
        "/models",
        expect.objectContaining({ body: { model: "vllm-lab:meta-llama/Llama-3.1-8B" } }),
      );
    });

    it("with no providers, offers to add one, then takes the typed model ID", async () => {
      setStdinTTY(true);
      requestFn
        .mockResolvedValueOnce([]) // models add: GET /model-providers
        .mockResolvedValueOnce([]) // providers flow: GET /model-providers
        .mockResolvedValueOnce([]) // providers flow: GET /model-providers/supported
        .mockResolvedValueOnce({ ...OPENAI_PROVIDER, served_models: null, warning: null })
        .mockResolvedValueOnce({ ...GPT, action: "created" });
      selectFn.mockResolvedValueOnce("\u0000add-provider").mockResolvedValueOnce("openai");
      passwordFn.mockResolvedValueOnce("sk-notarealkeybutlongenoughtolookreal0001");
      inputFn.mockResolvedValueOnce("gpt-4.1");

      try {
        await run(["add", "-o", "table"]);
      } finally {
        setStdinTTY(false);
      }

      const first = selectFn.mock.calls[0]?.[0].choices as Array<{ value: string }>;
      expect(first.map((c) => c.value)).toEqual(["\u0000add-provider"]);
      expect(requestFn.mock.calls[3]?.[0]).toBe("POST");
      expect(requestFn.mock.calls[3]?.[1]).toBe("/model-providers");
      expect(requestFn).toHaveBeenLastCalledWith(
        "POST",
        "/models",
        expect.objectContaining({ body: { model: "openai:gpt-4.1" } }),
      );
      expect(stdout()).toContain("Added provider openai on test (key accepted)");
      expect(stdout()).not.toContain("sk-notarealkey");
    });

    it("offers the models a newly added server lists", async () => {
      setStdinTTY(true);
      requestFn
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce({ ...LAB_PROVIDER, served_models: ["m1", "m2"], warning: null })
        .mockResolvedValueOnce({ ...LLAMA, model: "lab-gw:m2", action: "created" });
      selectFn
        .mockResolvedValueOnce("\u0000add-provider")
        .mockResolvedValueOnce("openai-compatible")
        .mockResolvedValueOnce("m2");
      inputFn.mockResolvedValueOnce("lab-gw").mockResolvedValueOnce("https://gw.example.com/v1");
      passwordFn.mockResolvedValueOnce("");

      try {
        await run(["add", "-o", "table"]);
      } finally {
        setStdinTTY(false);
      }

      const models = selectFn.mock.calls[2]?.[0].choices as Array<{ value: string }>;
      expect(models.map((c) => c.value)).toEqual(["m1", "m2", "\u0000type-id"]);
      expect(requestFn).toHaveBeenLastCalledWith(
        "POST",
        "/models",
        expect.objectContaining({ body: { model: "lab-gw:m2" } }),
      );
    });

    it("adds a custom API provider from the picker, then takes the typed model ID", async () => {
      setStdinTTY(true);
      const deepseek = {
        name: "deepseek",
        kind: "custom",
        key_variable: "DEEPSEEK_API_KEY",
        checks_key: true,
        base_url: "https://api.deepseek.com",
      };
      requestFn
        .mockResolvedValueOnce([]) // models add: GET /model-providers
        .mockResolvedValueOnce([]) // providers flow: GET /model-providers
        .mockResolvedValueOnce([deepseek]) // GET /model-providers/supported
        .mockResolvedValueOnce({ ...OPENAI_PROVIDER, name: "deepseek", kind: "custom", served_models: null, warning: null })
        .mockResolvedValueOnce({ ...GPT, model: "deepseek:deepseek-chat", action: "created" });
      selectFn
        .mockResolvedValueOnce("\u0000add-provider")
        .mockResolvedValueOnce("custom")
        .mockResolvedValueOnce(deepseek);
      passwordFn.mockResolvedValueOnce("sk-notarealkeybutlongenoughtolookreal0001");
      inputFn.mockResolvedValueOnce("deepseek-chat");

      try {
        await run(["add", "-o", "table"]);
      } finally {
        setStdinTTY(false);
      }

      const addLabel = (selectFn.mock.calls[0]?.[0].choices as Array<{ name: string }>)[0]?.name;
      expect(strip(addLabel ?? "")).toContain("a custom API provider");
      expect(passwordFn.mock.calls[0]?.[0].message).toBe("API key for deepseek (DEEPSEEK_API_KEY)");
      expect(requestFn.mock.calls[3]?.[2]).toEqual(
        expect.objectContaining({
          body: { name: "deepseek", api_key: "sk-notarealkeybutlongenoughtolookreal0001" },
        }),
      );
      expect(requestFn).toHaveBeenLastCalledWith(
        "POST",
        "/models",
        expect.objectContaining({ body: { model: "deepseek:deepseek-chat" } }),
      );
      expect(stdout()).toContain("Added provider deepseek on test (key accepted)");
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
  describe("default", () => {
    const SET = { model: LLAMA.model, source: "api", previous: SONNET.model };
    const DONE = `✓ Default model on test is now ${LLAMA.model}. Agents on the default use it on their next request.\n`;
    const ENV_DEFAULT = { model: SONNET.model, source: "environment" };
    const ADMIN_ME = { scopes: ["agent_os:admin"] };

    it("puts {model} and says agents on the default use it next", async () => {
      requestFn.mockResolvedValueOnce(ENV_DEFAULT).mockResolvedValueOnce(SET);

      await run(["default", LLAMA.model, "-o", "table"]);

      expect(requestFn.mock.calls.map((c) => `${c[0]} ${c[1]}`)).toEqual([
        "GET /models/default",
        "PUT /models/default",
      ]);
      expect(requestFn).toHaveBeenCalledWith(
        "PUT",
        "/models/default",
        expect.objectContaining({ body: { model: LLAMA.model } }),
      );
      expect(stdout()).toBe(DONE);
      expect(process.exitCode).toBe(0);
    });

    it("adds a model outside the catalog first, then sets it", async () => {
      requestFn
        .mockResolvedValueOnce(ENV_DEFAULT)
        .mockRejectedValueOnce(refusal(400, "Model 'openai:gpt-4.1' is not in the catalog.", "model_not_in_catalog"))
        .mockResolvedValueOnce({ ...GPT, action: "created" })
        .mockResolvedValueOnce({ model: GPT.model, source: "api", previous: SONNET.model });

      await run(["default", GPT.model, "-o", "table"]);

      expect(requestFn.mock.calls.map((c) => `${c[0]} ${c[1]}`)).toEqual([
        "GET /models/default",
        "PUT /models/default",
        "POST /models",
        "PUT /models/default",
      ]);
      expect(requestFn.mock.calls[2]?.[2]).toEqual(expect.objectContaining({ body: { model: GPT.model } }));
      expect(stdout()).toContain(`is now ${GPT.model}.`);
    });

    it("prints a model_unavailable refusal as the server words it", async () => {
      const detail = "No model provider 'mygw' on this instance. An admin adds one: ixora models providers add mygw --base-url <url>";
      requestFn
        .mockResolvedValueOnce(ENV_DEFAULT)
        .mockRejectedValueOnce(refusal(400, "not in catalog", "model_not_in_catalog"))
        .mockRejectedValueOnce(refusal(400, detail, "model_unavailable"));

      await run(["default", "mygw:x", "-o", "table"]);

      expect(stderr()).toBe(`Error: ${detail}\n`);
      expect(stdout()).toBe("");
      expect(process.exitCode).toBe(1);
    });

    it("stores nothing when the model is already the default, and says where it comes from", async () => {
      requestFn.mockResolvedValueOnce(ENV_DEFAULT);

      await run(["default", SONNET.model, "-o", "table"]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(stdout()).toBe(`${SONNET.model} is already the default model on test (environment).\n`);
    });

    it("prints the current default as JSON when the model is already the default", async () => {
      requestFn.mockResolvedValueOnce(ENV_DEFAULT);

      await run(["default", SONNET.model]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(stdout())).toEqual(ENV_DEFAULT);
    });

    it("prints the server's body as JSON", async () => {
      requestFn.mockResolvedValueOnce(ENV_DEFAULT).mockResolvedValueOnce(SET);

      await run(["default", LLAMA.model]);

      expect(JSON.parse(stdout())).toEqual(SET);
    });

    it("checks the provider:model-id shape before any request", async () => {
      await run(["default", "not-a-model"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Expected provider:model-id");
      expect(process.exitCode).toBe(1);
    });

    it("with no model in a terminal, picks from the catalog starting on the marked default", async () => {
      setStdinTTY(true);
      requestFn
        .mockResolvedValueOnce(ADMIN_ME)
        .mockResolvedValueOnce([SONNET, LLAMA, GPT])
        .mockResolvedValueOnce(ENV_DEFAULT)
        .mockResolvedValueOnce(SET);
      selectFn.mockResolvedValueOnce(LLAMA.model);

      await run(["default", "-o", "table"]);

      expect(requestFn.mock.calls.map((c) => `${c[0]} ${c[1]}`)).toEqual([
        "GET /auth/me",
        "GET /models",
        "GET /models/default",
        "PUT /models/default",
      ]);
      const prompt = selectFn.mock.calls[0]?.[0] as {
        choices: Array<{ name: string; value: string }>;
        default?: string;
      };
      expect(prompt.choices.map((c) => c.value)).toEqual([SONNET.model, LLAMA.model, GPT.model]);
      expect(strip(prompt.choices[0]!.name)).toBe(`${SONNET.model}  (current default)`);
      expect(prompt.choices[1]!.name).toBe(LLAMA.model);
      expect(prompt.default).toBe(SONNET.model);
      expect(requestFn).toHaveBeenLastCalledWith(
        "PUT",
        "/models/default",
        expect.objectContaining({ body: { model: LLAMA.model } }),
      );
      expect(stdout()).toBe(DONE);
    });

    it("keeping the current default at the picker stores nothing", async () => {
      setStdinTTY(true);
      requestFn
        .mockResolvedValueOnce({ scopes: ["config:write"] })
        .mockResolvedValueOnce([SONNET, LLAMA])
        .mockResolvedValueOnce(ENV_DEFAULT);
      selectFn.mockResolvedValueOnce(SONNET.model);

      await run(["default", "-o", "table"]);

      expect(requestFn.mock.calls.map((c) => c[0])).not.toContain("PUT");
      expect(stdout()).toBe(`${SONNET.model} is already the default model on test (environment).\n`);
    });

    it("with no model, shows a member the default instead of a picker they cannot use", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce({ scopes: ["agents:read"] }).mockResolvedValueOnce(ENV_DEFAULT);

      await run(["default", "-o", "table"]);

      expect(selectFn).not.toHaveBeenCalled();
      expect(requestFn).toHaveBeenLastCalledWith("GET", "/models/default");
      expect(stdout()).toBe(`Default model on test: ${SONNET.model} (environment)\n`);
    });

    it("with no model and no terminal, shows the default and its source", async () => {
      requestFn.mockResolvedValueOnce({ model: SONNET.model, source: "environment" });

      await run(["default", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith("GET", "/models/default");
      expect(selectFn).not.toHaveBeenCalled();
      expect(stdout()).toBe(`Default model on test: ${SONNET.model} (environment)\n`);
    });

    it("with no model and -o json, prints the default as JSON even in a terminal", async () => {
      setStdinTTY(true);
      const current = { model: LLAMA.model, source: "api" };
      requestFn.mockResolvedValueOnce(current);

      await run(["default", "-o", "json"]);

      expect(selectFn).not.toHaveBeenCalled();
      expect(JSON.parse(stdout())).toEqual(current);
    });

    it("--clear deletes the stored default and shows the environment one", async () => {
      requestFn.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ model: SONNET.model, source: "environment" });

      await run(["default", "--clear", "-o", "table"]);

      expect(requestFn.mock.calls.map((c) => `${c[0]} ${c[1]}`)).toEqual([
        "DELETE /models/default",
        "GET /models/default",
      ]);
      expect(stdout()).toBe(
        `✓ Default model on test is now ${SONNET.model} (the environment default). Agents on the default use it on their next request.\n`,
      );
    });

    it("--clear with a model is refused before any request", async () => {
      await run(["default", LLAMA.model, "--clear"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Give a model or --clear, not both.");
      expect(process.exitCode).toBe(1);
    });

    it("a member's 403 goes through the shared error handler", async () => {
      requestFn
        .mockResolvedValueOnce(ENV_DEFAULT)
        .mockRejectedValueOnce(refusal(403, "Missing scope config:write", "insufficient_scope"));

      await run(["default", LLAMA.model, "-o", "table"]);

      expect(stderr()).toContain("config:write");
      expect(process.exitCode).toBe(1);
    });
  });
});
