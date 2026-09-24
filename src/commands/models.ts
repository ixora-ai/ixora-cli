import { existsSync } from "node:fs";
import { input, password, confirm, select } from "@inquirer/prompts";
import { envGet, updateEnvKey } from "../lib/env.js";
import { ENV_FILE, PROVIDERS, type ProviderName } from "../lib/constants.js";
import {
  die,
  success,
  info,
  warn,
  maskValue,
  bold,
  dim,
  cyan,
  section,
  yellow,
} from "../lib/ui.js";
import {
  addCatalogModel,
  apiKeyVarForPrefix,
  detectCurrentProvider,
  getActiveAgentModel,
  getActiveLeaderModel,
  getActiveTeamModel,
  getCatalogModels,
  getConfiguredModels,
  parseModelId,
  promptModelProvider,
  applyModelConfig,
} from "../lib/models.js";
import { applyModelLive, type ModelScope } from "../lib/models-live-apply.js";
import {
  getEndpoints,
  probeEndpoint,
  validateModelPrefix,
} from "../lib/endpoints.js";

/** `stack models set` scope → env var, human label, and active-value reader.
 * One base model flows to everything; --team-member / --team-leader are
 * opt-in overrides that otherwise inherit the base. */
const SCOPE_ENV: Record<ModelScope, string> = {
  agent: "IXORA_AGENT_MODEL",
  team: "IXORA_TEAM_MODEL",
  leader: "IXORA_LEADER_MODEL",
};
const SCOPE_LABEL: Record<ModelScope, string> = {
  agent: "base",
  team: "team-member",
  leader: "team-leader",
};
const SCOPE_ACTIVE: Record<ModelScope, () => string> = {
  agent: getActiveAgentModel,
  team: getActiveTeamModel,
  leader: getActiveLeaderModel,
};

interface SetModelOptions {
  teamMember?: boolean;
  teamLeader?: boolean;
  force?: boolean;
}

function scopeOf(options: SetModelOptions): ModelScope {
  if (options.teamLeader) return "leader";
  if (options.teamMember) return "team";
  return "agent";
}

/** `--team-member` / `--team-leader` / "" for the given scope (usage hints). */
function scopeFlag(scope: ModelScope): string {
  if (scope === "team") return " --team-member";
  if (scope === "leader") return " --team-leader";
  return "";
}

