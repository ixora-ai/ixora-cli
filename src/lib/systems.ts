import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  chmodSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import {
  SYSTEMS_CONFIG,
  type AuthMode,
  type DeploymentMode,
} from "./constants.js";
import { envGet, updateEnvKey } from "./env.js";
import { ENV_FILE } from "./constants.js";
import { generateApiKey, generateEncryptionKey } from "./crypto.js";

export type SystemKind = "managed" | "external" | "workspace";

/** The container port the AgentOS API binds inside a workspace. */
export const DEFAULT_WORKSPACE_PORT = 8000;

/**
 * A `managed` system is an ixora-provisioned docker compose stack — the
 * runtime targets `http://localhost:<port>` where the port is computed from
 * the entry's index among the managed systems.
 */
export interface ManagedSystemConfig {
  id: string;
  name: string;
  kind: "managed";
  /** "full" loads every component; "custom" reads ~/.ixora/profiles/<id>.yaml. */
  mode: DeploymentMode;
  /**
   * "ibmi" uses per-user IBM i auth; absent/"static" bakes creds into the stack.
   * Only present when "ibmi" so existing static configs parse unchanged.
   */
  authMode?: AuthMode;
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
    mode?: DeploymentMode;
    authMode?: AuthMode;
    url?: string;
    workspace?: string;
    port?: number;
  } | null = null;

  const commit = (): void => {
    if (!current?.id) return;
    const kind: SystemKind = current.kind ?? "managed";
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
        kind: "managed",
        mode: current.mode ?? "full",
        // Only carry authMode when "ibmi" — static configs stay byte-identical.
        ...(current.authMode === "ibmi" ? { authMode: "ibmi" as const } : {}),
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

    // `template` is the legacy on-disk alias for `workspace`; accept it on read
    // so existing ixora-systems.yaml files keep loading, normalizing to
    // `workspace`.
    const kindMatch = line.match(
      /^ {4}kind: *'?(managed|external|template|workspace)'?/,
    );
    if (kindMatch) {
      current.kind = (kindMatch[1] === "template"
        ? "workspace"
        : kindMatch[1]) as SystemKind;
      continue;
    }

    const modeMatch = line.match(/^ {4}mode: *'?([^']*)'?/);
    if (modeMatch) {
      const value = modeMatch[1];
      current.mode = value === "custom" ? "custom" : "full";
      continue;
    }

    const authModeMatch = line.match(/^ {4}authMode: *'?([^']*)'?/);
    if (authModeMatch) {
      current.authMode = authModeMatch[1] === "ibmi" ? "ibmi" : "static";
      continue;
    }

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
  return systems.filter(
    (s): s is ManagedSystemConfig => s.kind === "managed",
  );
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
  if (target.kind !== "managed") return -1;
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
  kind?: "managed";
  mode: DeploymentMode;
  /** Defaults to "static". For "ibmi", creds are omitted (added at runtime). */
  authMode?: AuthMode;
  host?: string;
  port?: string;
  user?: string;
  pass?: string;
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
  const idUpper = system.id.toUpperCase().replace(/-/g, "_");
  const escapedName = system.name.replace(/'/g, "'\\''");

  let entry: string;
  if (system.kind === "external") {
    entry = `  - id: ${system.id}\n    name: '${escapedName}'\n    kind: external\n    url: '${system.url.replace(/'/g, "'\\''")}'\n`;
    if (system.key && system.key.length > 0) {
      updateEnvKey(`SYSTEM_${idUpper}_AGENTOS_KEY`, system.key, envFile);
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
      updateEnvKey(`SYSTEM_${idUpper}_AGENTOS_KEY`, system.key, envFile);
    }
  } else {
    // Managed. Auth mode decides whether IBM i creds are stored now.
    const authMode: AuthMode = system.authMode === "ibmi" ? "ibmi" : "static";
    if (authMode === "ibmi") {
      // No IBM i creds at provision time — connections are added at runtime.
      // Mint the two keys once and keep them stable (rotating the encryption
      // key would orphan stored credentials). The single AGENTOS_KEY is both
      // the runtime Bearer and the bootstrap master key for the local user.
      if (!envGet(`SYSTEM_${idUpper}_AUTH_ENCRYPTION_KEY`, envFile)) {
        updateEnvKey(
          `SYSTEM_${idUpper}_AUTH_ENCRYPTION_KEY`,
          generateEncryptionKey(),
          envFile,
        );
      }
      if (!envGet(`SYSTEM_${idUpper}_AGENTOS_KEY`, envFile)) {
        updateEnvKey(
          `SYSTEM_${idUpper}_AGENTOS_KEY`,
          generateApiKey(),
          envFile,
        );
      }
    } else {
      // Static (default). Store IBM i credentials in .env.
      updateEnvKey(`SYSTEM_${idUpper}_HOST`, system.host ?? "", envFile);
      updateEnvKey(`SYSTEM_${idUpper}_PORT`, system.port ?? "", envFile);
      updateEnvKey(`SYSTEM_${idUpper}_USER`, system.user ?? "", envFile);
      updateEnvKey(`SYSTEM_${idUpper}_PASS`, system.pass ?? "", envFile);
    }

    const mode = system.mode === "custom" ? "custom" : "full";
    // Emit authMode only when non-default, mirroring the workspace `port:`
    // pattern — keeps existing static entries byte-identical.
    const authModeLine = authMode === "ibmi" ? "    authMode: ibmi\n" : "";
    entry = `  - id: ${system.id}\n    name: '${escapedName}'\n    kind: managed\n    mode: ${mode}\n${authModeLine}`;
  }

  mkdirSync(dirname(configFile), { recursive: true });

  if (!existsSync(configFile) || systemCount(configFile) === 0) {
    const content = `# yaml-language-server: $schema=
# Ixora Systems Configuration
# Manage with: ixora agentos (list/add/remove/default) · ixora stack system add (managed) · ixora workspace (templates)
# Credentials stored in .env (SYSTEM_<ID>_USER, SYSTEM_<ID>_PASS, SYSTEM_<ID>_AGENTOS_KEY)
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
): void {
  if (!existsSync(configFile)) {
    throw new Error("No systems configured");
  }

  if (!systemIdExists(id, configFile)) {
    throw new Error(`System '${id}' not found`);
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

  // Remove credentials from .env (works for both managed and external —
  // external entries only have SYSTEM_<ID>_AGENTOS_KEY, which this filter
  // covers along with the managed HOST/PORT/USER/PASS quad).
  if (existsSync(envFile)) {
    const idUpper = id.toUpperCase().replace(/-/g, "_");
    const envContent = readFileSync(envFile, "utf-8");
    const filtered = envContent
      .split("\n")
      .filter((line) => !line.startsWith(`SYSTEM_${idUpper}_`))
      .join("\n");
    writeFileSync(envFile, filtered, "utf-8");
    chmodSync(envFile, 0o600);
  }
}

/**
 * Update the `mode:` line for a single system in ixora-systems.yaml without
 * pulling in a YAML library. Mirrors the line-oriented approach used by
 * the rest of this file. Synthesises a missing `mode:` line for older
 * configs that don't yet carry one.
 *
 * Only applies to managed systems; external systems have no mode.
 */
export function setSystemMode(
  systemId: string,
  mode: DeploymentMode,
  configFile: string = SYSTEMS_CONFIG,
): void {
  if (!existsSync(configFile)) {
    throw new Error(`No systems config at ${configFile}`);
  }
  const lines = readFileSync(configFile, "utf-8").split("\n");
  const out: string[] = [];
  let inTarget = false;
  let wroteMode = false;
  for (const line of lines) {
    const idMatch = line.match(/^ {2}- id: (.+)$/);
    if (idMatch) {
      // Leaving a system block without writing a mode line — synthesise one.
      if (inTarget && !wroteMode) out.push(`    mode: ${mode}`);
      inTarget = idMatch[1] === systemId;
      wroteMode = false;
      out.push(line);
      continue;
    }
    if (inTarget && /^ {4}mode: /.test(line)) {
      out.push(`    mode: ${mode}`);
      wroteMode = true;
      continue;
    }
    out.push(line);
  }
  if (inTarget && !wroteMode) out.push(`    mode: ${mode}`);
  writeFileSync(configFile, out.join("\n"), "utf-8");
  chmodSync(configFile, 0o600);
}
