import {
  readFileSync,
  writeFileSync,
  existsSync,
  chmodSync,
} from "node:fs";
import { dirname } from "node:path";
import { CLI_NAME, SYSTEMS_CONFIG } from "./constants.js";
import { ENV_FILE } from "./constants.js";
import { removeInstanceKey, storeInstanceKey } from "./instance-keys.js";
import { ensurePrivateDir } from "./private-file.js";

/**
 * One configured AgentOS instance: an id, a display name and its URL. The CLI
 * never starts or stops an instance; a local one runs from the release compose
 * file with Docker or Podman.
 */
export interface SystemConfig {
  id: string;
  name: string;
  url: string;
}

/** Where an instance runs, from its URL host: this machine, or anywhere else. */
export type InstanceLocation = "local" | "remote";

/**
 * `local` when the URL host is this machine (`localhost`, a `*.localhost`
 * name, `127.0.0.0/8` or `::1`), else `remote`. Worked out from the URL each
 * time, never stored. An unparsable URL counts as remote.
 */
export function instanceLocation(url: string): InstanceLocation {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return "remote";
  }
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host === "localhost" || host.endsWith(".localhost")) return "local";
  if (host === "::1") return "local";
  if (/^127(\.\d{1,3}){3}$/.test(host)) return "local";
  return "remote";
}

export function readSystems(
  configFile: string = SYSTEMS_CONFIG,
): SystemConfig[] {
  if (!existsSync(configFile)) return [];

  const content = readFileSync(configFile, "utf-8");
  const systems: SystemConfig[] = [];
  let current: { id?: string; name?: string; url?: string } | null = null;

  // An entry without a URL (a 0.x `kind: stack` or `kind: workspace` entry)
  // is not an instance the CLI can reach: skip it. `invalidSystemIds` names
  // them so `instances list` can say so.
  const commit = (): void => {
    if (!current?.id || !current.url) return;
    systems.push({
      id: current.id,
      name: current.name ?? current.id,
      url: current.url,
    });
  };

  for (const line of content.split("\n")) {
    const idMatch = line.match(/^ {2}- id: (.+)$/);
    if (idMatch) {
      commit();
      current = { id: idMatch[1] };
      continue;
    }

    if (!current) continue;

    const nameMatch = line.match(/^ {4}name: *'?([^']*)'?/);
    if (nameMatch) {
      current.name = nameMatch[1];
      continue;
    }

    // `kind:`, `mode:`, `workspace:` and `port:` lines from 0.x files are
    // ignored (no match here).
    const urlMatch = line.match(/^ {4}url: *'?([^']*)'?/);
    if (urlMatch) {
      current.url = urlMatch[1];
      continue;
    }

  }

  commit();

  return systems;
}

export function systemCount(configFile: string = SYSTEMS_CONFIG): number {
  return readSystems(configFile).length;
}

export function systemIdExists(
  id: string,
  configFile: string = SYSTEMS_CONFIG,
): boolean {
  return readSystems(configFile).some((s) => s.id === id);
}

/**
 * Ids of entries in the file that `readSystems` skips because they have no
 * URL: 0.x `stack` and `workspace` entries. Empty when the file is missing.
 */
export function invalidSystemIds(configFile: string = SYSTEMS_CONFIG): string[] {
  if (!existsSync(configFile)) return [];
  const ids = [...readFileSync(configFile, "utf-8").matchAll(/^ {2}- id: (.+)$/gm)].map(
    (m) => m[1]!,
  );
  const valid = new Set(readSystems(configFile).map((s) => s.id));
  return ids.filter((id) => !valid.has(id));
}

export type AddSystemInput = {
  id: string;
  name: string;
  url: string;
  key?: string;
};

export function addSystem(
  system: AddSystemInput,
  envFile: string = ENV_FILE,
  configFile: string = SYSTEMS_CONFIG,
): void {
  const escapedName = system.name.replace(/'/g, "'\\''");

  const entry = `  - id: ${system.id}\n    name: '${escapedName}'\n    url: '${system.url.replace(/'/g, "'\\''")}'\n`;
  if (system.key && system.key.length > 0) {
    storeInstanceKey(system.id, system.key, envFile);
  }

  ensurePrivateDir(dirname(configFile));

  if (!existsSync(configFile) || systemCount(configFile) === 0) {
    const content = `# yaml-language-server: $schema=
# Ixora Systems Configuration
# Manage with: ${CLI_NAME} instances (list/add/remove/default)
# AgentOS keys stored in .env (SYSTEM_<ID>_AGENTOS_KEY)
systems:
${entry}`;
    writeFileSync(configFile, content, "utf-8");
  } else {
    const existing = readFileSync(configFile, "utf-8");
    // Ensure the existing content ends with a newline before appending — a
    // file left without a trailing newline (hand-edit, or a remove that
    // dropped it) would otherwise concatenate the new entry onto the last line.
    const sep = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
    writeFileSync(configFile, `${existing}${sep}${entry}`, "utf-8");
  }

  chmodSync(configFile, 0o600);
}

export function removeSystem(
  id: string,
  envFile: string = ENV_FILE,
  configFile: string = SYSTEMS_CONFIG,
  { keepKey = false }: { keepKey?: boolean } = {},
): void {
  if (!existsSync(configFile)) {
    throw new Error("No instances configured");
  }

  // An entry `readSystems` skips (no URL) can be removed too: the instance
  // list tells the user to.
  if (!systemIdExists(id, configFile) && !invalidSystemIds(configFile).includes(id)) {
    const known = readSystems(configFile)
      .map((s) => s.id)
      .join(", ");
    throw new Error(`Instance '${id}' not found. Configured: ${known}`);
  }

  const content = readFileSync(configFile, "utf-8");
  const lines = content.split("\n");
  const output: string[] = [];
  let skip = false;

  for (const line of lines) {
    if (line === `  - id: ${id}`) {
      skip = true;
      continue;
    }
    if (line.match(/^ {2}- id: /)) {
      skip = false;
    }
    if (!skip) {
      output.push(line);
    }
  }

  // Preserve a single trailing newline. Removing the LAST entry skips the
  // split's trailing "" element, so join() would leave the file without a
  // terminating newline and the next append would concatenate onto it.
  const rebuilt = output.join("\n");
  writeFileSync(
    configFile,
    rebuilt.endsWith("\n") ? rebuilt : `${rebuilt}\n`,
    "utf-8",
  );
  chmodSync(configFile, 0o600);

  // Remove the instance's AgentOS key (SYSTEM_<ID>_AGENTOS_KEY, its only
  // .env key) by exact name, unless `keepKey` (the entry is
  // being replaced): a SYSTEM_<ID>_ prefix would also match instance
  // `<id>-x`'s key. A keyring reference also gets its entry deleted.
  if (!keepKey) removeInstanceKey(id, envFile);
}

