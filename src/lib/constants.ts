import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { IXORA_DIR, PACKAGE_NAME } from "./flavor.js";

// The names this build shares with the released CLI (command, config dir)
// come from the flavor block; see flavor.ts.
export {
  CLI_NAME,
  IXORA_DIR,
  IXORA_DIR_DISPLAY,
  PACKAGE_NAME,
} from "./flavor.js";

/**
 * Resolve this CLI's package root (PACKAGE_NAME) at runtime.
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
      if (pkg.name === PACKAGE_NAME) return dir;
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
  "https://github.com/ixora-ai/ixora/blob/main/docs/release-notes/v1.md";
export const SYSTEMS_CONFIG = join(IXORA_DIR, "ixora-systems.yaml");
export const ENV_FILE = join(IXORA_DIR, ".env");
// The web UI of a local instance run from the release compose file, unless
// its IXORA_UI_PORT changes it. `ixora ui --ui-url` names any other.
export const LOCAL_UI_URL = "http://localhost:13000";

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

/** The built-in model providers an instance stores with `ixora models providers add`. */
export const BUILT_IN_MODEL_PROVIDERS = ["anthropic", "openai", "google"];

/** The custom API providers (agno's providers that take one API key) and the
 * variable each reads its key from, as the platform's image lists them at
 * `GET /model-providers/supported`. `ixora secrets set` refuses their key
 * variables from this copy. Sync it
 * with the platform's `tests/unit/test_provider_kinds.py` (CUSTOM) when agno
 * or the image's SDKs change. */
export const CUSTOM_MODEL_PROVIDERS: Record<string, string> = {
  aimlapi: "AIMLAPI_API_KEY",
  cometapi: "COMETAPI_KEY",
  dashscope: "DASHSCOPE_API_KEY",
  deepinfra: "DEEPINFRA_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  fireworks: "FIREWORKS_API_KEY",
  inception: "INCEPTION_API_KEY",
  internlm: "INTERNLM_API_KEY",
  minimax: "MINIMAX_API_KEY",
  moonshot: "MOONSHOT_API_KEY",
  n1n: "N1N_API_KEY",
  nebius: "NEBIUS_API_KEY",
  neosantara: "NEOSANTARA_API_KEY",
  nvidia: "NVIDIA_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  perplexity: "PERPLEXITY_API_KEY",
  ramp: "RAMP_ROUTER_API_KEY",
  requesty: "REQUESTY_API_KEY",
  sambanova: "SAMBANOVA_API_KEY",
  siliconflow: "SILICONFLOW_API_KEY",
  synthorai: "SYNTHORAI_API_KEY",
  together: "TOGETHER_API_KEY",
  tokenlab: "TOKENLAB_API_KEY",
  trustedrouter: "TRUSTEDROUTER_API_KEY",
  vercel: "V0_API_KEY",
  xai: "XAI_API_KEY",
  xiaomi: "MIMO_API_KEY",
  yapi: "YAPI_API_KEY",
};

/** Model provider settings `ixora secrets set` refuses, and the provider each
 * belongs to: the built-ins' SDK variables and each custom provider's key
 * variable. The instance refuses them too; it is authoritative for every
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
  ...Object.fromEntries(
    Object.entries(CUSTOM_MODEL_PROVIDERS).map(([name, variable]) => [variable, name]),
  ),
};

