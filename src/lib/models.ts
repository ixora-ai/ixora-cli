import { input, password, select } from "@inquirer/prompts";
import type { AgentOSClient } from "@worksofadam/agentos-sdk";
import { jsonBody } from "./agentos-admin.js";
import { describeError, sanitizeServerMessage } from "./agentos-errors.js";
import {
  CLI_NAME,
  AGNO_PROVIDER_PREFIXES,
  BUILT_IN_MODEL_PROVIDERS,
  CUSTOM_MODEL_PROVIDERS,
  PROVIDERS,
} from "./constants.js";
import { envGet } from "./env.js";
import { info, success, warn, dim } from "./ui.js";

/** Split a `provider:model-id` string; null when it isn't that shape.
 * Commas are rejected: the platform's IXORA_MODELS uses them as separators. */
export function parseModelId(
  modelId: string,
): { provider: string; id: string } | null {
  if (modelId.includes(",")) return null;
  const idx = modelId.indexOf(":");
  if (idx <= 0 || idx === modelId.length - 1) return null;
  return { provider: modelId.slice(0, idx), id: modelId.slice(idx + 1) };
}

/**
 * The model `ixora stack install` sets up. Nothing of it goes to `.env` but
 * Ollama's URL: once the stack is healthy, `applyModelChoice` stores the
 * provider, adds the model to the catalog and makes it the default through
 * the instance's API.
 */
export interface ModelChoice {
  /** `provider:model-id`: added to the catalog and made the default. */
  model: string;
  /** The model provider to store: a built-in, a custom API provider or an
   * OpenAI-compatible server; none for Ollama, which agno reaches through OLLAMA_HOST. */
  provider?: {
    name: string;
    /** An OpenAI-compatible server's URL. */
    baseUrl?: string;
    /** Undefined: no key (an OpenAI-compatible server without auth, or the key kept on reconfigure). */
    apiKey?: string;
  };
  /** Ollama's URL, written to `.env` as OLLAMA_HOST. */
  ollamaHost?: string;
}

const PROVIDER_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/** Why an OpenAI-compatible server cannot take `name` (the platform's rules), or null. */
function providerNameError(name: string): string | null {
  if (!PROVIDER_NAME_RE.test(name)) {
    return "Lower-case letters, digits, - and _; start with a letter; at most 32";
  }
  if (BUILT_IN_MODEL_PROVIDERS.includes(name)) return `${name} is built in: choose it from the list`;
  if (CUSTOM_MODEL_PROVIDERS[name]) return `${name} is a custom API provider: choose Custom`;
  if (name === "custom" || name === "openai-compatible" || AGNO_PROVIDER_PREFIXES.includes(name)) {
    return `${name} is a reserved provider name. Choose another, e.g. vllm-lab`;
  }
  return null;
}

/** Host-side probe of a container-side URL (host.docker.internal never resolves on the host): the HTTP status, or undefined when unreachable. */
async function probe(url: string): Promise<number | undefined> {
  try {
    const response = await fetch(url.replace("host.docker.internal", "localhost"), {
      signal: AbortSignal.timeout(5000),
    });
    return response.status;
  } catch {
    return undefined;
  }
}

/** The key prompt of a provider that needs one; on a reconfigure, Enter keeps the stored key. */
async function promptKey(label: string, reconfigure: boolean): Promise<string> {
  return password({
    message: reconfigure ? `API key for ${label} (Enter to keep the current key)` : `API key for ${label}`,
    mask: "*",
    validate: (value) => (value || reconfigure ? true : "An API key is required"),
  });
}

/**
 * Install's model prompts: the provider, then its key, URL or model. A custom
 * API provider comes from `CUSTOM_MODEL_PROVIDERS`: install asks before the
 * stack is up. On a reconfigure, an empty key keeps the key the instance has.
 */
