import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { IXORA_DIR } from "./constants.js";

/**
 * Gated CLI command groups. Each is hidden + non-runnable by default and
 * turned on by its own flag (config file entry or env override). Feature names
 * mirror the command names exactly.
 *
 * This module is the single source of truth for the registry + flag resolution.
 * It is a pure lib (no commander import) so it stays trivially unit-testable;
 * the command-tree wiring + disabled stub live in cli.ts.
 */
export const GATED_FEATURES = {
  workflows: { env: "IXORA_FEATURE_WORKFLOWS", label: "Manage workflows" },
  evals: { env: "IXORA_FEATURE_EVALS", label: "Manage eval runs" },
  approvals: { env: "IXORA_FEATURE_APPROVALS", label: "Manage approvals" },
  schedules: { env: "IXORA_FEATURE_SCHEDULES", label: "Manage schedules" },
  workspace: {
    env: "IXORA_FEATURE_WORKSPACE",
    label: "Create and manage AgentOS workspaces",
  },
} as const;

export type FeatureName = keyof typeof GATED_FEATURES;
export const FEATURE_NAMES = Object.keys(GATED_FEATURES) as FeatureName[];

export type FeatureSource = "env" | "config" | "default";

export function isValidFeatureName(name: string): name is FeatureName {
  return Object.prototype.hasOwnProperty.call(GATED_FEATURES, name);
}

/**
 * Client-side CLI config — separate from ~/.ixora/.env (which is stack
 * deployment config mounted into containers). Holds only `features:` today.
 */
export function defaultFeatureConfigPath(): string {
  return join(IXORA_DIR, "config.yaml");
}

/**
 * Parse an env-var override value. Truthy ∈ {1,true,yes,on} (case-insensitive);
 * everything else (0/false/no/off/anything) is falsy. An empty/whitespace value
 * is treated as "unset" by the caller (see resolveFeature) and never reaches here.
 */
export function parseEnvBool(raw: string): boolean {
  return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase());
}

interface CliConfig {
  features?: Partial<Record<FeatureName, boolean>>;
}

/**
 * Read the `features:` map from the CLI config file. A missing or malformed
 * file degrades to `{}` (all defaults) and never throws — flag resolution must
 * not be able to crash the CLI at startup.
 */
export function readFeatureConfig(
  path: string = defaultFeatureConfigPath(),
): Partial<Record<FeatureName, boolean>> {
  if (!existsSync(path)) return {};
  try {
    const parsed = parseYaml(readFileSync(path, "utf-8")) as CliConfig | null;
    const features = parsed?.features;
    if (!features || typeof features !== "object") return {};
    const result: Partial<Record<FeatureName, boolean>> = {};
    for (const name of FEATURE_NAMES) {
      if (typeof features[name] === "boolean") result[name] = features[name];
    }
    return result;
  } catch {
    // Malformed YAML — fall back to defaults rather than break every command.
    process.stderr.write(
      `Warning: could not read CLI config at ${path}; using feature defaults.\n`,
    );
    return {};
  }
}

/**
 * Resolve a feature's on/off state and its source. Precedence (first wins):
 *   1. env override IXORA_FEATURE_<NAME> (only when set to a non-empty value)
 *   2. config file `features.<name>`
 *   3. default (off)
 */
export function resolveFeature(
  name: FeatureName,
  path: string = defaultFeatureConfigPath(),
): { enabled: boolean; source: FeatureSource } {
  const raw = process.env[GATED_FEATURES[name].env];
  if (raw !== undefined && raw.trim() !== "") {
    return { enabled: parseEnvBool(raw), source: "env" };
  }
  const config = readFeatureConfig(path);
  if (typeof config[name] === "boolean") {
    return { enabled: config[name], source: "config" };
  }
  return { enabled: false, source: "default" };
}

export function isFeatureEnabled(
  name: FeatureName,
  path: string = defaultFeatureConfigPath(),
): boolean {
  return resolveFeature(name, path).enabled;
}

/**
 * Persist a single flag (read-modify-write the YAML, preserving other keys).
 * Creates the file + ~/.ixora dir on first write; chmod 0600 to match the
 * other ~/.ixora files.
 */
export function setFeatureFlag(
  name: FeatureName,
  enabled: boolean,
  path: string = defaultFeatureConfigPath(),
): void {
  let config: CliConfig = {};
  if (existsSync(path)) {
    try {
      config = (parseYaml(readFileSync(path, "utf-8")) as CliConfig | null) ?? {};
    } catch {
      config = {};
    }
  }
  config.features = { ...config.features, [name]: enabled };

  mkdirSync(dirname(path), { recursive: true });
  const header =
    "# Ixora CLI configuration (client-side; managed by `ixora features`)\n";
  writeFileSync(path, header + stringifyYaml(config), "utf-8");
  chmodSync(path, 0o600);
}
