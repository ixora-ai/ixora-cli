import { input, password, select } from "@inquirer/prompts";
import { envGet, updateEnvKey, removeEnvKey } from "./env.js";
import { PROVIDERS, type ProviderName } from "./constants.js";
import {
  endpointKeyVar,
  getEndpoints,
  saveEndpoint,
  validateEndpointName,
} from "./endpoints.js";
import { info, success, warn, dim } from "./ui.js";

export interface ConfiguredModel {
  model: string;
  provider: string;
  roles: ("agent" | "team" | "leader")[];
}

/** Split a `provider:model-id` string; null when it isn't that shape.
 * Commas are rejected — they're the IXORA_MODELS catalog separator. */
export function parseModelId(
  modelId: string,
): { provider: string; id: string } | null {
  if (modelId.includes(",")) return null;
  const idx = modelId.indexOf(":");
  if (idx <= 0 || idx === modelId.length - 1) return null;
  return { provider: modelId.slice(0, idx), id: modelId.slice(idx + 1) };
}

/** Catalog entries from IXORA_MODELS (comma-separated provider:model-id). */
export function getCatalogModels(): string[] {
  const raw = envGet("IXORA_MODELS");
  return raw
    ? raw
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean)
    : [];
}

export function getActiveAgentModel(): string {
  return envGet("IXORA_AGENT_MODEL") || PROVIDERS.anthropic.agentModel;
}

// Team members and team leaders inherit the base (agent) model unless the
// user sets an explicit override — one configured model flows to everything.
export function getActiveTeamModel(): string {
  return envGet("IXORA_TEAM_MODEL") || getActiveAgentModel();
}

export function getActiveLeaderModel(): string {
  return envGet("IXORA_LEADER_MODEL") || getActiveAgentModel();
}

/**
 * The full configured model registry: active agent/team models first, then
 * the IXORA_MODELS catalog, deduped in stable order.
 */
export function getConfiguredModels(): ConfiguredModel[] {
  const agentModel = getActiveAgentModel();
  const teamModel = getActiveTeamModel();
  const leaderModel = getActiveLeaderModel();
  const ordered: string[] = [];
  const push = (model: string): void => {
    if (model && !ordered.includes(model)) ordered.push(model);
  };
  push(agentModel);
  push(teamModel);
  push(leaderModel);
  for (const model of getCatalogModels()) push(model);
  return ordered.map((model) => {
    const roles: ("agent" | "team" | "leader")[] = [];
    if (model === agentModel) roles.push("agent");
    if (model === teamModel) roles.push("team");
    if (model === leaderModel) roles.push("leader");
    return { model, provider: parseModelId(model)?.provider ?? "", roles };
  });
}

/**
 * Append a model to the IXORA_MODELS catalog. Returns false (no write) when
 * it's already a catalog entry.
 */
export function addCatalogModel(modelId: string): boolean {
  const catalog = getCatalogModels();
  if (catalog.includes(modelId)) return false;
  updateEnvKey("IXORA_MODELS", [...catalog, modelId].join(","));
  return true;
}

/**
 * Drop a model from the IXORA_MODELS catalog. Returns false (no write) when
 * it wasn't a catalog entry.
 */
export function removeCatalogModel(modelId: string): boolean {
  const catalog = getCatalogModels();
  if (!catalog.includes(modelId)) return false;
  const next = catalog.filter((entry) => entry !== modelId);
  if (next.length === 0) {
    removeEnvKey("IXORA_MODELS");
  } else {
    updateEnvKey("IXORA_MODELS", next.join(","));
  }
  return true;
}

/** API key env var for a provider prefix (undefined when none is known). */
export function apiKeyVarForPrefix(prefix: string): string | undefined {
  return PROVIDERS[prefix]?.apiKeyVar || undefined;
}

export interface ModelProviderResult {
  provider: ProviderName;
  // The single configured model — inherited by all agents, team members, and
  // team leaders. Overrides are set later via `stack models set --team-member`
  // / `--team-leader`.
  agentModel: string;
  apiKeyVar: string;
  apiKeyValue: string;
  ollamaHost?: string;
  /** OpenAI-compatible: the named endpoint saved to IXORA_ENDPOINTS. */
  endpoint?: { name: string; baseUrl: string };
}