export function cmdModelsShow(): void {
  if (!existsSync(ENV_FILE)) {
    die("ixora is not installed. Run: ixora stack install");
  }

  const provider = detectCurrentProvider();
  const agentModel = getActiveAgentModel();
  const teamModel = getActiveTeamModel();
  const leaderModel = getActiveLeaderModel();
  const teamOverridden = !!envGet("IXORA_TEAM_MODEL");
  const leaderOverridden = !!envGet("IXORA_LEADER_MODEL");
  const providerKind = envGet("IXORA_MODEL_PROVIDER");
  const ollamaHost = envGet("OLLAMA_HOST");
  const openaiBaseUrl = envGet("IXORA_OPENAI_BASE_URL");

  // Resolve which API key to show based on detected provider
  const providerDef = PROVIDERS[provider];
  const apiKeyVar = providerDef?.apiKeyVar || "";
  const apiKeyValue = apiKeyVar ? envGet(apiKeyVar) : "";

  console.log();
  console.log(`  ${bold("Model Configuration")}`);
  console.log();
  section("Provider");
  console.log(`  ${"Provider".padEnd(20)} ${provider}`);
  console.log(`  ${"Base model".padEnd(20)} ${agentModel}  ${dim("(all agents, members & leaders)")}`);
  console.log(
    `  ${"Team members".padEnd(20)} ${teamOverridden ? teamModel : dim("↳ inherits base")}`,
  );
  console.log(
    `  ${"Team leaders".padEnd(20)} ${leaderOverridden ? leaderModel : dim("↳ inherits base")}`,
  );
  if (apiKeyVar && apiKeyValue) {
    console.log(`  ${apiKeyVar.padEnd(20)} ${maskValue(apiKeyValue)}`);
  }
  if (providerKind) {
    console.log(`  ${"Provider kind".padEnd(20)} ${providerKind}`);
  }
  if (openaiBaseUrl) {
    console.log(`  ${"Base URL".padEnd(20)} ${openaiBaseUrl}`);
  }
  if (ollamaHost) {
    console.log(`  ${"Ollama host".padEnd(20)} ${ollamaHost}`);
  }
  console.log();

  const endpoints = getEndpoints();
  if (Object.keys(endpoints).length > 0) {
    section("Endpoints");
    for (const [name, config] of Object.entries(endpoints)) {
      const auth = config.api_key_var
        ? envGet(config.api_key_var)
          ? dim(`key: ${config.api_key_var}`)
          : `key: ${config.api_key_var} ${dim("(unset!)")}`
        : dim("no auth");
      console.log(`  ${name.padEnd(20)} ${config.base_url}  ${auth}`);
    }
    console.log();
  }

  section("Available Providers");
  for (const [key, def] of Object.entries(PROVIDERS)) {
    const marker = key === provider ? cyan("*") : " ";
    console.log(`  ${marker} ${def.label.padEnd(20)} ${dim(def.description)}`);
  }
  console.log();

  console.log(`  ${dim("List configured models:  ixora stack models list")}`);
  console.log(
    `  ${dim("Set base model:          ixora stack models set <provider:model-id>")}`,
  );
  console.log(
    `  ${dim("Override team members:   ixora stack models set <provider:model-id> --team-member")}`,
  );
  console.log(
    `  ${dim("Override team leaders:   ixora stack models set <provider:model-id> --team-leader")}`,
  );
  console.log(
    `  ${dim("Switch provider:         ixora stack models set <provider>")}`,
  );
  console.log();
}

export async function cmdModelsList(
  options: { json?: boolean } = {},
): Promise<void> {
  if (!existsSync(ENV_FILE)) {
    die("ixora is not installed. Run: ixora stack install");
  }

  const models = getConfiguredModels();
  const endpoints = getEndpoints();

  if (options.json || !process.stdout.isTTY) {
    // Additive: endpoint entries carry their routing URL for scripts.
    const entries = models.map((entry) =>
      endpoints[entry.provider]
        ? { ...entry, endpoint_url: endpoints[entry.provider].base_url }
        : entry,
    );
    console.log(JSON.stringify(entries, null, 2));
    return;
  }

  // Probe each referenced endpoint once (short timeout) so the table can
  // flag entries the endpoint no longer serves — the week-later diagnostic
  // for a 404. Probe failures degrade to an "unreachable" note.
  const referenced = [
    ...new Set(
      models
        .map((entry) => entry.provider)
        .filter((prefix) => prefix in endpoints),
    ),
  ];
  const served = new Map<string, string[] | null>();
  await Promise.all(
    referenced.map(async (name) => {
      const config = endpoints[name];
      const probe = await probeEndpoint(
        config.base_url,
        config.api_key_var ? envGet(config.api_key_var) : undefined,
        2000,
      );
      served.set(name, probe.ok ? probe.models : null);
    }),
  );

  console.log();
  console.log(`  ${bold("Configured Models")}`);
  console.log();
  const width = Math.max(...models.map((m) => m.model.length), 5) + 2;
  const roleLabels: Record<"agent" | "team" | "leader", string> = {
    agent: "base",
    team: "team-member",
    leader: "team-leader",
  };
  for (const entry of models) {
    const marker = entry.roles.includes("agent") ? cyan("*") : " ";
    const roles = entry.roles.length
      ? dim(`(${entry.roles.map((r) => `${roleLabels[r]} default`).join(", ")})`)
      : "";
    const endpoint = endpoints[entry.provider];
    let routing: string;
    let flag = "";
    if (endpoint) {
      routing = dim(`→ ${entry.provider} (${endpoint.base_url})`);
      const models_ = served.get(entry.provider);
      const id = parseModelId(entry.model)?.id ?? "";
      if (models_ === null) {
        flag = yellow("⚠ endpoint unreachable");
      } else if (models_ && models_.length > 0 && !models_.includes(id)) {
        flag = yellow("⚠ likely not served");
      }
    } else if (PROVIDERS[entry.provider]) {
      routing = dim(`→ ${PROVIDERS[entry.provider].label}`);
    } else {
      routing = dim(`→ ${entry.provider} ?`);
    }
    console.log(
      `  ${marker} ${entry.model.padEnd(width)} ${routing} ${roles} ${flag}`,
    );
  }
  console.log();
  console.log(`  ${dim("Add a model:       ixora stack models add")}`);
  console.log(`  ${dim("Set active model:  ixora stack models set")}`);
  console.log(`  ${dim("Endpoints:         ixora stack models endpoint list")}`);
  console.log(`  ${dim("Provider details:  ixora stack models show")}`);
  console.log();
}

