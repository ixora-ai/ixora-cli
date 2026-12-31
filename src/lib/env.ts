import { readFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { ENV_FILE } from "./constants.js";
import { isRef, resolveRef } from "./secrets.js";
import { ensurePrivateDir, writePrivateFile } from "./private-file.js";

// The CLI's own settings file (~/.ixora/.env): each instance's credential
// (SYSTEM_<ID>_AGENTOS_KEY) and the default instance (IXORA_DEFAULT_INSTANCE).

/** `.env` holds one line per key and is read line by line, so a value cannot span lines. */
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
      // Strip surrounding quotes (matched pairs only), and undo sqEscape
      if (val.startsWith("'") && val.endsWith("'")) {
        val = val.slice(1, -1).replaceAll("'\\''", "'");
      } else if (val.startsWith('"') && val.endsWith('"')) {
        val = val.slice(1, -1);
      }
      return val;
    }
  }
  return "";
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

export function removeEnvKey(
  key: string,
  envFile: string = ENV_FILE,
): void {
  if (!existsSync(envFile)) return;
  const content = readFileSync(envFile, "utf-8");
  const lines = content.split("\n").filter((line) => !line.startsWith(`${key}=`));
  writePrivateFile(envFile, lines.join("\n"));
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
