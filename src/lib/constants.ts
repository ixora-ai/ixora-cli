import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Resolve the `@ibm/ixora` package root at runtime.
 *
 * Walks upward from this module's location looking for a package.json whose
 * `name` matches our package. Works in both the bundled dist/ layout
 * (dist/*.js → ../package.json) and the unbundled dev layout
 * (src/lib/constants.ts → ../../package.json) without needing build config.
 * Returns null if not found (e.g. a corrupt install).
 */
function findPackageRoot(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    try {
      const pkg = JSON.parse(
        readFileSync(join(dir, "package.json"), "utf8"),
      ) as { name?: string };
      if (pkg.name === "@ibm/ixora") return dir;
    } catch {
      // not here — keep walking up
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** Read the CLI version from the package.json at the package root. */
function readCliVersion(): string {
  const root = findPackageRoot();
  if (root) {
    try {
      const pkg = JSON.parse(
        readFileSync(join(root, "package.json"), "utf8"),
      ) as { version?: string };
      if (pkg.version) return pkg.version;
    } catch {
      // fall through to the sentinel below
    }
  }
  return "unknown";
}

export const SCRIPT_VERSION = readCliVersion();
// Where a CLI that meets an image or server of another major points the user:
// the preview-to-v1 cutover guide.
export const UPGRADE_GUIDE_URL =
  "https://github.com/ibmi-agi/ixora/blob/main/docs/release-notes/v1.md";
export const HEALTH_TIMEOUT = 30;
// The last ixora image built on agno 2.x; every release after it runs agno
// 3.0, whose first boot rewrites a 2.x database schema in place. `stack
// upgrade` uses it to tell a 2.x -> 3.0 upgrade (the schema can be reverted
// with `--target-version 2.5.6`) from one between two 3.0 images (nothing to
// revert). Revisit when a later agno release ships its own migration.
export const LAST_AGNO2_IMAGE_VERSION = "v0.0.42";
// `stack upgrade` waits longer than start/restart: the API migrates the
// database schema in place the first time it boots on a new image, and the
// container reports nothing (not even /health) until that finishes. agno 3.0's
// migration copies every run out of agno_sessions into its own table, which
// takes minutes on a large volume — tearing the container down mid-migration
// is far worse than waiting. Sized from a measured first boot, see
// docs/stack/lifecycle.md#database-migration.
export const UPGRADE_HEALTH_TIMEOUT = 600;
// Compose project name: prefixes every container (`ixora-api-default-1`),
// network and volume (`ixora_pgdata`) the stack creates. IXORA_COMPOSE_PROJECT
// overrides it so a second, isolated stack (verification, CI) can run on the
// same engine without touching the real `ixora-*` containers — pair it with a
// separate HOME so the two stacks also keep separate ~/.ixora config. Read
// from the process environment, not .env: it has to be known before the
// stack's own config is, and it must never flow into the containers.
export const COMPOSE_PROJECT =
  process.env["IXORA_COMPOSE_PROJECT"]?.trim() || "ixora";
// Host-side defaults sit in the 1xxxx range so the official deployment
// doesn't collide with dev stacks running ixora on the historical
// 8000/5432/3000 ports.
export const DEFAULT_API_PORT = 18000;
export const DEFAULT_DB_PORT = 15432;
export const DEFAULT_UI_PORT = 13000;

export const IXORA_DIR = join(homedir(), ".ixora");
export const COMPOSE_FILE = join(IXORA_DIR, "docker-compose.yml");
export const SYSTEMS_CONFIG = join(IXORA_DIR, "ixora-systems.yaml");
export const ENV_FILE = join(IXORA_DIR, ".env");
// App-level env passthrough for api-<id> containers: .env minus SYSTEM_*
// credentials and CLI-internal keys. Regenerated alongside the compose file.
export const API_ENV_FILE = join(IXORA_DIR, "api.env");

// Pin the third-party `skills` CLI (vercel-labs/skills) so upstream changes
// can't break `ixora skills`. Bump deliberately.
export const SKILLS_CLI_VERSION = "1.5.13";

/**
 * Absolute path to the use-ixora plugin bundled with this package
 * (plugins/use-ixora, a sibling of dist/). `ixora skills` installs from here so
 * it never has to clone the source repo — the skills ship inside the public
 * @ibm/ixora npm package, so any teammate who can run `ixora` already has them
 * on disk. Falls back to a path off this module's dir when the package root
 * can't be found; callers verify the path exists before shelling out.
 */
export function bundledSkillsDir(): string {
  const root = findPackageRoot() ?? dirname(fileURLToPath(import.meta.url));
  return join(root, "plugins", "use-ixora");
}

// The skills shipped in the use-ixora plugin (plugins/use-ixora/skills/*).
// Used by `ixora skills list`. Keep in sync with the plugin directory.
export const IXORA_SKILLS = [
  {
    name: "use-ixora",
    description: "Operate the Ixora platform via the ixora CLI",
  },
  {
    name: "build-ibmi-agent",
    description: "Build, register, and harden a custom IBM i agent",
  },
] as const;

// Stack profiles control which containers boot (deployment shape).
// `full`     boots DB + API + UI (the historical default).
// `headless` boots DB + API — the Carbon UI is excluded.
export const STACK_PROFILES = {
  full: {
    name: "full",
    label: "Full",
    description: "DB + API + Carbon UI (default)",
  },
  headless: {
    name: "headless",
    label: "Headless",
    description: "DB + API (no Carbon UI) — backend-only deployment",
  },
} as const;

export type StackProfile = keyof typeof STACK_PROFILES;
export const VALID_STACK_PROFILES = Object.keys(
  STACK_PROFILES,
) as StackProfile[];

// Database isolation controls how the per-system api containers share the
// `agentos-db` instance. `per-system` (the default) — each system gets its
// own `ai_<id>` database, so sessions, memory, knowledge, and learning are
// isolated per IBM i system; with 2+ systems a one-shot `db-init` service
// provisions the extra databases. `shared` — every system reads/writes the
// one `ai` database. Set via the `IXORA_DB_ISOLATION` env var in
// ~/.ixora/.env (only the literal `shared` opts out).
export const DB_ISOLATION_MODES = ["per-system", "shared"] as const;
export type DbIsolationMode = (typeof DB_ISOLATION_MODES)[number];
export const DEFAULT_DB_ISOLATION: DbIsolationMode = "per-system";

// Pack selection per system lives in ~/.ixora/profiles/<system-id>.yaml as
// `packs: [...]`. A system with no profile deploys every pack (the in-image
// full.yaml, `packs: all`); a profile selects a subset. The bind-mounted YAML
// is what the API container reads as IAASSIST_DEPLOYMENT_CONFIG.
//
// `manifest.json` (baked into the image at build time) is the source of truth
// for what packs exist — the CLI fetches it via `docker run --rm --entrypoint
// cat`, so a new pack on the API side needs no CLI change beyond `ixora stack
// upgrade`.

export interface ProviderDef {
  name: string;
  label: string;
  // The single default model for this provider. One configured model flows to
  // all agents, team members, and team leaders; there is no per-provider
  // team/leader model — those are opt-in overrides (IXORA_TEAM_MODEL /
  // IXORA_LEADER_MODEL).
  agentModel: string;
  apiKeyVar: string;
  description: string;
}

export const PROVIDERS: Record<string, ProviderDef> = {
  anthropic: {
    name: "anthropic",
    label: "Anthropic",
    agentModel: "anthropic:claude-sonnet-4-6",
    apiKeyVar: "ANTHROPIC_API_KEY",
    description: "Claude Sonnet 4.6 (recommended)",
  },
  openai: {
    name: "openai",
    label: "OpenAI",
    agentModel: "openai:gpt-4o",
    apiKeyVar: "OPENAI_API_KEY",
    description: "GPT-4o",
  },
  "openai-compatible": {
    name: "openai-compatible",
    label: "OpenAI-compatible",
    agentModel: "",
    apiKeyVar: "OPENAI_API_KEY",
    description: "OpenAI-protocol endpoint (vLLM, LiteLLM, LocalAI, ...)",
  },
  google: {
    name: "google",
    label: "Google",
    agentModel: "google:gemini-2.5-pro",
    apiKeyVar: "GOOGLE_API_KEY",
    description: "Gemini 2.5 Pro",
  },
  ollama: {
    name: "ollama",
    label: "Ollama",
    agentModel: "ollama:llama3.1",
    apiKeyVar: "",
    description: "Local models via Ollama (no API key needed)",
  },
  custom: {
    name: "custom",
    label: "Custom",
    agentModel: "",
    apiKeyVar: "",
    description: "Any Agno provider:model (groq, mistral, ...)",
  },
};

export type ProviderName = keyof typeof PROVIDERS;

/** Providers whose SDKs actually ship in the ixora image — the only
 * non-endpoint model prefixes that can run. */
export const BUNDLED_PROVIDERS = ["anthropic", "openai", "google", "ollama"];

/** Names an endpoint may never take: bundled providers (shadowing would break
 * real routing) plus the CLI's own pseudo-provider names. */
export const RESERVED_ENDPOINT_NAMES = [
  ...BUNDLED_PROVIDERS,
  "custom",
  "openai-compatible",
];

/** The built-in model providers an instance stores with `ixora models providers add`. */
export const BUILT_IN_MODEL_PROVIDERS = ["anthropic", "openai", "google"];

/** Model provider settings `ixora secrets set` refuses, and the provider each
 * belongs to. The instance refuses them too; it is authoritative for every
 * other name. */
export const PROVIDER_SETTING_NAMES: Record<string, string> = {
  ANTHROPIC_API_KEY: "anthropic",
  ANTHROPIC_AUTH_TOKEN: "anthropic",
  ANTHROPIC_BASE_URL: "anthropic",
  OPENAI_API_KEY: "openai",
  OPENAI_BASE_URL: "openai",
  OPENAI_ORG_ID: "openai",
  OPENAI_PROJECT_ID: "openai",
  GOOGLE_API_KEY: "google",
  GEMINI_API_KEY: "google",
  GOOGLE_GENAI_USE_VERTEXAI: "google",
  GOOGLE_GEMINI_BASE_URL: "google",
};

/** agno's model-factory prefixes (vendored from agno.models.utils). Shadowing
 * one with an endpoint is ALLOWED — the platform resolver gives endpoints
 * precedence, and unbundled providers can't run in the image anyway — but the
 * CLI notes the shadowing at creation time. Sync when agno adds providers. */
export const AGNO_PROVIDER_PREFIXES = [
  "aimlapi",
  "anthropic",
  "aws-bedrock",
  "aws-claude",
  "awsbedrock",
  "azure",
  "azure-ai-foundry",
  "azure-foundry-claude",
  "azure-openai",
  "cerebras",
  "cerebras-openai",
  "cloudflare",
  "cohere",
  "cometapi",
  "dashscope",
  "deepinfra",
  "deepseek",
  "fireworks",
  "google",
  "google-interactions",
  "groq",
  "huggingface",
  "ibm",
  "inception",
  "internlm",
  "langdb",
  "litellm",
  "litellm-openai",
  "llama-cpp",
  "llama-openai",
  "lmstudio",
  "meta",
  "minimax",
  "mistral",
  "moonshot",
  "nebius",
  "neosantara",
  "nexus",
  "nvidia",
  "ollama",
  "ollama-responses",
  "open-responses",
  "openai",
  "openai-chat",
  "openai-responses",
  "openrouter",
  "openrouter-responses",
  "perplexity",
  "portkey",
  "requesty",
  "sambanova",
  "siliconflow",
  "together",
  "tuning-engines",
  "vercel",
  "vertexai-claude",
  "vllm",
  "xai",
  "xiaomi",
];
