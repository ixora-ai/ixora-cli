import { existsSync } from "node:fs";
import { checkbox, confirm, input, password, select } from "@inquirer/prompts";
import { envGet, removeEnvKey, updateEnvKey } from "../lib/env.js";
import { ENV_FILE } from "../lib/constants.js";
import { bold, die, dim, info, success, warn } from "../lib/ui.js";
import {
  deleteEndpoint,
  detectLegacyEndpoint,
  endpointKeyVar,
  endpointReferences,
  getEndpoints,
  migrateLegacyEndpoint,
  probeEndpoint,
  saveEndpoint,
  shadowsAgnoProvider,
  validateEndpointName,
  type EndpointConfig,
} from "../lib/endpoints.js";
import {
  addCatalogModel,
  getCatalogModels,
  removeCatalogModel,
} from "../lib/models.js";
import { promptOrHintRestart } from "./models.js";

function requireInstalled(): void {
  if (!existsSync(ENV_FILE)) {
    die("ixora is not installed. Run: ixora stack install");
  }
}

/**
 * Interactive endpoint creation shared by `endpoint add` and the inline
 * "+ add a new endpoint" path in `models add`. Returns the endpoint name, or
 * null when the user backed out.
 */
export async function runEndpointAddWizard(
  nameArg?: string,
  options: { url?: string; apiKey?: string; discover?: boolean } = {},
): Promise<string | null> {
  const interactive = process.stdin.isTTY;

  let name = nameArg?.trim() ?? "";
  if (!name) {
    if (!interactive) {
      die(
        "Endpoint name required in non-interactive mode. Usage: ixora stack models endpoint add <name> --base-url <url>",
      );
    }
    name = (
      await input({
        message: 'Endpoint name (becomes the model prefix, e.g. "local"):',
        validate: (v) => validateEndpointName(v.trim()) ?? true,
      })
    ).trim();
  }
  const nameError = validateEndpointName(name);
  if (nameError) die(nameError);
  if (shadowsAgnoProvider(name)) {
    info(
      `"${name}" is also an agno provider name — your endpoint takes precedence for ${name}:* models.`,
    );
  }

  const existing = getEndpoints()[name];
  let baseUrl = options.url?.trim() ?? "";
  if (!baseUrl) {
    if (!interactive) {
      die(
        "Base URL required in non-interactive mode. Usage: ixora stack models endpoint add <name> --base-url <url>",
      );
    }
    console.log();
    info("OpenAI-Compatible Endpoint");
    console.log(
      `  ${dim("Any OpenAI-protocol server: vLLM, LiteLLM, LocalAI, self-hosted fine-tunes, etc.")}`,
    );
    console.log(
      `  ${dim("Base URL should include the API version (e.g., /v1).")}`,
    );
    console.log();
    baseUrl = (
      await input({
        message: "Base URL",
        default: existing?.base_url || "http://host.docker.internal:8000/v1",
        validate: (v) => (v.trim() ? true : "Base URL is required"),
      })
    ).trim();
  }

  let apiKey = options.apiKey ?? "";
  if (!apiKey && interactive && options.apiKey === undefined) {
    apiKey = await password({
      message: "API key (leave blank if the endpoint has no auth)",
    });
  }

  // Secrets live in a flat env key referenced from the JSON — never inside it.
  const keyVar = endpointKeyVar(name);
  const config: EndpointConfig = { base_url: baseUrl };
  if (apiKey) {
    updateEnvKey(keyVar, apiKey);
    config.api_key_var = keyVar;
  } else if (existing?.api_key_var && envGet(existing.api_key_var)) {
    config.api_key_var = existing.api_key_var;
  }

  const probe = await probeEndpoint(
    baseUrl,
    apiKey || (config.api_key_var ? envGet(config.api_key_var) : undefined),
  );
  if (probe.ok && probe.models.length > 0) {
    success(`Endpoint is reachable (${probe.models.length} models served)`);
  } else if (probe.ok) {
    success("Endpoint is reachable");
  } else {
    warn(
      `Could not reach ${baseUrl}${probe.status ? ` (HTTP ${probe.status})` : ""}`,
    );
    console.log("  Continuing; verify the URL if agents fail at runtime.");
  }

  saveEndpoint(name, config);
  success(`Saved endpoint "${name}"`);

  // Catalog the served models: everything with --discover, a multi-select in
  // a TTY, nothing otherwise.
  let added = 0;
  if (probe.models.length > 0) {
    let chosen: string[] = [];
    if (options.discover) {
      chosen = probe.models;
    } else if (interactive) {
      chosen = await checkbox({
        message: "Add served models to the catalog:",
        choices: probe.models.map((id) => ({ name: id, value: id })),
      });
    }
    for (const id of chosen) {
      if (addCatalogModel(`${name}:${id}`)) added += 1;
    }
    if (added > 0) {
      success(`Added ${added} model${added === 1 ? "" : "s"} to the catalog`);
      console.log(
        `  ${dim(`Set one active:  ixora stack models set ${name}:${chosen[0]}`)}`,
      );
    }
  } else if (options.discover) {
    warn("No served models discovered; add them with: ixora stack models add");
  }

  return name;
}

