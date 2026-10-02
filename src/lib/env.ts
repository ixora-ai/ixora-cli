import { readFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import {
  CLI_NAME,
  API_ENV_FILE,
  DEFAULT_API_PORT,
  ENV_FILE,
  IXORA_DIR,
} from "./constants.js";
import { isRef, resolveRef } from "./secrets.js";
import { ensurePrivateDir, writePrivateFile } from "./private-file.js";

/**
 * A name `.env` accepts: a shell identifier, the form every env-file parser
 * and the generated compose file agree on.
 */
export const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * `.env` and `api.env` hold one line per key and are read line by line, so a
 * value cannot span lines.
 */
export function hasLineBreak(value: string): boolean {
  return /[\r\n]/.test(value);
}

function sqEscape(value: string): string {
  return value.replace(/'/g, "'\\''");
}

export function envGet(key: string, envFile: string = ENV_FILE): string {
  if (!existsSync(envFile)) return "";

  const content = readFileSync(envFile, "utf-8");
  for (const line of content.split("\n")) {
    if (line.startsWith(`${key}=`)) {
      let val = line.slice(key.length + 1);
      // Strip surrounding quotes (matched pairs only)
      if (
        (val.startsWith("'") && val.endsWith("'")) ||
        (val.startsWith('"') && val.endsWith('"'))
      ) {
        val = val.slice(1, -1);
      }
      return val;
    }
  }
  return "";
}

export interface EnvConfig {
  /** Ollama's URL (OLLAMA_HOST), for models `ollama:<id>`. Model providers,
   * their keys and the default model are set through the instance's API. */
  ollamaHost?: string;
  profile: string;
  version: string;
}

// Rewritten from the config on every write. Every other line is kept: the
// provider keys and model settings of an earlier install (the instance still
// reads them), the port, anything set with `ixora stack config set`.
const CONFIG_KEYS = [
  "IXORA_PROFILE",
  "IXORA_VERSION",
  "IXORA_PREVIOUS_VERSION",
];

export function writeEnvFile(
  config: EnvConfig,
  envFile: string = ENV_FILE,
): void {
  ensurePrivateDir(dirname(envFile));

  // Keys this write sets; every other existing line is preserved.
  const rewritten = [...CONFIG_KEYS];
  if (config.ollamaHost) rewritten.push("OLLAMA_HOST");

  let extra = "";
  let prevVersionLine = "";
  if (existsSync(envFile)) {
    const existing = readFileSync(envFile, "utf-8");
    const lines = existing.split("\n");
    const extraLines = lines.filter((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) return false;
      const lineKey = trimmed.split("=")[0];
      return !rewritten.includes(lineKey);
    });
    extra = extraLines.join("\n");
    const pvLine = lines.find((l) =>
      l.startsWith("IXORA_PREVIOUS_VERSION="),
    );
    if (pvLine) prevVersionLine = pvLine;
  }

  let content = "";
  if (config.ollamaHost) {
    content += `# Ollama
OLLAMA_HOST='${sqEscape(config.ollamaHost)}'

`;
  }

  content += `# Deployment
IXORA_PROFILE='${sqEscape(config.profile)}'
IXORA_VERSION='${sqEscape(config.version)}'
`;

  // Preserve previous version if set (written by upgrade command)
  if (prevVersionLine) {
    content += `${prevVersionLine}\n`;
  }

  if (extra) {
    content += `\n# Preserved user settings\n${extra}\n`;
  }

  writePrivateFile(envFile, content);
}

export function updateEnvKey(
  key: string,
  value: string,
  envFile: string = ENV_FILE,
): void {
  // Never echo the value: it may be a secret.
  if (hasLineBreak(value)) {
    throw new Error(`The value for ${key} contains a line break; ${envFile} holds one line per key.`);
  }
  const escaped = sqEscape(value);

  if (existsSync(envFile)) {
    const content = readFileSync(envFile, "utf-8");
    const lines = content.split("\n");
    let found = false;

    const updated = lines.map((line) => {
      if (line.startsWith(`${key}=`)) {
        found = true;
        return `${key}='${escaped}'`;
      }
      return line;
    });

    if (found) {
      writePrivateFile(envFile, updated.join("\n"));
    } else {
      // Ensure trailing newline before appending
      const suffix = content.endsWith("\n") ? "" : "\n";
      writePrivateFile(envFile, `${content}${suffix}${key}='${escaped}'\n`);
    }
  } else {
    ensurePrivateDir(dirname(envFile));
    writePrivateFile(envFile, `${key}='${escaped}'\n`);
  }
}

export function getApiPortBase(envFile: string = ENV_FILE): number {
  const raw = envGet("IXORA_API_PORT", envFile);
  if (!raw) return DEFAULT_API_PORT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1024 || n > 65535) {
    console.warn(
      `Invalid IXORA_API_PORT='${raw}' (must be integer 1024-65535); using default ${DEFAULT_API_PORT}`,
    );
    return DEFAULT_API_PORT;
  }
  return n;
}

/**
 * The host address the stack publishes the API and UI ports on
 * (IXORA_PUBLISH_ADDRESS): 127.0.0.1 unless set. `0.0.0.0` reaches them from
 * other machines, which then need a TLS proxy in front (the CLI refuses to
 * send credentials over plain http to another host).
 */