export async function promptModelChoice(opts: { reconfigure: boolean }): Promise<ModelChoice> {
  const provider = await select<string>({
    message: "Select a model provider",
    choices: Object.values(PROVIDERS).map((p) => ({
      name: `${p.label.padEnd(18)}${dim(p.description)}`,
      value: p.name,
    })),
    default: "anthropic",
  });

  let choice: ModelChoice;
  if (provider === "openai-compatible") {
    console.log();
    info("OpenAI-Compatible Server");
    console.log();
    console.log(
      `  ${dim("Any OpenAI-protocol server: vLLM, LiteLLM, LocalAI, self-hosted fine-tunes, etc.")}`,
    );
    console.log(`  ${dim("The name is the model-ID prefix. The base URL includes the API version (/v1).")}`);
    console.log();

    const name = (
      await input({
        message: "Provider name",
        default: "local",
        validate: (v) => providerNameError(v.trim()) ?? true,
      })
    ).trim();
    const baseUrl = (
      await input({
        message: "Base URL",
        default: "http://host.docker.internal:8000/v1",
        validate: (v) => (/^https?:\/\/[^\s/]+/.test(v.trim()) ? true : "Enter an http:// or https:// URL"),
      })
    ).trim();
    const modelName = (
      await input({
        message: "Model name",
        validate: (v) => (v.trim() ? true : "Model name is required"),
      })
    ).trim();

    const status = await probe(`${baseUrl.replace(/\/$/, "")}/models`);
    if (status !== undefined && (status < 400 || status === 401)) {
      success("Server is reachable");
    } else {
      warn(status === undefined ? `Could not reach ${baseUrl}` : `Server returned HTTP ${status}`);
      console.log("  Install will continue; the instance tests the URL when it adds the provider.");
    }

    const apiKey = await password({
      message: `API key for ${name} (optional: Enter for a server without auth)`,
      mask: "*",
    });
    choice = {
      model: `${name}:${modelName}`,
      provider: { name, baseUrl, ...(apiKey ? { apiKey } : {}) },
    };
  } else if (provider === "ollama") {
    console.log();
    info("Ollama Setup");
    console.log();
    console.log(
      `  ${dim("Ollama must be running on your machine and listening on all interfaces.")}`,
    );
    console.log(
      `  ${dim("Default URL works for macOS and Windows (Docker Desktop).")}`,
    );
    console.log(
      `  ${dim("Linux users: use your host IP (e.g., http://172.17.0.1:11434).")}`,
    );
    console.log();

    const ollamaHost = await input({
      message: "Ollama URL",
      default: envGet("OLLAMA_HOST") || "http://host.docker.internal:11434",
    });
    const modelName = await input({
      message: "Model name",
      default: PROVIDERS.ollama!.agentModel.slice("ollama:".length),
    });

    const status = await probe(`${ollamaHost}/api/tags`);
    if (status !== undefined && status < 400) {
      success("Ollama is reachable");
    } else {
      warn(`Could not reach Ollama at ${ollamaHost}`);
      console.log(
        "  Make sure Ollama is running and accessible from Docker containers.",
      );
    }
    choice = { model: `ollama:${modelName}`, ollamaHost };
  } else if (provider === "custom") {
    // One of agno's providers that takes one API key: the model is agno's `<name>:<id>`.
    const name = await select<string>({
      message: "Custom API provider",
      choices: Object.entries(CUSTOM_MODEL_PROVIDERS).map(([value, variable]) => ({
        name: `${value.padEnd(16)}${dim(variable)}`,
        value,
      })),
    });
    const modelName = (
      await input({
        message: "Model name",
        validate: (v) => (v.trim() ? true : "Model name is required"),
      })
    ).trim();
    const apiKey = await promptKey(`${name} (${CUSTOM_MODEL_PROVIDERS[name]})`, opts.reconfigure);
    choice = { model: `${name}:${modelName}`, provider: { name, ...(apiKey ? { apiKey } : {}) } };
  } else {
    // A built-in provider: its default model and its key.
    const apiKey = await promptKey(provider, opts.reconfigure);
    choice = {
      model: PROVIDERS[provider]!.agentModel,
      provider: { name: provider, ...(apiKey ? { apiKey } : {}) },
    };
  }

  success(`Provider: ${provider} (${choice.model})`);
  return choice;
}

function errorIdOf(err: unknown): string | undefined {
  const id = (err as { errorId?: unknown } | null)?.errorId;
  return typeof id === "string" ? id : undefined;
}