export async function cmdModelsEndpointAdd(
  name?: string,
  options: { url?: string; apiKey?: string; discover?: boolean } = {},
): Promise<void> {
  requireInstalled();
  const created = await runEndpointAddWizard(name, options);
  if (created) await promptOrHintRestart();
}

export function cmdModelsEndpointList(options: { json?: boolean } = {}): void {
  requireInstalled();
  const endpoints = getEndpoints();
  const entries = Object.entries(endpoints).map(([name, cfg]) => ({
    name,
    base_url: cfg.base_url,
    api_key_var: cfg.api_key_var ?? null,
    api_key_set: Boolean(cfg.api_key_var && envGet(cfg.api_key_var)),
    models: endpointReferences(name).catalog,
  }));

  if (options.json || !process.stdout.isTTY) {
    console.log(JSON.stringify(entries, null, 2));
    return;
  }

  console.log();
  console.log(`  ${bold("OpenAI-Compatible Endpoints")}`);
  console.log();
  if (entries.length === 0) {
    console.log(`  ${dim("None configured.")}`);
    console.log(
      `  ${dim("Add one:  ixora stack models endpoint add <name> --base-url <url>")}`,
    );
    console.log();
    return;
  }
  const width = Math.max(...entries.map((e) => e.name.length), 4) + 2;
  for (const entry of entries) {
    const auth = entry.api_key_var
      ? entry.api_key_set
        ? dim(`key: ${entry.api_key_var}`)
        : `key: ${entry.api_key_var} ${dim("(unset!)")}`
      : dim("no auth");
    console.log(
      `  ${entry.name.padEnd(width)} ${entry.base_url.padEnd(42)} ${auth}  ${dim(
        `${entry.models.length} model${entry.models.length === 1 ? "" : "s"}`,
      )}`,
    );
  }
  console.log();
  console.log(`  ${dim("Details:  ixora stack models endpoint show <name>")}`);
  console.log();
}

export function cmdModelsEndpointShow(name: string): void {
  requireInstalled();
  const endpoint = getEndpoints()[name];
  if (!endpoint) {
    die(
      `Unknown endpoint: ${name}\n  Configured endpoints: ${Object.keys(getEndpoints()).join(", ") || "(none)"}`,
    );
  }
  const refs = endpointReferences(name);
  console.log();
  console.log(`  ${bold(`Endpoint "${name}"`)}`);
  console.log();
  console.log(`  ${"Base URL".padEnd(14)} ${endpoint.base_url}`);
  if (endpoint.api_key_var) {
    const set = Boolean(envGet(endpoint.api_key_var));
    console.log(
      `  ${"API key".padEnd(14)} ${endpoint.api_key_var} ${set ? dim("(set)") : "(unset!)"}`,
    );
  } else {
    console.log(`  ${"API key".padEnd(14)} ${dim("none (no auth)")}`);
  }
  if (refs.catalog.length > 0) {
    console.log(`  ${"Models".padEnd(14)} ${refs.catalog.join(", ")}`);
  }
  if (refs.actives.length > 0) {
    console.log(`  ${"Active via".padEnd(14)} ${refs.actives.join(", ")}`);
  }
  console.log();
}

