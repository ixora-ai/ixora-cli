import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Parse a minimal .env file (`KEY=VALUE`, `#` comments, optional quotes) into
 * key/value pairs. Does not expand variables — matching dotenv's `dotenv_values`.
 */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (key === "") continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/**
 * Load `<dotenvDir>/.env` into process.env, then apply any explicit overrides.
 * Port of agno's `load_env`.
 */
export function loadEnv(env?: Record<string, string>, dotenvDir?: string): void {
  if (dotenvDir != null) {
    const dotenvFile = join(dotenvDir, ".env");
    if (existsSync(dotenvFile)) {
      const parsed = parseDotenv(readFileSync(dotenvFile, "utf8"));
      for (const [key, value] of Object.entries(parsed)) {
        if (value != null) process.env[key] = value;
      }
    }
  }
  if (env != null) {
    for (const [key, value] of Object.entries(env)) process.env[key] = value;
  }
}
