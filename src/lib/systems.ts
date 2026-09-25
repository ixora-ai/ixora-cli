import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  chmodSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { CLI_NAME, SYSTEMS_CONFIG } from "./constants.js";
import { readEnvEntries, updateEnvKey } from "./env.js";
import { ENV_FILE } from "./constants.js";
import { isRef, keyringDelete, parseRef } from "./secrets.js";
import { adminTokenKey } from "./stack-keys.js";

export type SystemKind = "stack" | "external" | "workspace";

/** The container port the AgentOS API binds inside a workspace. */
export const DEFAULT_WORKSPACE_PORT = 8000;

/**
 * A `stack` instance is an ixora-provisioned docker compose stack — the
 * runtime targets `http://localhost:<port>` where the port is computed from
 * the entry's index among the stack instances. (On disk the legacy value
 * `managed` is still accepted and normalized to `stack` on read.)
 */
export interface ManagedSystemConfig {
  id: string;
  name: string;
  kind: "stack";
}

/**
 * An `external` system is any AgentOS-compatible endpoint ixora does NOT
 * lifecycle-manage — typically another locally-running AgentOS instance on
 * `http://localhost:<other-port>`, but the URL can be remote.
 */
export interface ExternalSystemConfig {
  id: string;
  name: string;
  kind: "external";
  url: string;
}

/**
 * A `workspace` system is a cloned AgentOS workspace (`ixora workspace create`) that
 * ixora lifecycle-manages via the workspace's own docker compose. Unlike
 * `external` it stores a workspace path, not a URL: the URL and running-state
 * are derived live from the workspace compose (name-independently), so a
 * stopped workspace is correctly reported as "not running".
 */
export interface WorkspaceSystemConfig {
  id: string;
  name: string;
  kind: "workspace";
  /** Absolute path to the cloned workspace root. */
  workspace: string;
  /** AgentOS container port to match when discovering the host port. */
  port?: number;
}

export type SystemConfig =
  | ManagedSystemConfig
  | ExternalSystemConfig
  | WorkspaceSystemConfig;