/** Prompt for the API key of `modelId`'s provider when it's missing. */
async function ensureApiKey(modelId: string): Promise<void> {
  const prefix = parseModelId(modelId)?.provider ?? "";
  const apiKeyVar = apiKeyVarForPrefix(prefix);
  if (!apiKeyVar || envGet(apiKeyVar)) return;

  if (!process.stdin.isTTY) {
    warn(
      `${apiKeyVar} is not set. Add it with: ixora stack config set ${apiKeyVar} <value>`,
    );
    return;
  }

  const value = await password({
    message: `${apiKeyVar} (leave blank to set later)`,
  });
  if (value) {
    updateEnvKey(apiKeyVar, value);
  } else {
    warn(
      `${apiKeyVar} is not set. Add it with: ixora stack config set ${apiKeyVar} <value>`,
    );
  }
}

/** Die unless the prefix can actually run: bundled provider or configured
 * endpoint. `force` bypasses (e.g. the image bundles a provider the CLI's
 * constant doesn't know yet). */
function requireRunnablePrefix(modelId: string, force?: boolean): void {
  if (force) return;
  const prefix = parseModelId(modelId)?.provider ?? "";
  const error = validateModelPrefix(prefix);
  if (error) die(error);
}

/** Interactive flow for adding a model on a configured (or new) endpoint.
 * Returns the chosen `<endpoint>:<id>`, or null when the endpoint wizard
 * already handled cataloging (nothing left for the caller to add). */
async function pickEndpointModel(): Promise<string | null> {
  const endpoints = getEndpoints();
  const names = Object.keys(endpoints);
  const NEW = " new";

  const { runEndpointAddWizard } = await import("./models-endpoints.js");

  let endpointName: string | null;
  if (names.length === 0) {
    info("No endpoints configured yet — let's add one.");
    console.log();
    await runEndpointAddWizard();
    // The wizard offers served-model cataloging inline.
    return null;
  }
  endpointName = await select<string>({
    message: "Endpoint",
    choices: [
      ...names.map((name) => ({
        name: `${name}  ${dim(endpoints[name].base_url)}`,
        value: name,
      })),
      { name: "+ Add a new endpoint…", value: NEW },
    ],
  });
  if (endpointName === NEW) {
    endpointName = await runEndpointAddWizard();
    return null;
  }

  const config = endpoints[endpointName];
  const probe = await probeEndpoint(
    config.base_url,
    config.api_key_var ? envGet(config.api_key_var) : undefined,
  );
  const MANUAL = " manual";
  let id = "";
  if (probe.ok && probe.models.length > 0) {
    const chosen = await select<string>({
      message: "Model",
      choices: [
        ...probe.models.map((served) => ({
          name: `${served} ${dim("(served)")}`,
          value: served,
        })),
        { name: "Enter id manually…", value: MANUAL },
      ],
    });
    if (chosen !== MANUAL) id = chosen;
  } else if (!probe.ok) {
    warn(`Could not reach ${config.base_url}; enter the model id manually.`);
  }
  if (!id) {
    id = (
      await input({
        message: "Model ID",
        validate: (v) => (v.trim() ? true : "Model ID is required"),
      })
    ).trim();
  }
  return `${endpointName}:${id}`;
}

