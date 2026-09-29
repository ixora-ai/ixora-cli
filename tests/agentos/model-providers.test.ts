import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `ixora models providers` drives the instance's /model-providers routes
// through client.request. Asserts:
//   * list: NAME / KIND / SOURCE / BASE URL / KEY / VERSION / CHECKED and JSON
//   * add: the key from a masked prompt or --api-key-stdin (never argv, never
//     printed), --no-api-key, the local checks before any write, a custom API
//     provider (from the picker or by name: the key prompt names its
//     variable, from GET /model-providers/supported), discovery
//     (--discover, the TTY checkbox, the non-TTY hint), the warning line, and
//     refusals printed as the server words them
//   * update: the key again for a new URL (GET first), --new-api-key, "nothing to
//     change"; check: its lines; remove: provider_in_use and its hints
//   * update, check and remove with no name: a stored provider chosen in a
//     terminal with table output (update then asks what to change, remove
//     confirms); otherwise the name is required, before any request
//   * every JSON shape

const requestFn = vi.fn();
const passwordFn = vi.fn();
const checkboxFn = vi.fn();
const selectFn = vi.fn();
const inputFn = vi.fn();
const confirmFn = vi.fn();

vi.mock("@inquirer/prompts", async () => {
  const actual =
    await vi.importActual<typeof import("@inquirer/prompts")>("@inquirer/prompts");
  return {
    ...actual,
    password: passwordFn,
    checkbox: checkboxFn,
    select: selectFn,
    input: inputFn,
    confirm: confirmFn,
  };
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
const KEY = "sk-notarealkeybutlongenoughtolookreal0001";
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const realStdin = process.stdin;

const ANTHROPIC_ENV = {
  id: null,
  name: "anthropic",
  kind: "anthropic",
  source: "environment",
  active: true,
  base_url: null,
  has_key: true,
  credential_version: null,
  added_by: null,
  created_at: null,
  updated_at: null,
  last_checked_at: null,
};
const OPENAI = {
  id: "0c8e7d1a-2b3c-4d5e-8f90-1a2b3c4d5e6f",
  name: "openai",
  kind: "openai",
  source: "api",
  active: true,
  base_url: null,
  has_key: true,
  credential_version: 1,
  added_by: "admin",
  created_at: "2026-09-24T18:02:11Z",
  updated_at: "2026-09-24T18:02:11Z",
  last_checked_at: null,
};
const VLLM = {
  id: "7c1e0f7a-6a3e-4a0c-9d5e-2f1c0d9e8a71",
  name: "vllm-lab",
  kind: "openai-compatible",
  source: "api",
  active: true,
  base_url: "https://vllm.lab.example.com/v1",
  has_key: true,
  credential_version: 2,
  added_by: "admin",
  created_at: "2026-09-24T18:02:11Z",
  updated_at: "2026-09-24T18:40:00Z",
  last_checked_at: "2026-09-24T19:00:00.123456Z",
};
const SHADOWED = { ...ANTHROPIC_ENV, id: "5f0b8a52-0000-4a0c-9d5e-2f1c0d9e8a71", source: "api", active: false, credential_version: 1 };
const supported = (name: string, keyVariable: string, baseUrl: string) => ({
  name,
  kind: "custom",
  key_variable: keyVariable,
  checks_key: true,
  base_url: baseUrl,
});
const SUPPORTED = [
  supported("deepseek", "DEEPSEEK_API_KEY", "https://api.deepseek.com"),
  supported("fireworks", "FIREWORKS_API_KEY", "https://api.fireworks.ai/inference/v1"),
  supported("together", "TOGETHER_API_KEY", "https://api.together.xyz/v1"),
  supported("xai", "XAI_API_KEY", "https://api.x.ai/v1"),
];
const DEEPSEEK = { ...OPENAI, id: "9a1f2b3c-4d5e-4f60-8a71-b2c3d4e5f607", name: "deepseek", kind: "custom" };
const XAI_ENV = { ...ANTHROPIC_ENV, name: "xai", kind: "custom" };

const result = (provider: object, served: string[] | null = null, warning: string | null = null) => ({
  ...provider,
  served_models: served,
  warning,
});
const catalogEntry = (model: string, source: "api" | "environment") => {
  const [provider = "", id = ""] = model.split(/:(.*)/s);
  return { model, provider, id, source, provider_source: "api", added_by: null, added_at: null };
};

/** What @inquirer rejects with on Ctrl-C. */
function ctrlC(): Error {
  const err = new Error("User force closed the prompt with SIGINT");
  err.name = "ExitPromptError";
  return err;
}

const NEED_NAME = "Give a provider name, or run in a terminal to be asked (ixora models providers list)";
const NO_STORED = "No stored model providers on test. Add one first: ixora models providers add";

function pipeStdin(text: string): void {
  Object.defineProperty(process, "stdin", { value: Readable.from([text]), configurable: true });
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
    await program.parseAsync(["node", "ixora", "models", "providers", ...args, ...BASE]);
  } catch (err) {
    if (!(err instanceof Error && err.message === "__exit__")) throw err;
  }
}

describe("models providers commands", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;

  const stdout = () => strip(outSpy.mock.calls.map((c) => String(c[0])).join(""));
  const stderr = () => strip(errSpy.mock.calls.map((c) => String(c[0])).join(""));
  const bodyOf = (call: number) => (requestFn.mock.calls[call]?.[2] as { body: unknown }).body;
  const expectNoKeyPrinted = () => {
    expect(stdout()).not.toContain(KEY);
    expect(stderr()).not.toContain(KEY);
  };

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
    Object.defineProperty(process, "stdin", { value: realStdin, configurable: true });
    setStdinTTY(false);
    process.exitCode = 0;
  });

  describe("list", () => {
    it("shows each provider's kind, source, URL, key, version and last check", async () => {
      requestFn.mockResolvedValueOnce([ANTHROPIC_ENV, SHADOWED, VLLM]);

      await run(["list", "-o", "wide"]);

      expect(requestFn).toHaveBeenCalledWith("GET", "/model-providers");
      const lines = stdout().split("\n");
      expect(lines[0]).toMatch(/NAME\s+KIND\s+SOURCE\s+BASE URL\s+KEY\s+VERSION\s+CHECKED/);
      expect(lines[2]).toMatch(/^\s*anthropic\s+anthropic\s+environment\s+-\s+set\s+-\s+-\s*$/);
      expect(lines[3]).toMatch(/^\s*anthropic\s+anthropic\s+api \(shadowed\)\s+-\s+set\s+1\s+-\s*$/);
      expect(lines[4]).toMatch(
        /^\s*vllm-lab\s+openai-compatible\s+api\s+https:\/\/vllm\.lab\.example\.com\/v1\s+set\s+2\s+2026-09-24T19:00:00Z\s*$/,
      );
    });

    it("emits the providers as served in JSON", async () => {
      requestFn.mockResolvedValueOnce([ANTHROPIC_ENV, VLLM]);

      await run(["list"]);

      expect(JSON.parse(stdout())).toEqual({ data: [ANTHROPIC_ENV, VLLM] });
    });
  });

  describe("add", () => {
    it("prompts for a built-in provider's key and posts {name, api_key}", async () => {
      setStdinTTY(true);
      passwordFn.mockResolvedValueOnce(KEY);
      requestFn.mockResolvedValueOnce(result(OPENAI));

      await run(["add", "openai", "-o", "table"]);

      expect(passwordFn).toHaveBeenCalledWith(
        expect.objectContaining({ message: "API key for openai", mask: "*" }),
        { output: process.stderr },
      );
      expect(requestFn).toHaveBeenCalledWith(
        "POST",
        "/model-providers",
        expect.objectContaining({ body: { name: "openai", api_key: KEY } }),
      );
      expect(stdout()).toBe("✓ Added provider openai on test (key accepted)\n");
      expectNoKeyPrinted();
    });

    it.each([["add", "openai"], ["update", "openai", "--new-api-key"]])(
      "%s refuses a provider key given as the root --key, before any request",
      async (...args) => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        await run([...args, "--key", KEY, "-o", "table"]);

        expect(fetchSpy).not.toHaveBeenCalled();
        expect(requestFn).not.toHaveBeenCalled();
        expect(stderr()).toContain("--key is your credential for the request (ixp_… or agno_pat_…), not the provider's API key.");
        expect(process.exit).toHaveBeenCalledWith(1);
      },
    );

    it("refuses a provider key piped to the root --key-stdin, before any request", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      pipeStdin(`${KEY}\n`);

      await run(["add", "openai", "--key-stdin", "-o", "table"]);

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("--key-stdin is your credential for the request");
      expect(process.exit).toHaveBeenCalledWith(1);
      expectNoKeyPrinted();
    });

    it("accepts an Ixora credential as the root --key", async () => {
      setStdinTTY(true);
      passwordFn.mockResolvedValueOnce(KEY);
      requestFn.mockResolvedValueOnce(result(OPENAI));

      await run(["add", "openai", "--key", "ixp_test", "-o", "table"]);

      expect(bodyOf(0)).toEqual({ name: "openai", api_key: KEY });
    });

    it("reads the key from --api-key-stdin", async () => {
      pipeStdin(`${KEY}\n`);
      requestFn.mockResolvedValueOnce(result(OPENAI));

      await run(["add", "openai", "--api-key-stdin", "-o", "table"]);

      expect(passwordFn).not.toHaveBeenCalled();
      expect(bodyOf(0)).toEqual({ name: "openai", api_key: KEY });
      expectNoKeyPrinted();
    });

    it("with no name, offers the built-ins (disabling configured ones) and prompts for the key", async () => {
      setStdinTTY(true);
      requestFn
        .mockResolvedValueOnce([ANTHROPIC_ENV, VLLM])
        .mockResolvedValueOnce(SUPPORTED)
        .mockResolvedValueOnce(result(OPENAI));
      selectFn.mockResolvedValueOnce("openai");
      passwordFn.mockResolvedValueOnce(KEY);

      await run(["add", "-o", "table"]);

      expect(requestFn.mock.calls[0]).toEqual(["GET", "/model-providers"]);
      expect(requestFn.mock.calls[1]).toEqual(["GET", "/model-providers/supported"]);
      const choices = selectFn.mock.calls[0]?.[0].choices as Array<{ name: string; value: string; disabled: unknown }>;
      expect(choices.map((c) => c.value)).toEqual(["anthropic", "openai", "google", "custom", "openai-compatible"]);
      expect(choices[0]?.disabled).toBe("set in the instance environment");
      expect(choices[1]?.disabled).toBe(false);
      expect(choices[3]?.name).toBe("Custom API provider (deepseek, xai, together, …)");
      expect(bodyOf(2)).toEqual({ name: "openai", api_key: KEY });
      expect(stdout()).toBe("✓ Added provider openai on test (key accepted)\n");
      expectNoKeyPrinted();
    });

    it("with no name, asks an OpenAI-compatible server's name, URL and optional key", async () => {
      setStdinTTY(true);
      requestFn
        .mockResolvedValueOnce([VLLM])
        .mockResolvedValueOnce(SUPPORTED)
        .mockResolvedValueOnce(result({ ...VLLM, name: "lab-gw", has_key: false }, []));
      selectFn.mockResolvedValueOnce("openai-compatible");
      inputFn.mockResolvedValueOnce(" lab-gw ").mockResolvedValueOnce("https://gw.example.com/v1 ");
      passwordFn.mockResolvedValueOnce("");

      await run(["add", "-o", "table"]);

      const nameCheck = inputFn.mock.calls[0]?.[0].validate as (v: string) => true | string;
      expect(nameCheck("vllm-lab")).toBe("vllm-lab is already a provider on this instance");
      expect(nameCheck("openai")).toBe("openai is built in: choose it from the list");
      expect(nameCheck("deepseek")).toBe("deepseek is a custom API provider: choose it from the list");
      expect(nameCheck("Bad Name")).not.toBe(true);
      expect(nameCheck("lab-gw")).toBe(true);
      expect(bodyOf(2)).toEqual({ name: "lab-gw", base_url: "https://gw.example.com/v1" });
    });

    it("with no name, a custom API provider: then which one (disabling configured ones), and its key by variable", async () => {
      setStdinTTY(true);
      requestFn
        .mockResolvedValueOnce([XAI_ENV, VLLM])
        .mockResolvedValueOnce(SUPPORTED)
        .mockResolvedValueOnce(result(DEEPSEEK));
      selectFn.mockResolvedValueOnce("custom").mockResolvedValueOnce(SUPPORTED[0]);
      passwordFn.mockResolvedValueOnce(KEY);

      await run(["add", "-o", "table"]);

      expect(selectFn.mock.calls[1]?.[0].message).toBe("Custom API provider");
      const choices = selectFn.mock.calls[1]?.[0].choices as Array<{ name: string; disabled: unknown }>;
      expect(choices.map((c) => strip(c.name))).toEqual([
        "deepseek  DEEPSEEK_API_KEY",
        "fireworks  FIREWORKS_API_KEY",
        "together  TOGETHER_API_KEY",
        "xai  XAI_API_KEY",
      ]);
      expect(choices.map((c) => c.disabled)).toEqual([false, false, false, "set in the instance environment"]);
      expect(passwordFn).toHaveBeenCalledWith(
        expect.objectContaining({ message: "API key for deepseek (DEEPSEEK_API_KEY)", mask: "*" }),
        { output: process.stderr },
      );
      expect(bodyOf(2)).toEqual({ name: "deepseek", api_key: KEY });
      expect(stdout()).toBe("✓ Added provider deepseek on test (key accepted)\n");
      expectNoKeyPrinted();
    });

    it("adds a custom API provider by name: no URL, the key prompt names its variable", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce(SUPPORTED).mockResolvedValueOnce(result(DEEPSEEK));
      passwordFn.mockResolvedValueOnce(KEY);

      await run(["add", "deepseek", "-o", "table"]);

      expect(requestFn.mock.calls[0]).toEqual(["GET", "/model-providers/supported"]);
      expect(inputFn).not.toHaveBeenCalled();
      expect(passwordFn.mock.calls[0]?.[0].message).toBe("API key for deepseek (DEEPSEEK_API_KEY)");
      expect(bodyOf(1)).toEqual({ name: "deepseek", api_key: KEY });
      expect(stdout()).toBe("✓ Added provider deepseek on test (key accepted)\n");
    });

    it("reads a custom API provider's key from --api-key-stdin", async () => {
      pipeStdin(`${KEY}\n`);
      requestFn.mockResolvedValueOnce(SUPPORTED).mockResolvedValueOnce(result(DEEPSEEK));

      await run(["add", "deepseek", "--api-key-stdin", "-o", "json"]);

      expect(passwordFn).not.toHaveBeenCalled();
      expect(bodyOf(1)).toEqual({ name: "deepseek", api_key: KEY });
      expect(JSON.parse(stdout())).toEqual(result(DEEPSEEK));
      expectNoKeyPrinted();
    });

    it.each([
      [["--no-api-key"], "deepseek needs an API key"],
      [["--discover"], "--discover applies to OpenAI-compatible servers only"],
    ])("refuses %j on a custom API provider before any write", async (flags, message) => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce(SUPPORTED);

      await run(["add", "deepseek", ...flags]);

      expect(passwordFn).not.toHaveBeenCalled();
      expect(requestFn.mock.calls).toEqual([["GET", "/model-providers/supported"]]);
      expect(stderr()).toContain(message);
      expect(process.exitCode).toBe(1);
    });

    it("with a warning, does not say a custom provider's key was accepted", async () => {
      const warning = "https://api.perplexity.ai/models answered HTTP 404: the server does not list its models, so the key was not checked";
      pipeStdin(`${KEY}\n`);
      requestFn
        .mockResolvedValueOnce([supported("perplexity", "PERPLEXITY_API_KEY", "https://api.perplexity.ai")])
        .mockResolvedValueOnce(result({ ...DEEPSEEK, name: "perplexity" }, null, warning));

      await run(["add", "perplexity", "--api-key-stdin", "-o", "table"]);

      expect(stdout()).toBe("✓ Added provider perplexity on test\n");
      expect(stderr()).toBe(`Warning: ${warning}\n`);
    });

    it("prompts for the URL of a named server in a terminal", async () => {
      setStdinTTY(true);
      inputFn.mockResolvedValueOnce(VLLM.base_url);
      passwordFn.mockResolvedValueOnce(KEY);
      requestFn.mockResolvedValueOnce(SUPPORTED).mockResolvedValueOnce(result(VLLM, []));

      await run(["add", "vllm-lab", "-o", "table"]);

      expect(requestFn.mock.calls[0]).toEqual(["GET", "/model-providers/supported"]);
      expect(bodyOf(1)).toEqual({ name: "vllm-lab", base_url: VLLM.base_url, api_key: KEY });
    });

    it("with no name and no terminal, says to give one", async () => {
      await run(["add"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(selectFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("or run in a terminal to be asked");
    });

    it("with no name and -o json, says to give one even in a terminal", async () => {
      setStdinTTY(true);

      await run(["add", "-o", "json"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(selectFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Give a provider name");
      expect(process.exitCode).toBe(1);
    });

    it("with -o json needs --base-url for a named server even in a terminal", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce(SUPPORTED);

      await run(["add", "vllm-lab", "--no-api-key", "-o", "json"]);

      expect(inputFn).not.toHaveBeenCalled();
      expect(requestFn.mock.calls).toEqual([["GET", "/model-providers/supported"]]);
      expect(stderr()).toContain("give --base-url <url> (include /v1)");
      expect(process.exitCode).toBe(1);
    });

    it("posts no api_key with --no-api-key", async () => {
      requestFn.mockResolvedValueOnce(result({ ...VLLM, has_key: false }, []));

      await run(["add", "vllm-lab", "--base-url", VLLM.base_url, "--no-api-key", "-o", "table"]);

      expect(bodyOf(0)).toEqual({ name: "vllm-lab", base_url: VLLM.base_url });
      expect(stdout()).toBe("✓ Added provider vllm-lab on test\n");
    });

    it("takes Enter at the optional prompt of an OpenAI-compatible server as no key", async () => {
      setStdinTTY(true);
      passwordFn.mockResolvedValueOnce("");
      requestFn.mockResolvedValueOnce(result({ ...VLLM, has_key: false }, []));

      await run(["add", "vllm-lab", "--base-url", VLLM.base_url, "-o", "table"]);

      expect(passwordFn).toHaveBeenCalledWith(
        { message: "API key for vllm-lab (Enter for none)", mask: "*" },
        { output: process.stderr },
      );
      expect(bodyOf(0)).toEqual({ name: "vllm-lab", base_url: VLLM.base_url });
    });

    it("fails without a terminal or a key flag, before any request", async () => {
      await run(["add", "openai"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain(
        "stdin is not a terminal: pass the key with --api-key-stdin, or --no-api-key for a server without auth",
      );
      expect(process.exitCode).toBe(1);
    });

    it.each([
      [["--base-url", "https://x/v1"], "anthropic is a built-in provider and takes no --base-url"],
      [["--no-api-key"], "anthropic needs an API key"],
      [["--discover"], "--discover applies to OpenAI-compatible servers only"],
    ])("refuses %j on a built-in provider before any request", async (flags, message) => {
      setStdinTTY(true);

      await run(["add", "anthropic", ...flags]);

      expect(passwordFn).not.toHaveBeenCalled();
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain(message);
      expect(process.exitCode).toBe(1);
    });

    it("needs --base-url for any other name without a terminal", async () => {
      requestFn.mockResolvedValueOnce(SUPPORTED);

      await run(["add", "vllm-lab", "--no-api-key"]);

      expect(requestFn.mock.calls).toEqual([["GET", "/model-providers/supported"]]);
      expect(stderr()).toContain(
        "A provider named vllm-lab is an OpenAI-compatible server: give --base-url <url> (include /v1)",
      );
      expect(process.exitCode).toBe(1);
    });

    it("prints the warning line", async () => {
      const warning = "https://vllm.lab.example.com/v1/models answered HTTP 404: the server does not list its models, so the key was not checked";
      requestFn.mockResolvedValueOnce(result(VLLM, null, warning));

      await run(["add", "vllm-lab", "--base-url", VLLM.base_url, "--no-api-key", "-o", "table"]);

      expect(stdout()).toBe("✓ Added provider vllm-lab on test\n");
      expect(stderr()).toBe(`Warning: ${warning}\n`);
    });

    it("without a terminal lists the served models and how to add them", async () => {
      const served = Array.from({ length: 23 }, (_, i) => `model-${String(i).padStart(2, "0")}`);
      requestFn.mockResolvedValueOnce(result(VLLM, served));

      await run(["add", "vllm-lab", "--base-url", VLLM.base_url, "--no-api-key", "-o", "table"]);

      const lines = stdout().split("\n");
      expect(lines[0]).toBe("✓ Added provider vllm-lab on test: 23 models served");
      expect(lines[1]).toBe("Add models with: ixora models add vllm-lab:<id>");
      expect(lines.slice(2, 22)).toEqual(served.slice(0, 20));
      expect(lines[22]).toBe("… and 3 more");
      expect(requestFn).toHaveBeenCalledTimes(1);
    });

    it("on a terminal adds the models chosen in the checkbox", async () => {
      setStdinTTY(true);
      passwordFn.mockResolvedValueOnce(KEY);
      requestFn.mockResolvedValueOnce(result(VLLM, ["llama-8b", "qwen-7b"]));
      checkboxFn.mockResolvedValueOnce(["qwen-7b"]);
      requestFn.mockResolvedValueOnce({});

      await run(["add", "vllm-lab", "--base-url", VLLM.base_url, "-o", "table"]);

      expect(checkboxFn).toHaveBeenCalledWith(
        {
          message: "Add to the catalog",
          choices: [
            { name: "llama-8b", value: "llama-8b" },
            { name: "qwen-7b", value: "qwen-7b" },
          ],
        },
        { output: process.stderr },
      );
      expect(requestFn).toHaveBeenNthCalledWith(
        2,
        "POST",
        "/models",
        expect.objectContaining({ body: { model: "vllm-lab:qwen-7b" } }),
      );
      expect(stdout()).toContain("✓ Added 1 of 1 models to the catalog\n");
      expect(process.exitCode).toBe(0);
    });

    it("--discover adds every served model and reports each failure", async () => {
      requestFn.mockResolvedValueOnce(result(VLLM, ["llama-8b", "bad id"]));
      requestFn.mockResolvedValueOnce({});
      requestFn.mockRejectedValueOnce(refusal(422, "Expected provider:model-id", "invalid_request"));

      await run(["add", "vllm-lab", "--base-url", VLLM.base_url, "--no-api-key", "--discover", "-o", "table"]);

      expect(checkboxFn).not.toHaveBeenCalled();
      expect(bodyOf(1)).toEqual({ model: "vllm-lab:llama-8b" });
      expect(bodyOf(2)).toEqual({ model: "vllm-lab:bad id" });
      expect(stdout()).toContain("✓ Added 1 of 2 models to the catalog\n");
      expect(stderr()).toBe("✗ vllm-lab:bad id: Expected provider:model-id\n");
      expect(process.exitCode).toBe(1);
    });

    it("--discover in JSON adds catalog_added and catalog_failed", async () => {
      const served = result(VLLM, ["llama-8b", "qwen-7b"]);
      requestFn.mockResolvedValueOnce(served);
      requestFn.mockResolvedValueOnce({});
      requestFn.mockRejectedValueOnce(refusal(400, "The model does not build", "model_unavailable"));

      await run(["add", "vllm-lab", "--base-url", VLLM.base_url, "--no-api-key", "--discover"]);

      expect(JSON.parse(stdout())).toEqual({
        ...served,
        catalog_added: ["vllm-lab:llama-8b"],
        catalog_failed: [{ model: "vllm-lab:qwen-7b", error: "The model does not build" }],
      });
      expect(process.exitCode).toBe(1);
    });

    it("prints the ProviderResult as JSON, with no selection prompt", async () => {
      setStdinTTY(true);
      passwordFn.mockResolvedValueOnce("");
      const served = result(VLLM, ["llama-8b"]);
      requestFn.mockResolvedValueOnce(served);

      await run(["add", "vllm-lab", "--base-url", VLLM.base_url, "-o", "json"]);

      expect(JSON.parse(stdout())).toEqual(served);
      expect(checkboxFn).not.toHaveBeenCalled();
      expect(requestFn).toHaveBeenCalledTimes(1);
    });

    it.each([
      [400, "provider_auth_failed", "https://api.openai.com/v1/models answered HTTP 401: the key was refused (invalid_api_key)"],
      [409, "provider_from_environment", "Provider 'anthropic' is set in the instance environment (ANTHROPIC_API_KEY); change it there and restart the instance."],
      [409, "provider_name_reserved", "'ollama' is an agno provider: models 'ollama:<id>' use agno's own class and environment variables."],
    ])("prints a %i %s refusal as the server words it", async (status, errorId, detail) => {
      pipeStdin(KEY);
      requestFn.mockRejectedValueOnce(refusal(status, detail, errorId));

      await run(["add", "openai", "--api-key-stdin", "-o", "table"]);

      expect(stderr()).toBe(`Error: ${detail}\n`);
      expect(stdout()).toBe("");
      expect(process.exitCode).toBe(1);
      expectNoKeyPrinted();
    });
  });

  describe("update", () => {
    it("asks for the key again when a keyed provider moves, after reading it", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce([ANTHROPIC_ENV, VLLM]);
      passwordFn.mockResolvedValueOnce(KEY);
      requestFn.mockResolvedValueOnce(result({ ...VLLM, credential_version: 3 }, ["llama-8b"]));

      await run(["update", "vllm-lab", "--base-url", "https://vllm2.lab.example.com/v1", "-o", "table"]);

      expect(requestFn).toHaveBeenNthCalledWith(1, "GET", "/model-providers");
      expect(passwordFn).toHaveBeenCalledWith(
        expect.objectContaining({ message: "API key for vllm-lab (a new URL needs it again)" }),
        { output: process.stderr },
      );
      expect(requestFn).toHaveBeenNthCalledWith(
        2,
        "PATCH",
        "/model-providers/vllm-lab",
        expect.objectContaining({
          body: { base_url: "https://vllm2.lab.example.com/v1", api_key: KEY },
        }),
      );
      expect(stdout()).toBe(
        "✓ Updated provider vllm-lab on test (credential version 3). Agents use it on their next model call.\n" +
          "1 model served\n",
      );
      expectNoKeyPrinted();
    });

    it("moves a keyless provider without asking for a key", async () => {
      requestFn.mockResolvedValueOnce([{ ...VLLM, has_key: false }]);
      requestFn.mockResolvedValueOnce(result({ ...VLLM, has_key: false, credential_version: 3 }));

      await run(["update", "vllm-lab", "--base-url", "https://vllm2.lab.example.com/v1", "-o", "table"]);

      expect(passwordFn).not.toHaveBeenCalled();
      expect(bodyOf(1)).toEqual({ base_url: "https://vllm2.lab.example.com/v1" });
    });

    it("without a terminal needs --api-key-stdin for a keyed provider's new URL", async () => {
      requestFn.mockResolvedValueOnce([VLLM]);

      await run(["update", "vllm-lab", "--base-url", "https://vllm2.lab.example.com/v1"]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(stderr()).toContain("A new URL needs the key again: add --api-key-stdin");
      expect(process.exitCode).toBe(1);
    });

    it("--new-api-key prompts for the new key and sends only it", async () => {
      setStdinTTY(true);
      passwordFn.mockResolvedValueOnce(KEY);
      const updated = result({ ...OPENAI, credential_version: 2 });
      requestFn.mockResolvedValueOnce(updated);

      await run(["update", "openai", "--new-api-key"]);

      expect(passwordFn).toHaveBeenCalledWith(
        expect.objectContaining({ message: "New API key for openai" }),
        { output: process.stderr },
      );
      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(bodyOf(0)).toEqual({ api_key: KEY });
      expect(JSON.parse(stdout())).toEqual(updated);
    });

    it("reads the new key from --api-key-stdin", async () => {
      pipeStdin(KEY);
      requestFn.mockResolvedValueOnce(result({ ...OPENAI, credential_version: 2 }));

      await run(["update", "openai", "--api-key-stdin", "-o", "table"]);

      expect(bodyOf(0)).toEqual({ api_key: KEY });
      expect(stdout()).toContain("(credential version 2)");
    });

    it("refuses an update with nothing to change", async () => {
      await run(["update", "openai"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Nothing to change: give --base-url, --new-api-key or --api-key-stdin");
      expect(process.exitCode).toBe(1);
    });

    it("with no name, offers the stored providers and then what to change: a new key", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce([ANTHROPIC_ENV, SHADOWED, VLLM]);
      selectFn.mockResolvedValueOnce(VLLM).mockResolvedValueOnce("key");
      passwordFn.mockResolvedValueOnce(KEY);
      requestFn.mockResolvedValueOnce(result({ ...VLLM, credential_version: 3 }));

      await run(["update", "-o", "table"]);

      expect(requestFn).toHaveBeenNthCalledWith(1, "GET", "/model-providers");
      const providers = selectFn.mock.calls[0]?.[0].choices as Array<{ name: string; value: unknown }>;
      expect(providers.map((c) => c.value)).toEqual([SHADOWED, VLLM]);
      expect(strip(providers[0]?.name ?? "")).toBe("anthropic  anthropic, stored, shadowed by the environment");
      expect(strip(providers[1]?.name ?? "")).toBe("vllm-lab  openai-compatible, https://vllm.lab.example.com/v1");
      expect(selectFn.mock.calls[1]?.[0]).toEqual({
        message: "Change",
        choices: [
          { name: "A new API key", value: "key" },
          { name: "A new URL (asks for the key again)", value: "url" },
        ],
      });
      expect(passwordFn).toHaveBeenCalledWith(
        expect.objectContaining({ message: "New API key for vllm-lab" }),
        { output: process.stderr },
      );
      expect(requestFn).toHaveBeenCalledTimes(2);
      expect(requestFn.mock.calls[1]?.[1]).toBe("/model-providers/vllm-lab");
      expect(bodyOf(1)).toEqual({ api_key: KEY });
      expect(stdout()).toContain("✓ Updated provider vllm-lab on test (credential version 3)");
      expectNoKeyPrinted();
    });

    it("with no name, a new URL asks for the key again without reading the providers twice", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce([VLLM]);
      selectFn.mockResolvedValueOnce(VLLM).mockResolvedValueOnce("url");
      inputFn.mockResolvedValueOnce(" https://vllm2.lab.example.com/v1 ");
      passwordFn.mockResolvedValueOnce(KEY);
      requestFn.mockResolvedValueOnce(result({ ...VLLM, credential_version: 3 }));

      await run(["update", "-o", "table"]);

      expect(passwordFn).toHaveBeenCalledWith(
        expect.objectContaining({ message: "API key for vllm-lab (a new URL needs it again)" }),
        { output: process.stderr },
      );
      expect(requestFn).toHaveBeenCalledTimes(2);
      expect(bodyOf(1)).toEqual({ base_url: "https://vllm2.lab.example.com/v1", api_key: KEY });
      expectNoKeyPrinted();
    });

    it("with no name, a keyless server's new URL asks for no key", async () => {
      setStdinTTY(true);
      const keyless = { ...VLLM, has_key: false };
      requestFn.mockResolvedValueOnce([keyless]);
      selectFn.mockResolvedValueOnce(keyless).mockResolvedValueOnce("url");
      inputFn.mockResolvedValueOnce("https://vllm2.lab.example.com/v1");
      requestFn.mockResolvedValueOnce(result({ ...keyless, credential_version: 3 }));

      await run(["update", "-o", "table"]);

      expect(selectFn.mock.calls[1]?.[0].choices[1]).toEqual({ name: "A new URL", value: "url" });
      expect(passwordFn).not.toHaveBeenCalled();
      expect(bodyOf(1)).toEqual({ base_url: "https://vllm2.lab.example.com/v1" });
    });

    it("with no name, a chosen built-in goes straight to the key prompt", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce([OPENAI]);
      selectFn.mockResolvedValueOnce(OPENAI);
      passwordFn.mockResolvedValueOnce(KEY);
      requestFn.mockResolvedValueOnce(result({ ...OPENAI, credential_version: 2 }));

      await run(["update", "-o", "table"]);

      expect(selectFn).toHaveBeenCalledTimes(1);
      expect(passwordFn).toHaveBeenCalledWith(
        expect.objectContaining({ message: "New API key for openai" }),
        { output: process.stderr },
      );
      expect(bodyOf(1)).toEqual({ api_key: KEY });
    });

    it("with no name and a change flag, chooses the provider only", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce([OPENAI]);
      selectFn.mockResolvedValueOnce(OPENAI);
      passwordFn.mockResolvedValueOnce(KEY);
      requestFn.mockResolvedValueOnce(result({ ...OPENAI, credential_version: 2 }));

      await run(["update", "--new-api-key", "-o", "table"]);

      expect(selectFn).toHaveBeenCalledTimes(1);
      expect(bodyOf(1)).toEqual({ api_key: KEY });
    });

    it("with no name and no terminal, says to give one before any request", async () => {
      await run(["update", "--base-url", "https://vllm2.lab.example.com/v1"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(selectFn).not.toHaveBeenCalled();
      expect(stderr()).toBe(`Error: ${NEED_NAME}\n`);
      expect(process.exitCode).toBe(1);
    });

    it("with no name and -o json, says to give one even in a terminal", async () => {
      setStdinTTY(true);

      await run(["update", "-o", "json"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(selectFn).not.toHaveBeenCalled();
      expect(stderr()).toContain(NEED_NAME);
      expect(process.exitCode).toBe(1);
    });

    it("with no name and no stored provider, says to add one first", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce([ANTHROPIC_ENV]);

      await run(["update", "-o", "table"]);

      expect(selectFn).not.toHaveBeenCalled();
      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(stderr()).toContain(NO_STORED);
      expect(process.exitCode).toBe(1);
    });

    it("propagates Ctrl-C at the provider picker", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce([VLLM]);
      selectFn.mockRejectedValueOnce(ctrlC());

      await expect(run(["update", "-o", "table"])).rejects.toMatchObject({ name: "ExitPromptError" });
      expect(requestFn).toHaveBeenCalledTimes(1);
    });

    it("points at `models providers list` for an unknown provider", async () => {
      pipeStdin(KEY);
      requestFn.mockRejectedValueOnce(
        new NotFoundError("No model provider 'ghost'", undefined, undefined, { errorId: "provider_not_found" }),
      );

      await run(["update", "ghost", "--api-key-stdin"]);

      expect(stderr()).toContain("Model provider 'ghost' not found");
      expect(stderr()).toContain("ixora models providers list");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("check", () => {
    it("says a built-in provider's key was accepted", async () => {
      requestFn.mockResolvedValueOnce(result(OPENAI));

      await run(["check", "openai", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith("POST", "/model-providers/openai/check");
      expect(stdout()).toBe("✓ Provider openai on test: key accepted\n");
    });

    it("says a custom provider's key was accepted, unless the warning says it was not checked", async () => {
      const warning = "https://api.deepseek.com/models answered HTTP 405: the server does not list its models, so the key was not checked";
      requestFn.mockResolvedValueOnce(result(DEEPSEEK)).mockResolvedValueOnce(result(DEEPSEEK, null, warning));

      await run(["check", "deepseek", "-o", "table"]);
      await run(["check", "deepseek", "-o", "table"]);

      expect(stdout()).toBe("✓ Provider deepseek on test: key accepted\n✓ Provider deepseek on test\n");
      expect(stderr()).toBe(`Warning: ${warning}\n`);
    });

    it("lists what an OpenAI-compatible server serves", async () => {
      requestFn.mockResolvedValueOnce(result(VLLM, ["llama-8b", "qwen-7b"]));

      await run(["check", "vllm-lab", "-o", "table"]);

      expect(stdout()).toBe("✓ Provider vllm-lab on test: 2 models served\nllama-8b\nqwen-7b\n");
    });

    it("prints the warning when the server does not list its models", async () => {
      const warning = "https://vllm.lab.example.com/v1/models did not return a model list";
      requestFn.mockResolvedValueOnce(result(VLLM, null, warning));

      await run(["check", "vllm-lab", "-o", "table"]);

      expect(stdout()).toBe("✓ Provider vllm-lab on test\n");
      expect(stderr()).toBe(`Warning: ${warning}\n`);
    });

    it("prints the ProviderResult as JSON", async () => {
      const checked = result(VLLM, ["llama-8b"]);
      requestFn.mockResolvedValueOnce(checked);

      await run(["check", "vllm-lab"]);

      expect(JSON.parse(stdout())).toEqual(checked);
    });

    it("with no name, checks the stored provider chosen in a terminal", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce([ANTHROPIC_ENV, VLLM]);
      selectFn.mockResolvedValueOnce(VLLM);
      requestFn.mockResolvedValueOnce(result(VLLM, ["llama-8b"]));

      await run(["check", "-o", "table"]);

      const choices = selectFn.mock.calls[0]?.[0].choices as Array<{ value: unknown }>;
      expect(choices.map((c) => c.value)).toEqual([VLLM]);
      expect(requestFn).toHaveBeenNthCalledWith(2, "POST", "/model-providers/vllm-lab/check");
      expect(stdout()).toBe("✓ Provider vllm-lab on test: 1 model served\nllama-8b\n");
    });

    it("with no name and no terminal, says to give one before any request", async () => {
      await run(["check"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toBe(`Error: ${NEED_NAME}\n`);
      expect(process.exitCode).toBe(1);
    });

    it("with no name and -o json, says to give one even in a terminal", async () => {
      setStdinTTY(true);

      await run(["check", "-o", "json"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(selectFn).not.toHaveBeenCalled();
      expect(stderr()).toContain(NEED_NAME);
    });

    it("with no name and no stored provider, says to add one first", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce([]);

      await run(["check", "-o", "table"]);

      expect(selectFn).not.toHaveBeenCalled();
      expect(stderr()).toContain(NO_STORED);
      expect(process.exitCode).toBe(1);
    });

    it("prints provider_unreachable as the server words it", async () => {
      const detail = "Could not reach https://vllm.lab.example.com/v1: ConnectTimeout";
      requestFn.mockRejectedValueOnce(refusal(400, detail, "provider_unreachable"));

      await run(["check", "vllm-lab", "-o", "table"]);

      expect(stderr()).toBe(`Error: ${detail}\n`);
      expect(process.exitCode).toBe(1);
    });
  });

  describe("remove", () => {
    it("removes the provider", async () => {
      requestFn.mockResolvedValueOnce(undefined);

      await run(["remove", "vllm-lab", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith("DELETE", "/model-providers/vllm-lab");
      expect(stdout()).toBe("✓ Removed provider vllm-lab on test\n");
      expect(confirmFn).not.toHaveBeenCalled();
    });

    it("with no name, removes the stored provider chosen in a terminal once confirmed", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce([ANTHROPIC_ENV, VLLM]).mockResolvedValueOnce(undefined);
      selectFn.mockResolvedValueOnce(VLLM);
      confirmFn.mockResolvedValueOnce(true);

      await run(["remove", "-o", "table"]);

      expect(confirmFn).toHaveBeenCalledWith(
        { message: "Remove provider vllm-lab and its key on test?", default: false },
        { output: process.stderr },
      );
      expect(requestFn).toHaveBeenNthCalledWith(2, "DELETE", "/model-providers/vllm-lab");
      expect(stdout()).toBe("✓ Removed provider vllm-lab on test\n");
    });

    it("with no name, removes nothing when the removal is declined", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce([VLLM]);
      selectFn.mockResolvedValueOnce(VLLM);
      confirmFn.mockResolvedValueOnce(false);

      await run(["remove", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(stderr()).toBe("Nothing changed.\n");
      expect(stdout()).toBe("");
      expect(process.exitCode).toBe(0);
    });

    it("propagates Ctrl-C at the confirmation, removing nothing", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce([VLLM]);
      selectFn.mockResolvedValueOnce(VLLM);
      confirmFn.mockRejectedValueOnce(ctrlC());

      await expect(run(["remove", "-o", "table"])).rejects.toMatchObject({ name: "ExitPromptError" });
      expect(requestFn).toHaveBeenCalledTimes(1);
    });

    it("with no name and no terminal, says to give one before any request", async () => {
      await run(["remove"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(confirmFn).not.toHaveBeenCalled();
      expect(stderr()).toBe(`Error: ${NEED_NAME}\n`);
      expect(process.exitCode).toBe(1);
    });

    it("with no name and -o json, says to give one even in a terminal", async () => {
      setStdinTTY(true);

      await run(["remove", "-o", "json"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(selectFn).not.toHaveBeenCalled();
      expect(stderr()).toContain(NEED_NAME);
    });

    it("with no name and no stored provider, says to add one first", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce([ANTHROPIC_ENV]);

      await run(["remove", "-o", "table"]);

      expect(selectFn).not.toHaveBeenCalled();
      expect(confirmFn).not.toHaveBeenCalled();
      expect(stderr()).toContain(NO_STORED);
      expect(process.exitCode).toBe(1);
    });

    it("emits {removed} as JSON", async () => {
      requestFn.mockResolvedValueOnce(undefined);

      await run(["remove", "vllm-lab"]);

      expect(JSON.parse(stdout())).toEqual({ removed: "vllm-lab" });
    });

    it("on provider_in_use names `models remove` for the catalog entries added through the API only", async () => {
      const detail =
        "Model provider 'openai' is in use by openai:gpt-4.1, openai:gpt-4o (IXORA_AGENT_MODEL). Remove those models first.";
      requestFn.mockRejectedValueOnce(refusal(409, detail, "provider_in_use"));
      requestFn.mockResolvedValueOnce([
        catalogEntry("openai:gpt-4o", "environment"),
        catalogEntry("openai:gpt-4.1", "api"),
        catalogEntry("vllm-lab:llama-8b", "api"),
      ]);

      await run(["remove", "openai", "-o", "table"]);

      expect(requestFn).toHaveBeenNthCalledWith(2, "GET", "/models");
      expect(stderr()).toBe(`✗ ${detail}\n  ixora models remove openai:gpt-4.1\n`);
      expect(stdout()).toBe("");
      expect(process.exitCode).toBe(1);
    });

    it("prints provider_from_environment as the server words it", async () => {
      const detail = "Provider 'anthropic' is set in the instance environment (ANTHROPIC_API_KEY); change it there and restart the instance.";
      requestFn.mockRejectedValueOnce(refusal(409, detail, "provider_from_environment"));

      await run(["remove", "anthropic"]);

      expect(stderr()).toBe(`Error: ${detail}\n`);
      expect(process.exitCode).toBe(1);
    });
  });
});
