import { checkbox, password } from "../lib/lazy-deps.js";
import { type AgentOSClient, APIError } from "@worksofadam/agentos-sdk";
import chalk from "chalk";
import { Command } from "commander";
import {
  formatTimestamp,
  isPromptCancellation,
  jsonBody,
  promptSecret,
  readStdinSecret,
} from "../lib/agentos-admin.js";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { ConfigError, handleError, sanitizeServerMessage } from "../lib/agentos-errors.js";
import {
  getOutputFormat,
  outputList,
  printJson,
  writeError,
  writeWarning,
} from "../lib/agentos-output.js";
import {
  askText,
  canPick,
  confirmAction,
  needArgument,
  pickOne,
} from "../lib/agentos-pick.js";
import type { CatalogModel } from "../lib/agentos-set-model.js";
import { BUILT_IN_MODEL_PROVIDERS } from "../lib/constants.js";

// `ixora models providers` (admin) — model providers stored on the instance
// (`/model-providers`): named sign-ons to model APIs whose name is the model-ID
// prefix. `anthropic`, `openai` and `google` are built in (fixed URL, key
// required); a custom API provider is one of agno's providers that takes one
// key (`deepseek`, `xai`, ...; the instance lists them at
// `/model-providers/supported`, with the variable agno reads the key from);
// any other name is an OpenAI-compatible server (`--base-url`, key optional).
// The instance tests the key before it stores it, seals it in its
// vault, and agents use a change on their next model call. Providers set in
// the instance environment are listed read-only. The key goes from a masked
// prompt or stdin to the instance: never on argv, never in output.
//
// The provider's key flags say `api-key`: the root program owns `--key` and
// `--key-stdin` (the credential for the request) and consumes them wherever
// they appear. The root's preAction hook refuses one that is not an Ixora
// credential (refuseProviderKeyAsCredential) before any request, so a
// provider key typed there is never sent as the bearer.

type JsonObject = Record<string, unknown>;

/** A provider as the server shows it (never the key). */
export interface ModelProvider {
  id: string | null;
  name: string;
  kind: "anthropic" | "openai" | "google" | "custom" | "openai-compatible";
  /** `api`: stored on the instance; `environment`: set in its environment (read-only). */
  source: "api" | "environment";
  /** False only for a stored row an environment provider shadows. */
  active: boolean;
  base_url: string | null;
  has_key: boolean;
  credential_version: number | null;
  added_by: string | null;
  created_at: string | null;
  updated_at: string | null;
  last_checked_at: string | null;
}

/** Add, update and check: the provider plus what the probe found. */
export interface ProviderResult extends ModelProvider {
  /** The model IDs an OpenAI-compatible server lists; null when unknown or built in. */
  served_models: string[] | null;
  warning: string | null;
}

/** A custom API provider the instance can add (`GET /model-providers/supported`). */
export interface SupportedProvider {
  name: string;
  kind: "custom";
  /** The variable agno reads the key from; set in the instance environment, it makes an environment provider. */
  key_variable: string;
  /** Whether adding it tests the key. */
  checks_key: boolean;
  base_url: string | null;
}

export const providersCommand = new Command("providers").description(
  "Manage model providers: the stored sign-ons to model APIs (admin)",
);

/** How many served model IDs a listing shows before `… and <k> more`. */
const SERVED_SHOWN = 20;

/**
 * Refusals whose detail says what to fix, printed bare rather than as
 * `Invalid request:` / `Validation error:`. The 409s print bare through
 * `handleError`.
 */
const REFUSALS: ReadonlySet<string> = new Set([
  "invalid_provider",
  "provider_url_refused",
  "provider_key_required",
  "provider_auth_failed",
  "provider_unreachable",
]);

export function reportRefusal(err: unknown): boolean {
  if (!(err instanceof APIError) || !REFUSALS.has(err.errorId ?? "")) return false;
  writeError(sanitizeServerMessage(err.message));
  process.exitCode = 1;
  return true;
}

function notFoundContext(cmd: Command, name: string) {
  return {
    resource: "Model provider",
    identifier: name,
    listCommand: "ixora models providers list",
    ...urlContext(cmd),
  };
}

function providerPath(name: string, suffix = ""): string {
  return `/model-providers/${encodeURIComponent(name)}${suffix}`;
}