export async function cmdModelsAdd(
  modelArg?: string,
  options: { force?: boolean } = {},
): Promise<void> {
  if (!existsSync(ENV_FILE)) {
    die("ixora is not installed. Run: ixora stack install");
  }

  let modelId = modelArg?.trim() ?? "";

  if (modelId) {
    if (!parseModelId(modelId)) {
      die(
        `Invalid model '${modelId}'. Expected provider:model-id (e.g. anthropic:claude-sonnet-4-6).`,
      );
    }
    requireRunnablePrefix(modelId, options.force);
  } else {
    if (!process.stdin.isTTY) {
      die(
        "Model required in non-interactive mode. Usage: ixora stack models add <provider:model-id>",
      );
    }

    const endpoints = getEndpoints();
    const endpointHint = Object.keys(endpoints).length
      ? Object.keys(endpoints).join(", ") + ", + add new"
      : "vLLM, LiteLLM, LocalAI, ...";
    const provider = await select<string>({
      message: "Select a model provider",
      choices: [
        { name: `Anthropic  ${dim("claude-*")}`, value: "anthropic" },
        { name: `OpenAI     ${dim("gpt-*")}`, value: "openai" },
        { name: `Google     ${dim("gemini-*")}`, value: "google" },
        { name: `Ollama     ${dim("local models, no API key")}`, value: "ollama" },
        {
          name: `OpenAI-compatible endpoint  ${dim(endpointHint)}`,
          value: "endpoint",
        },
        {
          name: `Custom     ${dim("any Agno provider:model (groq, mistral, ...)")}`,
          value: "custom",
        },
      ],
    });

    if (provider === "endpoint") {
      const picked = await pickEndpointModel();
      if (picked === null) {
        // Endpoint wizard handled cataloging inline.
        await promptOrHintRestart();
        return;
      }
      modelId = picked;
    } else if (provider === "custom") {
      modelId = await input({
        message: "Model (provider:model-id)",
        validate: (v) =>
          parseModelId(v.trim())
            ? true
            : "Expected provider:model-id (e.g. groq:llama-3.3-70b-versatile)",
      });
      modelId = modelId.trim();
      requireRunnablePrefix(modelId, options.force);
    } else {
      const suggestion = parseModelId(PROVIDERS[provider]?.agentModel ?? "")?.id;
      const name = await input({
        message: `Model ID ${suggestion ? dim(`(e.g. ${suggestion})`) : ""}`,
        validate: (v) => (v.trim() ? true : "Model ID is required"),
      });
      modelId = `${provider}:${name.trim()}`;
    }
  }

  await ensureApiKey(modelId);

  if (!addCatalogModel(modelId)) {
    info(`${modelId} is already configured.`);
    return;
  }

  success(`Added ${modelId} to the model registry`);
  console.log(
    `  ${dim("Registered with AgentOS (GET /models) after the next restart.")}`,
  );
  console.log(
    `  ${dim(`Make it the active model:  ixora stack models set ${modelId}`)}`,
  );
  await promptOrHintRestart();
}