export async function cmdModelsEndpointRemove(
  name: string,
  options: { prune?: boolean; keepModels?: boolean } = {},
): Promise<void> {
  requireInstalled();
  if (!(name in getEndpoints())) {
    die(`Unknown endpoint: ${name}`);
  }

  const refs = endpointReferences(name);
  const referenced = refs.catalog.length > 0 || refs.actives.length > 0;
  let prune = Boolean(options.prune);

  if (referenced && !options.prune && !options.keepModels) {
    // Blocked by default while referenced — removal must be an explicit choice.
    if (refs.actives.length > 0) {
      die(
        `Endpoint "${name}" is the active model target (${refs.actives.join(", ")}).\n` +
          `  Switch first: ixora stack models set <provider:model-id>`,
      );
    }
    if (!process.stdin.isTTY) {
      die(
        `Endpoint "${name}" is referenced by ${refs.catalog.length} catalog entr${refs.catalog.length === 1 ? "y" : "ies"} (${refs.catalog.join(", ")}).\n` +
          `  Pass --prune to remove them too, or --keep-models to leave them (they will stop resolving).`,
      );
    }
    prune = await confirm({
      message: `Remove ${refs.catalog.length} catalog entr${refs.catalog.length === 1 ? "y" : "ies"} referencing "${name}" too?`,
      default: true,
    });
  } else if (refs.actives.length > 0) {
    die(
      `Endpoint "${name}" is the active model target (${refs.actives.join(", ")}).\n` +
        `  Switch first: ixora stack models set <provider:model-id>`,
    );
  }

  if (prune) {
    for (const model of refs.catalog) removeCatalogModel(model);
  }
  // Clean up the conventional dedicated key; a hand-pointed api_key_var
  // (e.g. a shared key) is left alone.
  const config = getEndpoints()[name];
  if (config.api_key_var && config.api_key_var === endpointKeyVar(name)) {
    removeEnvKey(config.api_key_var);
  }
  deleteEndpoint(name);
  success(`Removed endpoint "${name}"`);
  if (!prune && refs.catalog.length > 0) {
    warn(
      `${refs.catalog.length} catalog entr${refs.catalog.length === 1 ? "y" : "ies"} still reference "${name}" and will stop resolving.`,
    );
  }
  await promptOrHintRestart();
}

export async function cmdModelsDiscover(
  name?: string,
  options: { json?: boolean } = {},
): Promise<void> {
  requireInstalled();
  const endpoints = getEndpoints();
  const names = Object.keys(endpoints);
  if (names.length === 0) {
    die(
      "No endpoints configured. Add one: ixora stack models endpoint add <name> --base-url <url>",
    );
  }
  let target = name?.trim() ?? "";
  if (!target) {
    if (names.length === 1) {
      target = names[0];
    } else {
      die(
        `Endpoint required with ${names.length} configured. Usage: ixora stack models discover <${names.join("|")}>`,
      );
    }
  }
  const endpoint = endpoints[target];
  if (!endpoint) {
    die(`Unknown endpoint: ${target}\n  Configured: ${names.join(", ")}`);
  }

  const probe = await probeEndpoint(
    endpoint.base_url,
    endpoint.api_key_var ? envGet(endpoint.api_key_var) : undefined,
  );
  if (!probe.ok) {
    die(
      `Could not reach ${endpoint.base_url}${probe.status ? ` (HTTP ${probe.status})` : ""}`,
    );
  }

  const catalog = new Set(getCatalogModels());
  const entries = probe.models.map((id) => ({
    id,
    model: `${target}:${id}`,
    in_catalog: catalog.has(`${target}:${id}`),
  }));

  if (options.json || !process.stdout.isTTY) {
    console.log(JSON.stringify(entries, null, 2));
    return;
  }

  console.log();
  console.log(`  ${bold(`Models served by "${target}"`)} ${dim(endpoint.base_url)}`);
  console.log();
  if (entries.length === 0) {
    console.log(`  ${dim("The endpoint reports no served models.")}`);
  }
  for (const entry of entries) {
    const marker = entry.in_catalog ? dim("(in catalog)") : "";
    console.log(`  ${entry.model.padEnd(48)} ${marker}`);
  }
  console.log();
  console.log(`  ${dim(`Add one:  ixora stack models add ${target}:<model-id>`)}`);
  console.log();
}