function writeDone(message: string): void {
  process.stdout.write(`${chalk.green("✓")} ${message}\n`);
}

function writeFailed(message: string): void {
  process.stderr.write(`${chalk.red("✗")} ${message}\n`);
}

/** Served model IDs, dim, one per line: at most `SERVED_SHOWN`. */
function writeServed(ids: string[]): void {
  for (const id of ids.slice(0, SERVED_SHOWN)) process.stdout.write(`${chalk.dim(id)}\n`);
  if (ids.length > SERVED_SHOWN) {
    process.stdout.write(`${chalk.dim(`… and ${ids.length - SERVED_SHOWN} more`)}\n`);
  }
}

function servedCount(ids: string[]): string {
  return `${ids.length} model${ids.length === 1 ? "" : "s"} served`;
}

/**
 * Refuse a credential from the root `--key` or `--key-stdin` that is not an
 * Ixora credential (`ixp_…`, `agno_pat_…`): on these commands it is most
 * likely the provider's key, which must not become the request's bearer.
 * Called by the preAction hook, before the version check sends GET /info.
 */
export function refuseProviderKeyAsCredential(key: string | undefined, flag: string): void {
  if (key !== undefined && !/^(ixp_|agno_pat_)/.test(key)) {
    throw new ConfigError(
      `${flag} is your credential for the request (ixp_… or agno_pat_…), not the provider's API key. Nothing was sent. Give the API key at the prompt or with --api-key-stdin.`,
    );
  }
}

function needTerminal(): ConfigError {
  return new ConfigError(
    "stdin is not a terminal: pass the key with --api-key-stdin, or --no-api-key for a server without auth",
  );
}

/** The select value for "an OpenAI-compatible server" (never a built-in name). */
export const OPENAI_COMPATIBLE_CHOICE = "openai-compatible";
/** The select value for "a custom API provider" (a reserved provider name). */
const CUSTOM_CHOICE = "custom";
/** The custom providers the picker's label names first, when the instance has them. */
const FEATURED_CUSTOM = ["deepseek", "xai", "together"];

const NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/** Why a built-in or custom provider cannot be added again, or undefined when it can. */
function takenReason(provider: ModelProvider | undefined): string | undefined {
  if (!provider) return undefined;
  return provider.source === "environment"
    ? "set in the instance environment"
    : "already added: change it with models providers update";
}

/** What a provider row shows in a picker: its kind, and its URL or source. */
export function providerHint(p: ModelProvider): string {
  const where = p.base_url ?? (p.source === "environment" ? "instance environment" : "stored");
  return `${p.kind}, ${where}${p.active ? "" : ", shadowed by the environment"}`;
}

/**
 * `update`, `check` and `remove` with no name: choose one of the stored
 * providers (source api), the only ones they act on. Without a terminal and
 * table output, the name stays required.
 */
async function chooseStored(cmd: Command, client: AgentOSClient): Promise<ModelProvider> {
  if (!canPick(cmd)) throw needArgument("a provider name", "ixora models providers list");
  const stored = (await client.request<ModelProvider[]>("GET", "/model-providers")).filter(
    (p) => p.source === "api",
  );
  return pickOne(
    "Provider",
    stored.map((p) => ({ name: `${p.name}  ${chalk.dim(providerHint(p))}`, value: p })),
    {
      empty: `No stored model providers on ${instanceLabel(cmd)}. Add one first: ixora models providers add`,
    },
  );
}

/** What `update` changes on a chosen provider. A built-in's URL is fixed: only its key. */
async function chooseChange(p: ModelProvider): Promise<"key" | "url"> {
  if (p.kind !== "openai-compatible") return "key";
  return pickOne<"key" | "url">(
    "Change",
    [
      { name: "A new API key", value: "key" },
      { name: p.has_key ? "A new URL (asks for the key again)" : "A new URL", value: "url" },
    ],
    { empty: "Nothing to change" },
  );
}

async function fetchSupported(client: AgentOSClient): Promise<SupportedProvider[]> {
  return client.request<SupportedProvider[]>("GET", "/model-providers/supported");
}

/** The picker's label for the custom choice, naming a few of the instance's. */
function customLabel(supported: SupportedProvider[]): string {
  const names = supported.map((p) => p.name);
  if (names.length === 0) return "Custom API provider";
  let shown = FEATURED_CUSTOM.filter((n) => names.includes(n));
  if (shown.length === 0) shown = names.slice(0, 3);
  return shown.length < names.length
    ? `Custom API provider (${[...shown, "…"].join(", ")})`
    : `Custom API provider (${shown.join(", ")})`;
}

