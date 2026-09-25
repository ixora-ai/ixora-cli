import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CLI_NAME } from "../../src/lib/constants.js";

// lib/models: the model-ID shape, install's model prompts, and the install
// step that applies the choice through the instance's API (client mocked):
//   * a built-in provider: POST /model-providers {name, api_key}, POST /models,
//     PUT /models/default; nothing else
//   * an OpenAI-compatible server: its base_url, and no key when none was typed
//   * a custom API provider: chosen from the CLI's copy of the platform's list
//     (install asks before the stack is up), its model typed, its key prompt
//     naming the variable; stored like a built-in
//   * Ollama: no provider, only the catalog entry and the default
//   * a stored provider is updated (PATCH), an environment provider used as is
//     (a typed key for it is not stored: a warning says how to change it),
//     and a reconfigure's empty key skips the provider step
//   * a refusal stops the rest, prints the server's reason and the commands
//     that finish the job, and returns false; so does an unreachable instance

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/constants.js")
  >("../../src/lib/constants.js");
  const tmpDir = mkdtempSync(join(tmpdir(), "ixora-models-lib-test-"));
  return { ...actual, IXORA_DIR: tmpDir, ENV_FILE: join(tmpDir, ".env") };
});

const selectFn = vi.fn();
const inputFn = vi.fn();
const passwordFn = vi.fn();
vi.mock("@inquirer/prompts", () => ({
  select: selectFn,
  input: inputFn,
  password: passwordFn,
}));

const { parseModelId, promptModelChoice, applyModelChoice } = await import(
  "../../src/lib/models.js"
);

/** A refusal as the SDK raises it: the detail as the message, and its error id. */
function refusal(status: number, errorId: string, message: string): Error {
  return Object.assign(new Error(message), { status, errorId });
}

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("parseModelId", () => {
  it("splits provider:model-id at the first colon", () => {
    expect(parseModelId("vllm-lab:meta-llama/Llama-3.1-8B")).toEqual({
      provider: "vllm-lab",
      id: "meta-llama/Llama-3.1-8B",
    });
    expect(parseModelId("ollama:llama3.1:8b")).toEqual({ provider: "ollama", id: "llama3.1:8b" });
  });

  it.each(["no-colon", ":id", "provider:", "a:b,c:d"])("refuses %s", (value) => {
    expect(parseModelId(value)).toBeNull();
  });
});