export async function cmdModelsSet(
  modelOrProviderArg?: string,
  options: SetModelOptions = {},
): Promise<void> {
  if (!existsSync(ENV_FILE)) {
    die("ixora is not installed. Run: ixora stack install");
  }

  if (options.teamMember && options.teamLeader) {
    die(
      "Use only one of --team-member or --team-leader (they configure different roles).",
    );
  }

  const arg = modelOrProviderArg?.trim();

  // Bare names: an endpoint name scopes the picker to that endpoint; the
  // legacy openai-compatible mode redirects to the endpoint flow; any other
  // provider name switches provider defaults wholesale.
  if (arg && !arg.includes(":")) {
    // Endpoint scoping still sets one of the three defaults, so the override
    // flags are valid here (they carry through to the recursive set).
    if (arg in getEndpoints()) {
      await setFromEndpoint(arg, options);
      return;
    }
    // Provider switches (the openai-compatible redirect and the wholesale
    // switch) only set the base model — the override flags don't apply, so
    // reject them consistently rather than silently ignoring them.
    if (options.teamMember || options.teamLeader) {
      die(
        "--team-member/--team-leader only apply when setting a specific model. Usage: ixora stack models set <provider:model-id> --team-member",
      );
    }
    if (arg === "openai-compatible") {
      warn(
        "The openai-compatible provider mode is deprecated — endpoints are named now.",
      );
      const { cmdModelsEndpointAdd } = await import("./models-endpoints.js");
      await cmdModelsEndpointAdd();
      return;
    }
    await setProvider(arg);
    return;
  }

  // Which default are we setting? A bare interactive `set` (no arg, no flag)
  // offers a scope picker so users don't have to know the flags.
  let scope = scopeOf(options);
  let modelId = arg ?? "";
  if (
    !modelId &&
    !options.teamMember &&
    !options.teamLeader &&
    process.stdin.isTTY
  ) {
    scope = await select<ModelScope>({
      message: "Configure model for",
      choices: [
        {
          name: `Base model    ${dim("all agents, team members & leaders")}`,
          value: "agent",
        },
        {
          name: `Team members  ${dim("override — inherits base when unset")}`,
          value: "team",
        },
        {
          name: `Team leaders  ${dim("override — inherits base when unset")}`,
          value: "leader",
        },
      ],
      default: "agent",
    });
  }

  const active = SCOPE_ACTIVE[scope]();

  if (!modelId) {
    if (!process.stdin.isTTY) {
      die(
        "Model required in non-interactive mode. Usage: ixora stack models set <provider:model-id> [--team-member|--team-leader]",
      );
    }
    const models = getConfiguredModels();
    modelId = await select<string>({
      message: `Select the ${SCOPE_LABEL[scope]} model`,
      choices: models.map((entry) => ({
        name:
          entry.model === active
            ? `${entry.model} ${dim("(current)")}`
            : entry.model,
        value: entry.model,
      })),
      default: active,
    });
  }

  if (!parseModelId(modelId)) {
    die(
      `Invalid model '${modelId}'. Expected provider:model-id (e.g. anthropic:claude-sonnet-4-6).`,
    );
  }
  // Hardest on set: a bad *default* fails agent startup, not just one run.
  requireRunnablePrefix(modelId, options.force);

  // No-op only when the value is already effective AND explicitly set the same
  // way. For an override scope, compare against the explicit env var (not the
  // inherited `active`), so pinning a team-member/leader override to a value
  // that currently equals the base still writes it — the point of a pin is to
  // stop following future base changes.
  const alreadySet =
    scope === "agent" ? modelId === active : envGet(SCOPE_ENV[scope]) === modelId;
  if (alreadySet) {
    info(`${modelId} is already the ${SCOPE_LABEL[scope]} model.`);
    return;
  }

  await ensureApiKey(modelId);

  // Keep the registry monotonic: both the outgoing active model and the new
  // one stay listed, so switching back never loses a picker entry.
  addCatalogModel(active);
  addCatalogModel(modelId);
  updateEnvKey(SCOPE_ENV[scope], modelId);

  success(`Set ${SCOPE_LABEL[scope]} model to ${modelId}`);
  await applyLiveOrHintRestart(scope);
}

/** Persist done — try to apply the change to the running local stack's teams
 * so no restart is needed; fall back to the restart prompt/hint otherwise.
 * Standalone agents only pick up a base change on restart. */
async function applyLiveOrHintRestart(scope: ModelScope): Promise<void> {
  const live = await applyModelLive(scope);
  if (live.applied && live.leaders + live.members > 0) {
    const plural = (n: number, w: string): string =>
      `${n} ${w}${n === 1 ? "" : "s"}`;
    const parts: string[] = [];
    if (live.leaders) parts.push(plural(live.leaders, "team leader"));
    if (live.members) parts.push(plural(live.members, "team member"));
    if (scope !== "agent") {
      success(`Applied live to ${parts.join(", ")} — no restart needed.`);
      return;
    }
    success(`Applied live to ${parts.join(", ")}.`);
    info("Agents pick up the new model on restart.");
  }
  await promptOrHintRestart();
}