async function promptBaseUrl(): Promise<string> {
  return askText("Base URL, including /v1 (e.g. https://vllm.example.com/v1)", {
    validate: (v) => /^https?:\/\/[^\s/]+/.test(v) || "Enter an http:// or https:// URL",
  });
}

/** A provider chosen or named for `add`: a custom one carries its supported entry. */
interface Chosen {
  name: string;
  baseUrl?: string;
  custom?: SupportedProvider;
}

/**
 * `models providers add` with no name: choose a built-in provider, a custom
 * API provider (then which one) or an OpenAI-compatible server (then its name
 * and URL). Providers the instance already has are shown disabled with the
 * reason.
 */
async function chooseProvider(client: AgentOSClient): Promise<Chosen> {
  const [providers, supported] = await Promise.all([
    client.request<ModelProvider[]>("GET", "/model-providers"),
    fetchSupported(client),
  ]);
  const byName = new Map(providers.filter((p) => p.active).map((p) => [p.name, p]));
  // The OpenAI-compatible choice is always enabled, so `empty` never shows.
  const choice = await pickOne(
    "Provider",
    [
      ...BUILT_IN_MODEL_PROVIDERS.map((name) => ({
        name,
        value: name,
        disabled: takenReason(byName.get(name)) ?? false,
      })),
      {
        name: customLabel(supported),
        value: CUSTOM_CHOICE,
        disabled: supported.length === 0 ? "none on this instance" : false,
      },
      {
        name: "OpenAI-compatible server (vLLM, LiteLLM, Ollama, LM Studio, ...)",
        value: OPENAI_COMPATIBLE_CHOICE,
      },
    ],
    { empty: "No provider to add" },
  );
  if (choice === CUSTOM_CHOICE) {
    const custom = await pickOne(
      "Custom API provider",
      supported.map((p) => ({
        name: `${p.name}  ${chalk.dim(p.key_variable)}`,
        value: p,
        disabled: takenReason(byName.get(p.name)) ?? false,
      })),
      { empty: "Every custom API provider is already set up on this instance" },
    );
    return { name: custom.name, custom };
  }
  if (choice !== OPENAI_COMPATIBLE_CHOICE) return { name: choice };
  const name = await askText("Name (the model-ID prefix, e.g. vllm-lab)", {
    validate: (n) => {
      if (!NAME_RE.test(n)) return "Lower-case letters, digits, - and _; start with a letter; at most 32";
      if (BUILT_IN_MODEL_PROVIDERS.includes(n)) return `${n} is built in: choose it from the list`;
      if (supported.some((p) => p.name === n)) {
        return `${n} is a custom API provider: choose it from the list`;
      }
      if (byName.has(n)) return `${n} is already a provider on this instance`;
      return true;
    },
  });
  return { name, baseUrl: await promptBaseUrl() };
}

/** The "Added provider …" line (and the probe's warning) for table output. */
function writeAdded(result: ProviderResult, instance: string): void {
  const served = result.served_models ?? [];
  // A warning says the key was not checked.
  const suffix =
    result.kind !== "openai-compatible"
      ? result.warning
        ? ""
        : " (key accepted)"
      : served.length > 0
        ? `: ${servedCount(served)}`
        : "";
  writeDone(`Added provider ${result.name} on ${instance}${suffix}`);
  if (result.warning) writeWarning(result.warning);
}

/**
 * The terminal flow of `models providers add` with no name, for `models add`:
 * choose a built-in provider, a custom API provider or an OpenAI-compatible
 * server, give its key, and store it. Prints the added line; returns what the
 * instance answered.
 */
export async function addProviderInteractively(
  client: AgentOSClient,
  instance: string,
): Promise<ProviderResult> {
  const { name, baseUrl, custom } = await chooseProvider(client);
  const required = BUILT_IN_MODEL_PROVIDERS.includes(name) || custom !== undefined;
  const apiKey = await addKey(name, required, { apiKey: true }, custom?.key_variable);
  const body: JsonObject = { name };
  if (baseUrl !== undefined) body.base_url = baseUrl;
  if (apiKey !== undefined) body.api_key = apiKey;
  const result = await client.request<ProviderResult>("POST", "/model-providers", jsonBody(body));
  writeAdded(result, instance);
  return result;
}