/** First platform image release that understands IXORA_ENDPOINTS. Migration
 * under an older image would rewrite the default to a prefix the API can't
 * resolve. Bump alongside the ixora release that ships the resolver. */
export const MIN_ENDPOINTS_IMAGE_VERSION = "0.0.37";

function imageSupportsEndpoints(): boolean {
  const version = envGet("IXORA_VERSION").replace(/^v/, "");
  if (!version) return false;
  const parse = (v: string): number[] => v.split(".").map((n) => Number(n) || 0);
  const [a, b, c] = parse(version);
  const [x, y, z] = parse(MIN_ENDPOINTS_IMAGE_VERSION);
  if (a !== x) return a > x;
  if (b !== y) return b > y;
  return c >= z;
}

export async function cmdModelsMigrate(
  options: { name?: string; yes?: boolean } = {},
): Promise<void> {
  requireInstalled();
  const legacy = detectLegacyEndpoint();
  if (!legacy) {
    info("No legacy OpenAI-compatible config (IXORA_OPENAI_BASE_URL) found.");
    return;
  }

  if (!imageSupportsEndpoints()) {
    die(
      `The installed image (${envGet("IXORA_VERSION") || "unknown"}) predates named endpoints (needs >= v${MIN_ENDPOINTS_IMAGE_VERSION}).\n` +
        `  Upgrade first: ixora stack upgrade\n` +
        `  The legacy config keeps working until you migrate.`,
    );
  }

  const name = options.name?.trim() || "compat";
  const nameError = validateEndpointName(name);
  if (nameError) die(nameError);
  const existing = getEndpoints()[name];
  if (existing && existing.base_url !== legacy.baseUrl) {
    die(
      `Endpoint "${name}" already exists with a different URL (${existing.base_url}).\n` +
        `  Pick another name: ixora stack models migrate --name <name>`,
    );
  }

  console.log();
  info(`Migrate legacy endpoint config to named endpoint "${name}"`);
  console.log(`  ${dim(`Base URL: ${legacy.baseUrl}`)}`);
  console.log(
    `  ${dim("Every openai:* model reference becomes")} ${name}:* ${dim("(behavior-preserving)")}`,
  );
  console.log();

  if (!options.yes) {
    if (!process.stdin.isTTY) {
      die(
        "Migration changes ~/.ixora/.env. Re-run with --yes to apply in non-interactive mode.",
      );
    }
    const go = await confirm({ message: "Apply the migration?", default: true });
    if (!go) {
      info("Migration skipped. The legacy config keeps working for now.");
      return;
    }
  }

  const summary = migrateLegacyEndpoint(name);
  if (!summary) {
    info("Nothing to migrate.");
    return;
  }

  success(`Created endpoint "${summary.endpoint}" (${summary.baseUrl})`);
  if (summary.keyMoved) {
    console.log(
      `  ${dim(`OPENAI_API_KEY moved to ${endpointKeyVar(summary.endpoint)}`)}`,
    );
  }
  for (const rewrite of summary.rewrites) {
    console.log(`  ${rewrite.key}: ${dim(rewrite.from)} -> ${rewrite.to}`);
  }
  console.log();
  warn(
    "DB-backed agents (created via the components API) still referencing openai:* models are stored in Postgres and were not rewritten.",
  );
  console.log(
    `  ${dim(`Fix each with:  ixora agents set-model <agent-id> ${summary.endpoint}:<model-id>`)}`,
  );
  console.log(
    `  ${dim("agent_models.yaml overrides (baked into the image) keep working via the legacy shim.")}`,
  );
  await promptOrHintRestart();
}