describe("install model step", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  const output = () => strip(logSpy.mock.calls.map((c) => String(c[0] ?? "")).join("\n"));

  beforeEach(() => {
    vi.clearAllMocks();
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(global, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("promptModelChoice", () => {
    it("a built-in provider: its default model and the key typed", async () => {
      selectFn.mockResolvedValueOnce("anthropic");
      passwordFn.mockResolvedValueOnce("sk-ant-test");

      expect(await promptModelChoice({ reconfigure: false })).toEqual({
        model: "anthropic:claude-sonnet-4-6",
        provider: { name: "anthropic", apiKey: "sk-ant-test" },
      });
      const validate = passwordFn.mock.calls[0]?.[0].validate as (v: string) => true | string;
      expect(validate("")).not.toBe(true);
    });

    it("offers the built-ins, an OpenAI-compatible server, Custom and Ollama", async () => {
      selectFn.mockResolvedValueOnce("anthropic");
      passwordFn.mockResolvedValueOnce("sk-ant-test");

      await promptModelChoice({ reconfigure: false });

      const values = (selectFn.mock.calls[0]?.[0].choices as Array<{ value: string }>).map(
        (c) => c.value,
      );
      expect(values).toEqual(["anthropic", "openai", "openai-compatible", "google", "custom", "ollama"]);
    });

    it("Custom: which API provider, its model, and its key by variable", async () => {
      selectFn.mockResolvedValueOnce("custom").mockResolvedValueOnce("deepseek");
      inputFn.mockResolvedValueOnce(" deepseek-chat ");
      passwordFn.mockResolvedValueOnce("sk-ds-test");

      expect(await promptModelChoice({ reconfigure: false })).toEqual({
        model: "deepseek:deepseek-chat",
        provider: { name: "deepseek", apiKey: "sk-ds-test" },
      });
      const custom = selectFn.mock.calls[1]?.[0];
      expect(custom.message).toBe("Custom API provider");
      const choices = custom.choices as Array<{ name: string; value: string }>;
      expect(choices.map((c) => c.value)).toContain("xai");
      expect(strip(choices.find((c) => c.value === "vercel")?.name ?? "")).toMatch(/^vercel\s+V0_API_KEY$/);
      expect(passwordFn.mock.calls[0]?.[0].message).toBe("API key for deepseek (DEEPSEEK_API_KEY)");
      const validate = passwordFn.mock.calls[0]?.[0].validate as (v: string) => true | string;
      expect(validate("")).not.toBe(true);
    });

    it("on a reconfigure, an empty key keeps the one the instance has", async () => {
      selectFn.mockResolvedValueOnce("openai");
      passwordFn.mockResolvedValueOnce("");

      expect(await promptModelChoice({ reconfigure: true })).toEqual({
        model: "openai:gpt-4o",
        provider: { name: "openai" },
      });
      const validate = passwordFn.mock.calls[0]?.[0].validate as (v: string) => true | string;
      expect(validate("")).toBe(true);
    });

    it("an OpenAI-compatible server: its name, URL, model and optional key; probed via localhost", async () => {
      selectFn.mockResolvedValueOnce("openai-compatible");
      inputFn
        .mockResolvedValueOnce("vllm-lab")
        .mockResolvedValueOnce("http://host.docker.internal:8000/v1")
        .mockResolvedValueOnce("meta-llama/Llama-3.1-8B");
      passwordFn.mockResolvedValueOnce("");

      expect(await promptModelChoice({ reconfigure: false })).toEqual({
        model: "vllm-lab:meta-llama/Llama-3.1-8B",
        provider: { name: "vllm-lab", baseUrl: "http://host.docker.internal:8000/v1" },
      });
      expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe("http://localhost:8000/v1/models");
      const nameCheck = inputFn.mock.calls[0]?.[0].validate as (v: string) => true | string;
      expect(nameCheck("vllm-lab")).toBe(true);
      expect(nameCheck("openai")).toContain("built in");
      expect(nameCheck("vllm")).toContain("reserved");
      expect(nameCheck("deepseek")).toBe("deepseek is a custom API provider: choose Custom");
      expect(nameCheck("Bad Name")).not.toBe(true);
    });

    it("Ollama: its URL for .env and the ollama: model, with no provider", async () => {
      selectFn.mockResolvedValueOnce("ollama");
      inputFn.mockResolvedValueOnce("http://host.docker.internal:11434").mockResolvedValueOnce("llama3.1");

      expect(await promptModelChoice({ reconfigure: false })).toEqual({
        model: "ollama:llama3.1",
        ollamaHost: "http://host.docker.internal:11434",
      });
      expect(passwordFn).not.toHaveBeenCalled();
    });
  });

  describe("applyModelChoice", () => {
    const request = vi.fn();
    const connect = async () => ({ request }) as never;

    beforeEach(() => {
      request.mockReset().mockResolvedValue({});
    });

    it("stores a built-in provider, adds the model and makes it the default", async () => {
      const ok = await applyModelChoice(connect, {
        model: "anthropic:claude-sonnet-4-6",
        provider: { name: "anthropic", apiKey: "sk-ant-test" },
      });

      expect(ok).toBe(true);
      expect(request.mock.calls).toEqual([
        ["POST", "/model-providers", expect.objectContaining({ body: { name: "anthropic", api_key: "sk-ant-test" } })],
        ["POST", "/models", expect.objectContaining({ body: { model: "anthropic:claude-sonnet-4-6" } })],
        ["PUT", "/models/default", expect.objectContaining({ body: { model: "anthropic:claude-sonnet-4-6" } })],
      ]);
      expect(output()).toContain("Default model: anthropic:claude-sonnet-4-6");
    });

    it("stores a custom API provider with its key and no URL", async () => {
      const ok = await applyModelChoice(connect, {
        model: "deepseek:deepseek-chat",
        provider: { name: "deepseek", apiKey: "sk-ds-test" },
      });

      expect(ok).toBe(true);
      expect(request.mock.calls).toEqual([
        ["POST", "/model-providers", expect.objectContaining({ body: { name: "deepseek", api_key: "sk-ds-test" } })],
        ["POST", "/models", expect.objectContaining({ body: { model: "deepseek:deepseek-chat" } })],
        ["PUT", "/models/default", expect.objectContaining({ body: { model: "deepseek:deepseek-chat" } })],
      ]);
    });

    it("names a custom provider's variable when the instance environment sets it", async () => {
      request.mockRejectedValueOnce(refusal(409, "provider_from_environment", "env"));

      await applyModelChoice(connect, {
        model: "deepseek:deepseek-chat",
        provider: { name: "deepseek", apiKey: "sk-ds-test" },
      });

      expect(output()).toContain(
        `    ${CLI_NAME} stack config set DEEPSEEK_API_KEY <key> --secret && ${CLI_NAME} stack restart`,
      );
      expect(output()).toContain("    ixora models providers add deepseek\n");
    });

    it("stores an OpenAI-compatible server with its URL and no key", async () => {
      await applyModelChoice(connect, {
        model: "vllm-lab:meta-llama/Llama-3.1-8B",
        provider: { name: "vllm-lab", baseUrl: "http://host.docker.internal:8000/v1" },
      });

      expect(request.mock.calls[0]).toEqual([
        "POST",
        "/model-providers",
        expect.objectContaining({
          body: { name: "vllm-lab", base_url: "http://host.docker.internal:8000/v1" },
        }),
      ]);
    });

    it("Ollama and a reconfigure's empty key store no provider", async () => {
      await applyModelChoice(connect, { model: "ollama:llama3.1", ollamaHost: "http://h:11434" });
      await applyModelChoice(connect, { model: "openai:gpt-4o", provider: { name: "openai" } });

      expect(request.mock.calls.map((c) => `${c[0]} ${c[1]}`)).toEqual([
        "POST /models",
        "PUT /models/default",
        "POST /models",
        "PUT /models/default",
      ]);
    });

    it("updates a provider already stored", async () => {
      request
        .mockRejectedValueOnce(refusal(409, "provider_name_taken", "taken"))
        .mockResolvedValueOnce([{ name: "openai", source: "api", base_url: null }]);

      const ok = await applyModelChoice(connect, {
        model: "openai:gpt-4o",
        provider: { name: "openai", apiKey: "sk-new" },
      });

      expect(ok).toBe(true);
      expect(request.mock.calls[2]).toEqual([
        "PATCH",
        "/model-providers/openai",
        expect.objectContaining({ body: { api_key: "sk-new" } }),
      ]);
      expect(request.mock.calls.map((c) => c[1])).toEqual([
        "/model-providers",
        "/model-providers",
        "/model-providers/openai",
        "/models",
        "/models/default",
      ]);
    });

    it("leaves a keyless server stored with the same URL as it is on a re-run", async () => {
      request
        .mockRejectedValueOnce(refusal(409, "provider_name_taken", "taken"))
        .mockResolvedValueOnce([
          { name: "vllm-lab", source: "api", base_url: "http://host.docker.internal:8000/v1" },
        ]);

      const ok = await applyModelChoice(connect, {
        model: "vllm-lab:m1",
        provider: { name: "vllm-lab", baseUrl: "http://host.docker.internal:8000/v1/" },
      });

      expect(ok).toBe(true);
      expect(request.mock.calls.map((c) => [c[0], c[1]])).toEqual([
        ["POST", "/model-providers"],
        ["GET", "/model-providers"],
        ["POST", "/models"],
        ["PUT", "/models/default"],
      ]);
    });

    it("uses a provider the instance environment sets", async () => {
      request.mockRejectedValueOnce(refusal(409, "provider_from_environment", "env"));

      const ok = await applyModelChoice(connect, {
        model: "vllm-lab:meta-llama/Llama-3.1-8B",
        provider: { name: "vllm-lab", baseUrl: "http://host.docker.internal:8000/v1" },
      });

      expect(ok).toBe(true);
      expect(output()).toContain("set in the instance environment; using it");
      expect(request.mock.calls.map((c) => c[1])).toEqual(["/model-providers", "/models", "/models/default"]);
    });

    it("warns that a typed key was not stored when the instance environment sets the provider", async () => {
      const detail =
        "Provider 'anthropic' is set in the instance environment (ANTHROPIC_API_KEY); change it there and restart the instance.";
      request.mockRejectedValueOnce(refusal(409, "provider_from_environment", detail));

      const ok = await applyModelChoice(
        connect,
        { model: "anthropic:claude-sonnet-4-6", provider: { name: "anthropic", apiKey: "sk-ant-rotated" } },
        " --instance default",
      );

      expect(ok).toBe(true);
      expect(output()).toContain(`Warning: The key you entered for anthropic was not stored. ${detail}`);
      expect(output()).toContain(
        `    ${CLI_NAME} stack config set ANTHROPIC_API_KEY <key> --secret && ${CLI_NAME} stack restart`,
      );
      expect(output()).toContain("    ixora models providers add anthropic --instance default");
      expect(output()).not.toContain("using it");
      expect(output()).not.toContain("sk-ant-rotated");
      expect(request.mock.calls.map((c) => c[1])).toEqual(["/model-providers", "/models", "/models/default"]);
    });

    it("a refused provider stops the rest and prints the reason and the commands to finish", async () => {
      const detail = "Provider 'anthropic' refused the key (authentication_error)";
      request.mockRejectedValueOnce(refusal(400, "provider_auth_failed", detail));

      const ok = await applyModelChoice(
        connect,
        { model: "anthropic:claude-sonnet-4-6", provider: { name: "anthropic", apiKey: "bad" } },
        " --instance default",
      );

      expect(ok).toBe(false);
      expect(request).toHaveBeenCalledTimes(1);
      expect(output()).toContain(`Warning: The stack is up, but its model is not set: ${detail}`);
      expect(output()).toContain(
        "    ixora models providers add anthropic --instance default\n" +
          "    ixora models default anthropic:claude-sonnet-4-6 --instance default",
      );
    });

    it("names --base-url and --no-key for a refused server without a key", async () => {
      request.mockRejectedValueOnce(refusal(400, "provider_unreachable", "no answer"));

      await applyModelChoice(connect, {
        model: "local:qwen",
        provider: { name: "local", baseUrl: "http://host.docker.internal:8000/v1" },
      });

      expect(output()).toContain(
        "ixora models providers add local --base-url http://host.docker.internal:8000/v1 --no-key",
      );
    });

    it("a refused default prints only the default command", async () => {
      request
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(refusal(400, "model_unavailable", "does not build"));

      const ok = await applyModelChoice(connect, {
        model: "openai:gpt-4o",
        provider: { name: "openai", apiKey: "sk" },
      });

      expect(ok).toBe(false);
      expect(output()).toContain("its model is not set: does not build");
      expect(output()).not.toContain("models providers add");
      expect(output()).toContain("    ixora models default openai:gpt-4o");
    });

    it("an unreachable instance prints the reason and every command", async () => {
      const ok = await applyModelChoice(
        async () => {
          throw new Error("Instance 'default' is not running.");
        },
        { model: "openai:gpt-4o", provider: { name: "openai", apiKey: "sk" } },
      );

      expect(ok).toBe(false);
      expect(request).not.toHaveBeenCalled();
      expect(output()).toContain("its model is not set: Instance 'default' is not running.");
      expect(output()).toContain("ixora models providers add openai");
      expect(output()).toContain("ixora models default openai:gpt-4o");
    });
  });
});