/** `POST /models` for each served ID; a refusal is recorded, not thrown. */
async function addToCatalog(
  client: AgentOSClient,
  provider: string,
  ids: string[],
): Promise<{ added: string[]; failed: Array<{ model: string; error: string }> }> {
  const added: string[] = [];
  const failed: Array<{ model: string; error: string }> = [];
  for (const id of ids) {
    const model = `${provider}:${id}`;
    try {
      await client.request("POST", "/models", jsonBody({ model }));
      added.push(model);
    } catch (err) {
      if (!(err instanceof APIError)) throw err;
      failed.push({ model, error: err.message });
    }
  }
  return { added, failed };
}

// ── Commands ──────────────────────────────────────────────────────────────

providersCommand
  .command("list")
  .description("List the model providers: the instance environment's first, then the stored ones")
  .action(async (_options, cmd: Command) => {
    try {
      const providers = await getClient(cmd).request<ModelProvider[]>("GET", "/model-providers");
      const rows =
        getOutputFormat(cmd) === "table"
          ? providers.map((p) => ({
              name: p.name,
              kind: p.kind,
              source: p.source === "api" && !p.active ? "api (shadowed)" : p.source,
              base_url: p.base_url ?? "-",
              key: p.has_key ? "set" : "none",
              version: p.credential_version ?? "-",
              checked: formatTimestamp(p.last_checked_at, "-"),
            }))
          : (providers as unknown as JsonObject[]);
      await outputList(cmd, rows, {
        columns: ["NAME", "KIND", "SOURCE", "BASE URL", "KEY", "VERSION", "CHECKED"],
        keys: ["name", "kind", "source", "base_url", "key", "version", "checked"],
        hints: {
          name: { protected: true },
          base_url: { overflow: "truncate-middle" },
          checked: { priority: 1 },
          version: { priority: 2 },
        },
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

interface AddOptions {
  baseUrl?: string;
  apiKeyStdin?: boolean;
  /** False with --no-api-key. */
  apiKey: boolean;
  discover?: boolean;
}

/**
 * The key to send: from stdin, none (--no-api-key), or prompted. A built-in or
 * custom provider's key is required; `variable` names where agno reads a
 * custom provider's key.
 */
async function addKey(
  name: string,
  required: boolean,
  opts: AddOptions,
  variable?: string,
): Promise<string | undefined> {
  if (opts.apiKeyStdin) return readStdinSecret("--api-key-stdin");
  if (!opts.apiKey) return undefined;
  if (!process.stdin.isTTY) throw needTerminal();
  if (required) return promptSecret(variable ? `API key for ${name} (${variable})` : `API key for ${name}`);
  const key = await password(
    { message: `API key for ${name} (Enter for none)`, mask: "*" },
    { output: process.stderr },
  );
  return key || undefined;
}

providersCommand
  .command("add")
  .argument(
    "[name]",
    "anthropic, openai, google, a custom API provider such as deepseek, or an OpenAI-compatible server's name (the model-ID prefix); omit it to choose in a terminal",
  )
  .description("Test an API key and store the provider on the instance (key prompted, or --api-key-stdin)")
  .option("--base-url <url>", "An OpenAI-compatible server's URL, including /v1")
  .option("--api-key-stdin", "Read the API key from stdin")
  .option("--no-api-key", "Store an OpenAI-compatible server that needs no key")
  .option("--discover", "Add every model the server serves to the catalog")
  .action(async (nameArg: string | undefined, _options, cmd: Command) => {
    // Local options: the root owns --key and --key-stdin (the request credential).
    const opts = cmd.opts<AddOptions>();
    try {
      const client = getClient(cmd);
      let name = nameArg;
      let baseUrl = opts.baseUrl;
      let custom: SupportedProvider | undefined;
      if (name === undefined) {
        if (!canPick(cmd)) {
          throw needArgument(
            "a provider name (anthropic, openai, google, a custom API provider, or a server name with --base-url)",
          );
        }
        const chosen = await chooseProvider(client);
        name = chosen.name;
        baseUrl = chosen.baseUrl ?? baseUrl;
        custom = chosen.custom;
      }
      const builtIn = BUILT_IN_MODEL_PROVIDERS.includes(name);
      if (!builtIn && custom === undefined && baseUrl === undefined) {
        // With no URL, the instance says whether the name is a custom API provider.
        custom = (await fetchSupported(client)).find((p) => p.name === name);
      }
      if (builtIn || custom) {
        if (baseUrl !== undefined) {
          const what = builtIn ? "a built-in provider" : "a custom API provider";
          throw new ConfigError(`${name} is ${what} and takes no --base-url`);
        }
        if (!opts.apiKey) throw new ConfigError(`${name} needs an API key`);
        if (opts.discover) {
          throw new ConfigError("--discover applies to OpenAI-compatible servers only");
        }
      } else if (!baseUrl) {
        if (!canPick(cmd)) {
          throw new ConfigError(
            `A provider named ${name} is an OpenAI-compatible server: give --base-url <url> (include /v1)`,
          );
        }
        baseUrl = await promptBaseUrl();
      }
      if (opts.apiKeyStdin && !opts.apiKey) throw new ConfigError("Pass --api-key-stdin or --no-api-key, not both.");
      const apiKey = await addKey(name, builtIn || custom !== undefined, opts, custom?.key_variable);

      const body: JsonObject = { name };
      if (baseUrl !== undefined) body.base_url = baseUrl;
      if (apiKey !== undefined) body.api_key = apiKey;
      const result = await client.request<ProviderResult>("POST", "/model-providers", jsonBody(body));
      const served = result.served_models ?? [];

      if (getOutputFormat(cmd) !== "table") {
        if (!opts.discover) {
          printJson(result);
          return;
        }
        const { added, failed } = await addToCatalog(client, result.name, served);
        printJson({ ...result, catalog_added: added, catalog_failed: failed });
        if (failed.length > 0) process.exitCode = 1;
        return;
      }

      writeAdded(result, instanceLabel(cmd));
      if (served.length === 0) return;

      let chosen: string[];
      if (opts.discover) {
        chosen = served;
      } else if (process.stdin.isTTY) {
        chosen = await checkbox(
          { message: "Add to the catalog", choices: served.map((id) => ({ name: id, value: id })) },
          { output: process.stderr },
        );
      } else {
        process.stdout.write(`Add models with: ixora models add ${result.name}:<id>\n`);
        writeServed(served);
        return;
      }
      if (chosen.length === 0) return;
      const { added, failed } = await addToCatalog(client, result.name, chosen);
      writeDone(`Added ${added.length} of ${chosen.length} models to the catalog`);
      for (const { model, error } of failed) writeFailed(`${model}: ${error}`);
      if (failed.length > 0) process.exitCode = 1;
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      if (reportRefusal(err)) return;
      handleError(err, urlContext(cmd));
    }
  });

interface UpdateOptions {
  baseUrl?: string;
  newApiKey?: boolean;
  apiKeyStdin?: boolean;
}

providersCommand
  .command("update")
  .argument("[name]", "Provider name; omit it to choose in a terminal")
  .description("Change a stored provider's key or URL; agents use it on their next model call")
  .option("--base-url <url>", "New URL of an OpenAI-compatible server (a provider with a key needs it again)")
  .option("--new-api-key", "Prompt for a new API key")
  .option("--api-key-stdin", "Read the new API key from stdin")
  .action(async (nameArg: string | undefined, _options, cmd: Command) => {
    const opts = cmd.opts<UpdateOptions>();
    let name = nameArg;
    try {
      let baseUrl = opts.baseUrl;
      let newKey = Boolean(opts.newApiKey);
      const nothing = baseUrl === undefined && !newKey && !opts.apiKeyStdin;
      if (name !== undefined && nothing) {
        throw new ConfigError("Nothing to change: give --base-url, --new-api-key or --api-key-stdin");
      }
      if (opts.newApiKey && opts.apiKeyStdin) {
        throw new ConfigError("Pass --new-api-key or --api-key-stdin, not both.");
      }
      const client = getClient(cmd);
      let current: ModelProvider | undefined;
      if (name === undefined) {
        current = await chooseStored(cmd, client);
        name = current.name;
        if (nothing) {
          if ((await chooseChange(current)) === "key") newKey = true;
          else baseUrl = await promptBaseUrl();
        }
      }
      let apiKey: string | undefined;
      if (opts.apiKeyStdin) {
        apiKey = await readStdinSecret("--api-key-stdin");
      } else if (newKey) {
        if (!process.stdin.isTTY) {
          throw new ConfigError("stdin is not a terminal: pass the key with --api-key-stdin");
        }
        apiKey = await promptSecret(`New API key for ${name}`);
      } else {
        // The key is bound to the URL: a new URL needs it again.
        current ??= (await client.request<ModelProvider[]>("GET", "/model-providers")).find(
          (p) => p.name === name,
        );
        if (current?.source === "api" && current.has_key) {
          if (!process.stdin.isTTY) {
            throw new ConfigError("A new URL needs the key again: add --api-key-stdin");
          }
          apiKey = await promptSecret(`API key for ${name} (a new URL needs it again)`);
        }
      }

      const body: JsonObject = {};
      if (baseUrl !== undefined) body.base_url = baseUrl;
      if (apiKey !== undefined) body.api_key = apiKey;
      const result = await client.request<ProviderResult>("PATCH", providerPath(name), jsonBody(body));
      if (getOutputFormat(cmd) !== "table") {
        printJson(result);
        return;
      }
      writeDone(
        `Updated provider ${result.name} on ${instanceLabel(cmd)} (credential version ${result.credential_version}). Agents use it on their next model call.`,
      );
      const served = result.served_models ?? [];
      if (served.length > 0) process.stdout.write(`${servedCount(served)}\n`);
      if (result.warning) writeWarning(result.warning);
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      if (reportRefusal(err)) return;
      handleError(err, name === undefined ? urlContext(cmd) : notFoundContext(cmd, name));
    }
  });

providersCommand
  .command("check")
  .argument("[name]", "Provider name; omit it to choose in a terminal")
  .description("Test a stored provider's key and URL again")
  .action(async (nameArg: string | undefined, _options, cmd: Command) => {
    let name = nameArg;
    try {
      const client = getClient(cmd);
      name ??= (await chooseStored(cmd, client)).name;
      const result = await client.request<ProviderResult>("POST", providerPath(name, "/check"));
      if (getOutputFormat(cmd) !== "table") {
        printJson(result);
        return;
      }
      const where = `Provider ${result.name} on ${instanceLabel(cmd)}`;
      if (result.kind !== "openai-compatible") {
        // A warning says the key was not checked.
        writeDone(result.warning ? where : `${where}: key accepted`);
      } else if (result.served_models === null) {
        writeDone(where);
      } else {
        writeDone(`${where}: ${servedCount(result.served_models)}`);
        writeServed(result.served_models);
      }
      if (result.warning) writeWarning(result.warning);
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      if (reportRefusal(err)) return;
      handleError(err, name === undefined ? urlContext(cmd) : notFoundContext(cmd, name));
    }
  });

providersCommand
  .command("remove")
  .argument(
    "[name]",
    "Provider name; omit it to choose in a terminal",
  )
  .description("Remove a stored provider and its key (refused while catalog models or defaults name it)")
  .action(async (nameArg: string | undefined, _options, cmd: Command) => {
    const client = getClient(cmd);
    let name = nameArg;
    try {
      if (name === undefined) {
        name = (await chooseStored(cmd, client)).name;
        if (!(await confirmAction(`Remove provider ${name} and its key on ${instanceLabel(cmd)}?`))) {
          process.stderr.write("Nothing changed.\n");
          return;
        }
      }
      await client.request("DELETE", providerPath(name));
      if (getOutputFormat(cmd) !== "table") {
        printJson({ removed: name });
        return;
      }
      writeDone(`Removed provider ${name} on ${instanceLabel(cmd)}`);
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      if (name === undefined) handleError(err, urlContext(cmd));
      if (!(err instanceof APIError) || err.errorId !== "provider_in_use") {
        handleError(err, notFoundContext(cmd, name));
      }
      writeFailed(err.message);
      // The SDK drops the refusal's `models` field: the catalog entries added
      // through the API (source "api") are the ones `models remove` can clear.
      const models = await client
        .request<CatalogModel[]>("GET", "/models")
        .catch(() => [] as CatalogModel[]);
      for (const m of models) {
        if (m.provider === name && m.source === "api") {
          process.stderr.write(`  ixora models remove ${m.model}\n`);
        }
      }
      process.exitCode = 1;
    }
  });