export function getPublishAddress(envFile: string = ENV_FILE): string {
  const raw = envGet("IXORA_PUBLISH_ADDRESS", envFile).trim();
  if (!raw) return "127.0.0.1";
  const octets = raw.split(".");
  if (octets.length === 4 && octets.every((o) => /^\d{1,3}$/.test(o) && Number(o) <= 255)) return raw;
  console.warn(
    `Invalid IXORA_PUBLISH_ADDRESS='${raw}' (must be an IPv4 address such as 0.0.0.0); using 127.0.0.1`,
  );
  return "127.0.0.1";
}

/**
 * `IXORA_DB_ISOLATION=shared`: every stack instance uses the one `ai`
 * database. Anything else is the per-system default (an `ai_<id>` each).
 */
export function isSharedDb(envFile: string = ENV_FILE): boolean {
  return envGet("IXORA_DB_ISOLATION", envFile).trim().toLowerCase() === "shared";
}

export function removeEnvKey(
  key: string,
  envFile: string = ENV_FILE,
): void {
  if (!existsSync(envFile)) return;
  const content = readFileSync(envFile, "utf-8");
  const lines = content.split("\n").filter((line) => !line.startsWith(`${key}=`));
  writePrivateFile(envFile, lines.join("\n"));
}

// Consumed by the CLI only (compose generation, instance targeting, the
// container runtime) — kept out of api.env so container envs stay free of
// stack-management noise. GHCR_TOKEN is the registry pull credential: it must
// never reach a container env in either its plaintext or resolved form.
const CLI_ONLY_KEYS = [
  "IXORA_VERSION",
  "IXORA_PREVIOUS_VERSION",
  "IXORA_PROFILE",
  "IXORA_API_PORT",
  "IXORA_PUBLISH_ADDRESS",
  "IXORA_DB_ISOLATION",
  "IXORA_DB_IMAGE",
  "GHCR_TOKEN",
  "GHCR_TOKEN_EXPIRES",
  "IXORA_DEFAULT_INSTANCE",
  "IXORA_DEFAULT_SYSTEM",
  "IXORA_RUNTIME",
];

/** True for keys the CLI consumes itself — excluded from every container env. */
export function isCliOnlyKey(key: string): boolean {
  return CLI_ONLY_KEYS.includes(key);
}

export interface EnvEntry {
  key: string;
  /** Raw value with surrounding quotes stripped and quote-escapes inverted. */
  value: string;
}

/** Parse every KEY=value line of an env file (comments/blanks skipped). */
export function readEnvEntries(envFile: string = ENV_FILE): EnvEntry[] {
  if (!existsSync(envFile)) return [];
  const entries: EnvEntry[] = [];
  for (const line of readFileSync(envFile, "utf-8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq);
    let val = trimmed.slice(eq + 1);
    if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
      // Invert updateEnvKey's shell-style quoting ('…' with '\'' escapes)
      // to recover the raw value.
      val = val.slice(1, -1).replace(/'\\''/g, "'");
    } else if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1);
    }
    entries.push({ key, value: val });
  }
  return entries;
}

/**
 * Like envGet, but secret references resolve to their value. Throws with an
 * actionable message when a reference cannot be resolved.
 */
export function envGetResolved(
  key: string,
  envFile: string = ENV_FILE,
): string {
  const raw = envGet(key, envFile);
  if (!isRef(raw)) return raw;
  try {
    return resolveRef(raw);
  } catch (err) {
    throw new Error(
      `cannot resolve ${key} (${raw}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Ref-valued app-level keys that must be delivered to the api containers via
 * compose interpolation instead of api.env (which they are excluded from).
 * Same exclusions as writeApiEnvFile, plus a strict identifier check so a
 * malformed .env key can't inject YAML into the generated compose file.
 */
export function getSecretPassthroughKeys(envFile: string = ENV_FILE): string[] {
  return readEnvEntries(envFile)
    .filter(
      (e) =>
        isRef(e.value) &&
        !e.key.startsWith("SYSTEM_") &&
        !CLI_ONLY_KEYS.includes(e.key) &&
        ENV_KEY.test(e.key),
    )
    .map((e) => e.key);
}

/**
 * Generate the app-level env file the api-<id> services load via `env_file:`.
 *
 * Every key in ~/.ixora/.env flows through verbatim EXCEPT `SYSTEM_<ID>_*`
 * keys (per-instance CLI state such as the admin token — a container gets only
 * its own token's hash, set in the compose template), CLI_ONLY_KEYS, and
 * secret references (resolved values must never rest on disk — those keys are
 * delivered via compose interpolation from the CLI's process env instead).
 * Values are written unquoted: docker compose and podman-compose env-file
 * parsers treat that form identically, and compose never interpolates inside
 * an env_file, so `$` in values is safe.
 */
export function writeApiEnvFile(
  envFile: string = ENV_FILE,
  outFile: string = API_ENV_FILE,
): void {
  const passthrough: string[] = [];
  for (const { key, value } of readEnvEntries(envFile)) {
    if (key.startsWith("SYSTEM_") || CLI_ONLY_KEYS.includes(key)) continue;
    if (isRef(value)) continue;
    passthrough.push(`${key}=${value}`);
  }

  const content = `# Auto-generated from .env on every start — do not edit.
# App-level config for api-<id> containers. Change values with
# \`${CLI_NAME} stack config set <KEY> <value>\` and restart.
${passthrough.join("\n")}${passthrough.length > 0 ? "\n" : ""}`;

  ensurePrivateDir(dirname(outFile));
  writePrivateFile(outFile, content);
}
