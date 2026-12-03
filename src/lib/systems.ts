import {
  readFileSync,
  writeFileSync,
  existsSync,
  chmodSync,
} from "node:fs";
import { dirname } from "node:path";
import { Document, Scalar, isMap, isScalar, isSeq, parse, parseDocument } from "yaml";
import { CLI_NAME, SYSTEMS_CONFIG, UPGRADE_GUIDE_URL } from "./constants.js";
import { ENV_FILE } from "./constants.js";
import { envGet, removeEnvKey } from "./env.js";
import {
  legacyStackKeys,
  removeInstanceKey,
  removeStoredKey,
  storeInstanceKey,
} from "./instance-keys.js";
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

/** One entry under `systems:` as the file holds it; a 0.x entry has no URL. */
interface SystemEntry {
  id: string;
  name?: string;
  url?: string;
}

function scalarText(value: unknown): string | undefined {
  return value === undefined || value === null ? undefined : String(value);
}

/**
 * Every entry under `systems:`, read as YAML (the file may be edited by
 * hand). Empty when the file is missing or has no entries. Throws when the
 * file is not valid YAML, so a broken file never reads as "no instances".
 */
function readEntries(configFile: string): SystemEntry[] {
  if (!existsSync(configFile)) return [];
  let doc: unknown;
  try {
    doc = parse(readFileSync(configFile, "utf-8"));
  } catch (err) {
    throw new Error(
      `${configFile} is not valid YAML: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`,
    );
  }
  const list = (doc as { systems?: unknown } | null)?.systems;
  if (!Array.isArray(list)) return [];
  return list.flatMap((item): SystemEntry[] => {
    if (item === null || typeof item !== "object") return [];
    const fields = item as Record<string, unknown>;
    const id = scalarText(fields.id);
    if (!id) return [];
    return [{ id, name: scalarText(fields.name), url: scalarText(fields.url) }];
  });
}

/**
 * The configured instances. An entry without a URL (a 0.x `kind: stack` or
 * `kind: workspace` entry) is not an instance the CLI can reach: it is
 * skipped, and `invalidSystemIds` names it. 0.x `kind:`, `mode:`,
 * `workspace:` and `port:` fields are ignored.
 */
export function readSystems(
  configFile: string = SYSTEMS_CONFIG,
): SystemConfig[] {
  return readEntries(configFile).flatMap((entry) =>
    entry.url ? [{ id: entry.id, name: entry.name ?? entry.id, url: entry.url }] : [],
  );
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
  return readEntries(configFile)
    .filter((entry) => !entry.url)
    .map((entry) => entry.id);
}

/**
 * What to tell a user whose file still holds 0.x entries, or null when it
 * holds none: which ids, how to remove them, and the cutover guide.
 */
export function legacyEntriesMessage(configFile: string = SYSTEMS_CONFIG): string | null {
  const ids = invalidSystemIds(configFile);
  if (ids.length === 0) return null;
  const one = ids.length === 1;
  return (
    `${ids.join(", ")} in ${configFile} ${one ? "is a 0.x stack entry" : "are 0.x stack entries"} this CLI cannot use. ` +
    `Remove ${one ? "it" : "them"} with \`${CLI_NAME} instances remove <id>\`, then add the instance by URL with \`${CLI_NAME} instances add\`. ` +
    `See ${UPGRADE_GUIDE_URL}`
  );
}

/** The file as YAML to change; throws when it is not valid YAML. */
function readDocument(configFile: string): Document {
  const content = existsSync(configFile) ? readFileSync(configFile, "utf-8") : "";
  const doc = parseDocument(content.trim() ? content : FILE_HEADER);
  if (doc.errors.length > 0) {
    throw new Error(`${configFile} is not valid YAML: ${doc.errors[0]!.message.split("\n")[0]}`);
  }
  return doc;
}

function writeDocument(doc: Document, configFile: string): void {
  ensurePrivateDir(dirname(configFile));
  writeFileSync(configFile, doc.toString({ lineWidth: 0 }), "utf-8");
  chmodSync(configFile, 0o600);
}

const FILE_HEADER = `# yaml-language-server: $schema=
# Ixora Systems Configuration
# Manage with: ${CLI_NAME} instances (list/add/remove/default)
# AgentOS keys stored in .env (SYSTEM_<ID>_AGENTOS_KEY)
`;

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
  const doc = readDocument(configFile);
  let list = doc.get("systems", true);
  if (list === undefined || list === null || (isScalar(list) && list.value === null)) {
    if (!isMap(doc.contents)) doc.contents = doc.createNode({});
    list = doc.createNode([]);
    doc.set("systems", list);
  }
  if (!isSeq(list)) {
    throw new Error(`${configFile}: \`systems\` must be a list.`);
  }
  // A list emptied by `remove` is written as `[]`: add entries in block style.
  list.flow = false;
  const entry = doc.createNode({ id: system.id, name: system.name, url: system.url });
  for (const field of ["name", "url"]) {
    (entry.get(field, true) as Scalar).type = Scalar.QUOTE_SINGLE;
  }
  list.add(entry);

  if (system.key && system.key.length > 0) {
    storeInstanceKey(system.id, system.key, envFile);
  }
  writeDocument(doc, configFile);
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
  const legacy = invalidSystemIds(configFile).includes(id);
  if (!systemIdExists(id, configFile) && !legacy) {
    const known = readSystems(configFile)
      .map((s) => s.id)
      .join(", ");
    throw new Error(`Instance '${id}' not found. Configured: ${known}`);
  }

  const doc = readDocument(configFile);
  const list = doc.get("systems", true);
  if (isSeq(list)) {
    list.items = list.items.filter((item) => !(isMap(item) && String(item.get("id")) === id));
  }
  writeDocument(doc, configFile);

  // Remove the instance's AgentOS key (SYSTEM_<ID>_AGENTOS_KEY) by exact
  // name, unless `keepKey` (the entry is being replaced): a SYSTEM_<ID>_
  // prefix would also match instance `<id>-x`'s key. A keyring reference
  // also gets its entry deleted. A 0.x entry also leaves its IBM i sign-on
  // keys, removed the same way.
  if (keepKey) return;
  removeInstanceKey(id, envFile);
  if (legacy) {
    for (const key of legacyStackKeys(id)) removeStoredKey(key, envFile);
  }
  for (const key of ["IXORA_DEFAULT_INSTANCE", "IXORA_DEFAULT_SYSTEM"]) {
    if (envGet(key, envFile).trim() === id) removeEnvKey(key, envFile);
  }
}