/** `set <endpoint-name>`: picker scoped to that endpoint's models — catalog
 * entries first, topped up with what the endpoint reports it serves. */
async function setFromEndpoint(
  name: string,
  options: SetModelOptions,
): Promise<void> {
  const scope = scopeOf(options);
  if (!process.stdin.isTTY) {
    die(
      `Model required in non-interactive mode. Usage: ixora stack models set ${name}:<model-id>${scopeFlag(scope)}`,
    );
  }
  const endpoint = getEndpoints()[name];
  const prefix = `${name}:`;
  const choices: string[] = getCatalogModels().filter((m) =>
    m.startsWith(prefix),
  );
  const probe = await probeEndpoint(
    endpoint.base_url,
    endpoint.api_key_var ? envGet(endpoint.api_key_var) : undefined,
  );
  for (const served of probe.models) {
    if (!choices.includes(`${prefix}${served}`)) {
      choices.push(`${prefix}${served}`);
    }
  }
  if (choices.length === 0) {
    die(
      `No models known for endpoint "${name}" (endpoint unreachable and none cataloged).\n` +
        `  Add one directly: ixora stack models set ${name}:<model-id>`,
    );
  }
  const active = SCOPE_ACTIVE[scope]();
  const modelId = await select<string>({
    message: `Select the ${SCOPE_LABEL[scope]} model (${name})`,
    choices: choices.map((model) => ({
      name: model === active ? `${model} ${dim("(current)")}` : model,
      value: model,
    })),
  });
  await cmdModelsSet(modelId, options);
}

/** Legacy `set <provider>` surface: switch provider defaults wholesale. */
async function setProvider(providerArg: string): Promise<void> {
  const validProviders = Object.keys(PROVIDERS);
  if (!validProviders.includes(providerArg)) {
    die(
      `Unknown provider: ${providerArg}\n  Valid providers: ${validProviders.join(", ")}\n  To set a specific model: ixora stack models set <provider:model-id>`,
    );
  }

  const provider = providerArg as ProviderName;

  // Complex providers fall through to interactive
  if (
    provider === "ollama" ||
    provider === "openai-compatible" ||
    provider === "custom"
  ) {
    if (!process.stdin.isTTY) {
      die(
        `${provider} requires interactive setup. In non-interactive mode set a model directly: ixora stack models set <provider:model-id>`,
      );
    }
    info(
      `${provider} requires additional configuration. Starting interactive setup...`,
    );
    console.log();
    const result = await promptModelProvider(provider);
    applyModelConfig(result);
    await promptOrHintRestart();
    return;
  }

  // Simple providers: use defaults, prompt for API key only if missing
  const providerDef = PROVIDERS[provider];
  let apiKeyValue = "";

  if (providerDef.apiKeyVar) {
    const existing = envGet(providerDef.apiKeyVar);
    if (!existing) {
      if (!process.stdin.isTTY) {
        die(
          `${providerDef.apiKeyVar} is not set. Add it first: ixora stack config set ${providerDef.apiKeyVar} <value>`,
        );
      }
      apiKeyValue = await password({
        message: providerDef.apiKeyVar,
        validate: (v) => (v ? true : `${providerDef.apiKeyVar} is required`),
      });
    } else {
      apiKeyValue = existing;
    }
  }

  applyModelConfig({
    provider,
    agentModel: providerDef.agentModel,
    apiKeyVar: providerDef.apiKeyVar,
    apiKeyValue,
  });

  success(`Switched to ${providerDef.label} (${providerDef.agentModel})`);
  await promptOrHintRestart();
}

export async function promptOrHintRestart(): Promise<void> {
  if (!process.stdin.isTTY) {
    console.log(`  Restart to apply: ${bold("ixora stack restart")}`);
    return;
  }

  console.log();
  const shouldRestart = await confirm({
    message: "Restart services to apply new model?",
    default: true,
  });

  if (shouldRestart) {
    const { cmdRestart } = await import("./restart.js");
    await cmdRestart({});
  } else {
    console.log(`  Restart to apply: ${bold("ixora stack restart")}`);
  }
}