/** The server's reason: a refusal's detail as it words it, anything else as the CLI describes it. */
function reasonOf(err: unknown): string {
  return errorIdOf(err) && err instanceof Error ? sanitizeServerMessage(err.message) : describeError(err).message;
}

/**
 * Apply install's model choice to the instance: store the provider (or
 * update it when it is already stored), add the model to the catalog, and
 * make it the default. A provider the instance environment sets is used as
 * it is. A refused step stops the rest: its reason is printed as a warning
 * with the commands that finish the job, and false is returned; so is a
 * failure to reach the instance (`connect`). `target` is appended to those
 * commands (e.g. ` --instance default`).
 */
export async function applyModelChoice(
  connect: () => Promise<AgentOSClient>,
  choice: ModelChoice,
  target = "",
): Promise<boolean> {
  const { model, provider } = choice;
  const setDefault = `ixora models default ${model}${target}`;
  // A reconfigure's empty key for a built-in provider keeps the one stored.
  const store = provider && (provider.apiKey || provider.baseUrl) ? provider : undefined;
  const url = store?.baseUrl ? ` --base-url ${store.baseUrl}` : "";
  let finish = store
    ? [
        `ixora models providers add ${store.name}${url}${store.baseUrl && !store.apiKey ? " --no-api-key" : ""}${target}`,
        setDefault,
      ]
    : [setDefault];
  try {
    const client = await connect();
    if (store) {
      const change: Record<string, string> = {};
      if (store.baseUrl) change.base_url = store.baseUrl;
      if (store.apiKey) change.api_key = store.apiKey;
      try {
        await client.request("POST", "/model-providers", jsonBody({ name: store.name, ...change }));
        success(`Added model provider ${store.name}`);
      } catch (err) {
        const id = errorIdOf(err);
        if (id === "provider_from_environment" && store.apiKey) {
          // The typed key would be dropped silently while .env keeps serving the old one.
          const variable = BUILT_IN_MODEL_PROVIDERS.includes(store.name)
            ? `${store.name.toUpperCase()}_API_KEY`
            : (CUSTOM_MODEL_PROVIDERS[store.name] ?? "<variable>");
          warn(`The key you entered for ${store.name} was not stored. ${reasonOf(err)}`);
          console.log("  To use the new key, set it in the environment:");
          console.log(`    ${CLI_NAME} stack config set ${variable} --secret && ${CLI_NAME} stack restart`);
          console.log(`  Or remove it from .env (${CLI_NAME} stack config edit), run ${CLI_NAME} stack restart, then:`);
          console.log(`    ixora models providers add ${store.name}${url}${target}`);
        } else if (id === "provider_from_environment") {
          info(`Model provider ${store.name} is set in the instance environment; using it`);
        } else if (id === "provider_name_taken") {
          // A re-run with the same keyless server has nothing to change, and the
          // instance refuses an update that changes nothing.
          const trim = (u: string | null | undefined) => (u ?? "").replace(/\/+$/, "");
          const stored = (
            await client.request<Array<{ name: string; source: string; base_url: string | null }>>(
              "GET",
              "/model-providers",
            )
          ).find((p) => p.name === store.name && p.source === "api");
          if (!store.apiKey && stored && trim(stored.base_url) === trim(store.baseUrl)) {
            info(`Model provider ${store.name} is already set up`);
          } else {
            finish = [
              `ixora models providers update ${store.name}${url}${store.apiKey ? " --new-api-key" : ""}${target}`,
              setDefault,
            ];
            await client.request(
              "PATCH",
              `/model-providers/${encodeURIComponent(store.name)}`,
              jsonBody(change),
            );
            success(`Updated model provider ${store.name}`);
          }
        } else {
          throw err;
        }
      }
      finish = [setDefault];
    }
    await client.request("POST", "/models", jsonBody({ model }));
    await client.request("PUT", "/models/default", jsonBody({ model }));
    success(`Default model: ${model}`);
    return true;
  } catch (err) {
    warn(`The stack is up, but its model is not set: ${reasonOf(err)}`);
    console.log("  Finish with:");
    for (const command of finish) console.log(`    ${command}`);
    return false;
  }
}
