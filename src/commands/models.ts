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
} from "../lib/ui.js";
import {
  addCatalogModel,
  apiKeyVarForPrefix,
  detectCurrentProvider,
  getActiveAgentModel,
  getActiveTeamModel,
  getConfiguredModels,
  parseModelId,
  promptModelProvider,
  applyModelConfig,
} from "../lib/models.js";

export function cmdModelsShow(): void {
  if (!existsSync(ENV_FILE)) {
    die("ixora is not installed. Run: ixora stack install");
  }

  const provider = detectCurrentProvider();
  const agentModel =
    envGet("IXORA_AGENT_MODEL") || "anthropic:claude-sonnet-4-6";
  const teamModel = envGet("IXORA_TEAM_MODEL") || "anthropic:claude-haiku-4-5";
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
  console.log(`  ${"Agent model".padEnd(20)} ${agentModel}`);
  console.log(`  ${"Team model".padEnd(20)} ${teamModel}`);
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

  section("Available Providers");
  for (const [key, def] of Object.entries(PROVIDERS)) {
    const marker = key === provider ? cyan("*") : " ";
    console.log(`  ${marker} ${def.label.padEnd(20)} ${dim(def.description)}`);
  }
  console.log();

  console.log(`  ${dim("List configured models:  ixora stack models list")}`);
  console.log(
    `  ${dim("Set active model:        ixora stack models set <provider:model-id>")}`,
  );
  console.log(
    `  ${dim("Switch provider:         ixora stack models set <provider>")}`,
  );
  console.log();
}

export function cmdModelsList(options: { json?: boolean } = {}): void {
  if (!existsSync(ENV_FILE)) {
    die("ixora is not installed. Run: ixora stack install");
  }

  const models = getConfiguredModels();

  if (options.json || !process.stdout.isTTY) {
    console.log(JSON.stringify(models, null, 2));
    return;
  }

  console.log();
  console.log(`  ${bold("Configured Models")}`);
  console.log();
  const width = Math.max(...models.map((m) => m.model.length), 5) + 2;
  for (const entry of models) {
    const marker = entry.roles.includes("agent") ? cyan("*") : " ";
    const roles = entry.roles.length
      ? dim(`(${entry.roles.map((r) => `${r} default`).join(", ")})`)
      : "";
    console.log(
      `  ${marker} ${entry.model.padEnd(width)} ${entry.provider.padEnd(12)} ${roles}`,
    );
  }
  console.log();
  console.log(`  ${dim("Add a model:       ixora stack models add")}`);
  console.log(`  ${dim("Set active model:  ixora stack models set")}`);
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

export async function cmdModelsAdd(modelArg?: string): Promise<void> {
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
  } else {
    if (!process.stdin.isTTY) {
      die(
        "Model required in non-interactive mode. Usage: ixora stack models add <provider:model-id>",
      );
    }

    const provider = await select<string>({
      message: "Select a model provider",
      choices: [
        { name: `Anthropic  ${dim("claude-*")}`, value: "anthropic" },
        { name: `OpenAI     ${dim("gpt-*")}`, value: "openai" },
        { name: `Google     ${dim("gemini-*")}`, value: "google" },
        { name: `Ollama     ${dim("local models, no API key")}`, value: "ollama" },
        {
          name: `Custom     ${dim("any Agno provider:model (groq, mistral, ...)")}`,
          value: "custom",
        },
      ],
    });

    if (provider === "custom") {
      modelId = await input({
        message: "Model (provider:model-id)",
        validate: (v) =>
          parseModelId(v.trim())
            ? true
            : "Expected provider:model-id (e.g. groq:llama-3.3-70b-versatile)",
      });
      modelId = modelId.trim();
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
  options: { team?: boolean } = {},
): Promise<void> {
  if (!existsSync(ENV_FILE)) {
    die("ixora is not installed. Run: ixora stack install");
  }

  const arg = modelOrProviderArg?.trim();

  // Legacy surface: a bare provider name switches provider defaults.
  if (arg && !arg.includes(":")) {
    if (options.team) {
      die(
        "--team only applies when setting a model. Usage: ixora stack models set <provider:model-id> --team",
      );
    }
    await setProvider(arg);
    return;
  }

  const active = options.team ? getActiveTeamModel() : getActiveAgentModel();

  let modelId = arg ?? "";
  if (!modelId) {
    if (!process.stdin.isTTY) {
      die(
        "Model required in non-interactive mode. Usage: ixora stack models set <provider:model-id> [--team]",
      );
    }
    const models = getConfiguredModels();
    modelId = await select<string>({
      message: `Select the active ${options.team ? "team" : "agent"} model`,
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

  if (modelId === active) {
    info(
      `${modelId} is already the active ${options.team ? "team" : "agent"} model.`,
    );
    return;
  }

  await ensureApiKey(modelId);

  // Keep the registry monotonic: both the outgoing active model and the new
  // one stay listed, so switching back never loses a picker entry.
  addCatalogModel(active);
  addCatalogModel(modelId);
  const targetVar = options.team ? "IXORA_TEAM_MODEL" : "IXORA_AGENT_MODEL";
  updateEnvKey(targetVar, modelId);

  success(`${options.team ? "Team" : "Agent"} model set to ${modelId}`);
  await promptOrHintRestart();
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
    const result = await promptModelProvider();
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
    teamModel: providerDef.teamModel,
    apiKeyVar: providerDef.apiKeyVar,
    apiKeyValue,
  });

  success(`Switched to ${providerDef.label} (${providerDef.agentModel})`);
  await promptOrHintRestart();
}

async function promptOrHintRestart(): Promise<void> {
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