export function readSystems(
  configFile: string = SYSTEMS_CONFIG,
): SystemConfig[] {
  if (!existsSync(configFile)) return [];

  const content = readFileSync(configFile, "utf-8");
  const systems: SystemConfig[] = [];
  let current: {
    id?: string;
    name?: string;
    kind?: SystemKind;
    url?: string;
    workspace?: string;
    port?: number;
  } | null = null;

  const commit = (): void => {
    if (!current?.id) return;
    const kind: SystemKind = current.kind ?? "stack";
    if (kind === "external") {
      // Skip malformed external entries (no URL) rather than crashing.
      if (!current.url) return;
      systems.push({
        id: current.id,
        name: current.name ?? current.id,
        kind: "external",
        url: current.url,
      });
    } else if (kind === "workspace") {
      // Skip malformed workspace entries (no workspace) rather than crashing.
      if (!current.workspace) return;
      systems.push({
        id: current.id,
        name: current.name ?? current.id,
        kind: "workspace",
        workspace: current.workspace,
        ...(current.port != null ? { port: current.port } : {}),
      });
    } else {
      systems.push({
        id: current.id,
        name: current.name ?? current.id,
        kind: "stack",
      });
    }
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

    // Legacy on-disk aliases accepted on read so existing ixora-systems.yaml
    // files keep loading: `template` → `workspace`, `managed` → `stack`.
    const kindMatch = line.match(
      /^ {4}kind: *'?(managed|stack|external|template|workspace)'?/,
    );
    if (kindMatch) {
      const raw = kindMatch[1];
      current.kind = (raw === "template"
        ? "workspace"
        : raw === "managed"
          ? "stack"
          : raw) as SystemKind;
      continue;
    }

    // A stale `mode:` line from a pre-pack install is ignored (no match here).
    const urlMatch = line.match(/^ {4}url: *'?([^']*)'?/);
    if (urlMatch) {
      current.url = urlMatch[1];
      continue;
    }

    const wsMatch = line.match(/^ {4}workspace: *'?([^']*)'?/);
    if (wsMatch) {
      current.workspace = wsMatch[1];
      continue;
    }

    const portMatch = line.match(/^ {4}port: *'?(\d+)'?/);
    if (portMatch) {
      current.port = Number(portMatch[1]);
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

export function totalSystemCount(
  envFile: string = ENV_FILE,
  configFile: string = SYSTEMS_CONFIG,
): number {
  return readSystems(configFile).length;
}

/**
 * Filter to ixora-managed entries only. Used by the resolver and the
 * compose-file generator so external entries don't consume port slots.
 */
export function getManagedSystems(
  systems: SystemConfig[],
): ManagedSystemConfig[] {
  return systems.filter((s): s is ManagedSystemConfig => s.kind === "stack");
}

/**
 * Position of `target` in the managed-only subset. Returns -1 if `target`
 * is not a managed system. The resolver and `multi-compose.ts` both call
 * this so external entries can be inserted anywhere in the YAML without
 * shifting managed port assignments.
 */
export function indexAmongManaged(
  systems: SystemConfig[],
  target: SystemConfig,
): number {
  if (target.kind !== "stack") return -1;
  return getManagedSystems(systems).findIndex((s) => s.id === target.id);
}

/** Filter to workspace (cloned-workspace) entries only. */
export function getWorkspaceSystems(
  systems: SystemConfig[],
): WorkspaceSystemConfig[] {
  return systems.filter(
    (s): s is WorkspaceSystemConfig => s.kind === "workspace",
  );
}

/**
 * Find the workspace system whose workspace path matches `workspace` (compared
 * after `resolve()` on both sides, so trailing slashes / relative inputs match).
 * Used by `workspace delete` to drop the right entry without a stored back-reference.
 */
export function findWorkspaceSystem(
  workspace: string,
  configFile: string = SYSTEMS_CONFIG,
): WorkspaceSystemConfig | undefined {
  const target = resolve(workspace);
  return getWorkspaceSystems(readSystems(configFile)).find(
    (s) => resolve(s.workspace) === target,
  );
}

export type AddManagedSystemInput = {
  id: string;
  name: string;
  kind?: "stack";
};

export type AddExternalSystemInput = {
  id: string;
  name: string;
  kind: "external";
  url: string;
  key?: string;
};

export type AddWorkspaceSystemInput = {
  id: string;
  name: string;
  kind: "workspace";
  workspace: string;
  port?: number;
  key?: string;
};

export type AddSystemInput =
  | AddManagedSystemInput
  | AddExternalSystemInput
  | AddWorkspaceSystemInput;

export function addSystem(
  system: AddSystemInput,
  envFile: string = ENV_FILE,
  configFile: string = SYSTEMS_CONFIG,
): void {
  const escapedName = system.name.replace(/'/g, "'\\''");

  let entry: string;
  if (system.kind === "external") {
    entry = `  - id: ${system.id}\n    name: '${escapedName}'\n    kind: external\n    url: '${system.url.replace(/'/g, "'\\''")}'\n`;
    if (system.key && system.key.length > 0) {
      updateEnvKey(adminTokenKey(system.id), system.key, envFile);
    }
  } else if (system.kind === "workspace") {
    // Anchored to a workspace path (single-quoted YAML scalar; internal
    // quotes doubled per YAML — registration rejects quoted paths anyway).
    // The `port:` line is emitted only when it differs from the default so
    // the common entry stays clean.
    const escapedWs = system.workspace.replace(/'/g, "''");
    const portLine =
      system.port != null && system.port !== DEFAULT_WORKSPACE_PORT
        ? `    port: ${system.port}\n`
        : "";
    entry = `  - id: ${system.id}\n    name: '${escapedName}'\n    kind: workspace\n    workspace: '${escapedWs}'\n${portLine}`;
    if (system.key && system.key.length > 0) {
      updateEnvKey(adminTokenKey(system.id), system.key, envFile);
    }
  } else {
    // Stack instance (default). Its admin token is generated on first start
    // (writeComposeFile); IBM i sign-ons live on the instance, not here.
    entry = `  - id: ${system.id}\n    name: '${escapedName}'\n    kind: stack\n`;
  }

  mkdirSync(dirname(configFile), { recursive: true });

  if (!existsSync(configFile) || systemCount(configFile) === 0) {
    const content = `# yaml-language-server: $schema=
# Ixora Systems Configuration
# Manage with: ixora instances (list/add/remove/default) · ${CLI_NAME} stack add (stack) · ixora workspace (templates)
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

  if (!systemIdExists(id, configFile)) {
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
  // .env key, for every kind) by exact name, unless `keepKey` (the entry is
  // being replaced): a SYSTEM_<ID>_ prefix would also match instance
  // `<id>-x`'s key. A ref value also gets its OS-keyring entry deleted —
  // checked before filtering so the ref is still readable.
  if (!keepKey && existsSync(envFile)) {
    const key = adminTokenKey(id);
    for (const entry of readEnvEntries(envFile)) {
      if (entry.key === key && isRef(entry.value)) {
        try {
          keyringDelete(parseRef(entry.value).path);
        } catch {
          // Malformed ref — nothing to delete.
        }
      }
    }
    const envContent = readFileSync(envFile, "utf-8");
    const filtered = envContent
      .split("\n")
      .filter((line) => !line.startsWith(`${key}=`))
      .join("\n");
    writeFileSync(envFile, filtered, "utf-8");
    chmodSync(envFile, 0o600);
  }
}