export function detectCurrentProvider(): ProviderName {
  const curAgentModel = envGet("IXORA_AGENT_MODEL");
  if (curAgentModel.startsWith("openai:")) return "openai";
  if (curAgentModel.startsWith("google:")) return "google";
  if (curAgentModel.startsWith("ollama:")) return "ollama";
  if (curAgentModel.startsWith("anthropic:")) return "anthropic";
  return "anthropic";
}

export async function promptModelProvider(
  preselected?: ProviderName,
): Promise<ModelProviderResult> {
  const curAgentModel = envGet("IXORA_AGENT_MODEL");

  // Detect current provider from the model prefix.
  let defaultProvider: ProviderName = "anthropic";
  if (curAgentModel.startsWith("openai:")) defaultProvider = "openai";
  else if (curAgentModel.startsWith("google:")) defaultProvider = "google";
  else if (curAgentModel.startsWith("ollama:")) defaultProvider = "ollama";

  // A provider already named on the command line skips the redundant picker.
  const provider =
    preselected ??
    (await select<ProviderName>({
    message: "Select a model provider",
    choices: [
      {
        name: `Anthropic         ${dim("Claude Sonnet 4.6 / Haiku 4.5 (recommended)")}`,
        value: "anthropic" as const,
      },
      {
        name: `OpenAI            ${dim("GPT-4o / GPT-4o-mini")}`,
        value: "openai" as const,
      },
      {
        name: `OpenAI-compatible ${dim("OpenAI-protocol endpoint (vLLM, LiteLLM, LocalAI, ...)")}`,
        value: "openai-compatible" as const,
      },
      {
        name: `Google            ${dim("Gemini 2.5 Pro / Gemini 2.5 Flash")}`,
        value: "google" as const,
      },
      {
        name: `Ollama            ${dim("Local models via Ollama (no API key needed)")}`,
        value: "ollama" as const,
      },
      {
        name: `Custom            ${dim("Any Agno provider:model (groq, mistral, ...)")}`,
        value: "custom" as const,
      },
    ],
      default: defaultProvider,
    }));

  const providerDef = PROVIDERS[provider];
  let agentModel = providerDef.agentModel;
  let apiKeyVar = providerDef.apiKeyVar;
  let apiKeyValue = "";
  let ollamaHost: string | undefined;
  let endpoint: ModelProviderResult["endpoint"];

  if (provider === "openai-compatible") {
    console.log();
    info("OpenAI-Compatible Endpoint");
    console.log();
    console.log(
      `  ${dim("Any OpenAI-protocol server: vLLM, LiteLLM, LocalAI, self-hosted fine-tunes, etc.")}`,
    );
    console.log(
      `  ${dim("Base URL should include the API version (e.g., /v1).")}`,
    );
    console.log();

    // The endpoint name is the model prefix (`<name>:<model>`).
    const name = (
      await input({
        message: "Endpoint name",
        default: "local",
        validate: (v) => validateEndpointName(v.trim()) ?? true,
      })
    ).trim();

    const baseUrl = await input({
      message: "Endpoint base URL",
      default: getEndpoints()[name]?.base_url || "http://host.docker.internal:8000/v1",
      validate: (v) => (v.trim() ? true : "Base URL is required"),
    });

    const curModel = curAgentModel.startsWith(`${name}:`)
      ? curAgentModel.slice(name.length + 1)
      : "";
    const modelName = await input({
      message: "Model name",
      default: curModel || undefined,
      validate: (v) => (v.trim() ? true : "Model name is required"),
    });

    agentModel = `${name}:${modelName.trim()}`;
    apiKeyVar = endpointKeyVar(name);
    endpoint = { name, baseUrl: baseUrl.trim() };

    // Non-blocking reachability probe
    try {
      let testUrl = endpoint.baseUrl;
      if (testUrl.includes("host.docker.internal")) {
        testUrl = testUrl.replace("host.docker.internal", "localhost");
      }
      const response = await fetch(
        `${testUrl.replace(/\/$/, "")}/models`,
        { signal: AbortSignal.timeout(5000) },
      );
      if (response.ok || response.status === 401) {
        success("Endpoint is reachable");
      } else {
        warn(`Endpoint returned HTTP ${response.status}`);
        console.log(
          "  Install will continue; verify the URL if agents fail at runtime.",
        );
      }
    } catch {
      warn(`Could not reach ${endpoint.baseUrl}`);
      console.log(
        "  Install will continue; verify the URL if agents fail at runtime.",
      );
    }
  } else if (provider === "ollama") {
    // Ollama setup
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

    const curOllamaHost = envGet("OLLAMA_HOST");
    ollamaHost = await input({
      message: "Ollama URL",
      default: curOllamaHost || "http://host.docker.internal:11434",
    });

    const curModel = curAgentModel.startsWith("ollama:")
      ? curAgentModel.slice(7)
      : "llama3.1";

    const modelName = await input({
      message: "Model name",
      default: curModel,
    });

    agentModel = `ollama:${modelName}`;

    // Test Ollama connectivity
    try {
      let testUrl = ollamaHost;
      if (testUrl.includes("host.docker.internal")) {
        testUrl = testUrl.replace("host.docker.internal", "localhost");
      }
      const response = await fetch(`${testUrl}/api/tags`, {
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok) {
        success("Ollama is reachable");
      } else {
        warn(`Could not reach Ollama at ${testUrl}`);
        console.log(
          "  Make sure Ollama is running and accessible from Docker containers.",
        );
      }
    } catch {
      warn(`Could not reach Ollama at ${ollamaHost}`);
      console.log(
        "  Make sure Ollama is running and accessible from Docker containers.",
      );
    }
  } else if (provider === "custom") {
    const curAm = envGet("IXORA_AGENT_MODEL");

    agentModel = await input({
      message: "Model (provider:model)",
      default: curAm || "anthropic:claude-sonnet-4-6",
    });

    apiKeyVar = await input({
      message: "API key env var name (e.g., ANTHROPIC_API_KEY)",
    });
  }

  // Prompt for API key if needed
  if (apiKeyVar) {
    const curKey = envGet(apiKeyVar);
    const optional = provider === "openai-compatible";
    apiKeyValue = await password({
      message: optional
        ? `${apiKeyVar} (optional — leave blank if endpoint has no auth)`
        : apiKeyVar,
      validate: (value) => {
        if (optional) return true;
        if (!value && !curKey) return `${apiKeyVar} is required`;
        return true;
      },
    });
    if (!apiKeyValue && curKey) apiKeyValue = curKey;
  }

  success(`Provider: ${provider} (${agentModel})`);

  return {
    provider,
    agentModel,
    apiKeyVar,
    apiKeyValue,
    ollamaHost,
    endpoint,
  };
}

/** Provider-specific env keys that should be cleared when switching away. */
const PROVIDER_SPECIFIC_KEYS: Record<string, string[]> = {
  ollama: ["OLLAMA_HOST"],
};

export function applyModelConfig(result: ModelProviderResult): void {
  // One configured model flows to everything. Switching provider/model resets
  // the team-member and team-leader overrides so they re-inherit the new base
  // — otherwise a stale override (e.g. an Anthropic team model left behind
  // after switching to Ollama) would be nonsense for the new provider.
  updateEnvKey("IXORA_AGENT_MODEL", result.agentModel);
  removeEnvKey("IXORA_TEAM_MODEL");
  removeEnvKey("IXORA_LEADER_MODEL");

  if (result.apiKeyVar && result.apiKeyValue) {
    updateEnvKey(result.apiKeyVar, result.apiKeyValue);
  }

  if (result.ollamaHost) {
    updateEnvKey("OLLAMA_HOST", result.ollamaHost);
  }

  if (result.endpoint) {
    saveEndpoint(result.endpoint.name, {
      base_url: result.endpoint.baseUrl,
      ...(result.apiKeyValue ? { api_key_var: result.apiKeyVar } : {}),
    });
  }

  // Clear stale keys from other providers
  for (const [providerKey, keys] of Object.entries(PROVIDER_SPECIFIC_KEYS)) {
    if (providerKey !== result.provider) {
      for (const key of keys) {
        removeEnvKey(key);
      }
    }
  }
}
