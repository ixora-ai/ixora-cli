/**
 * A manifest's database sources on the client side: the `${NAME}` values
 * `agents apply` sends (`bundle.secrets`), the certificate pins of its inline
 * IBM i sources (`bundle.pins`), the `--connection` remap (`bundle.connections`),
 * and how `agents sources`, `agents get`, the apply report and
 * `agents prebuilt` show sources and tools. A source that names a stored
 * connection (`connection: <name>`) needs no value and no pin: the connection
 * holds both.
 *
 * The CLI never prints a secret value: it reads it from the environment (or a
 * `ref+…` the environment names), else from a masked prompt, and sends it only
 * on apply.
 */
import type { AgentOSClient } from "@ibm/agentos-sdk";
import { InvalidArgumentError } from "commander";
import {
  IBMI_SOURCE_TYPE,
  ManifestError,
  secretReferences,
  substituteSecrets,
  type AgentManifest,
  type ApplySource,
  type Lend,
  type SourceConnection,
} from "./agent-manifest.js";
import {
  fingerprintHex,
  parseFingerprint,
  probeCertificate,
  trustCertificate,
} from "./certificates.js";
import { resolveNamedSecrets, type SecretIO } from "./connection-document.js";

const DEFAULT_MAPEPIRE_PORT = 8076;

// ---------------------------------------------------------------------------
// Server shapes (ixora PLAN.md section 4)
// ---------------------------------------------------------------------------

/**
 * `GET /agents/{id}/sources` row, also each `sources` row of the runtime view;
 * `POST /agents/{id}/sources:check` adds `ok` and `detail`.
 */
export interface SourceView {
  name: string;
  type: string;
  engine: "toolbox" | "ibmi";
  /** The access a call runs with: the narrower of the applied access and the connection's current one. */
  access: string | null;
  connection: SourceConnection | null;
  /**
   * The connection's document (`${NAME}` references stay as text, a literal
   * credential is masked); null for a caller who may not read the connection.
   */
  document: Record<string, unknown> | null;
  /** The `${NAME}`s the document references; null with `document`. */
  secrets: string[] | null;
  state: "running" | "stopped" | "draining" | "error" | "ready";
  processes: number;
  tools: Array<{ name: string; description?: string }>;
  error?: string | null;
  ok?: boolean;
  detail?: string | null;
}

/** `GET /toolbox/prebuilt` row; `GET /toolbox/prebuilt/{type}` adds `tools` with each tool's description. */
export interface PrebuiltType {
  type: string;
  toolsets: Array<{ name: string; tools: string[] }>;
  default: string;
  tools?: Array<{ name: string; description?: string }>;
}

// ---------------------------------------------------------------------------
// Named sources and `--connection`
// ---------------------------------------------------------------------------

/** A source that names a stored connection (`{type, connection: <name>}`) rather than carrying a document. */
export function isNamedSource(doc: Record<string, unknown>): boolean {
  return typeof doc.connection === "string";
}

/** `--connection <source>=<name>`, repeatable → `{source: name}` (the bundle's `connections`). */
export function collectConnectionMap(
  value: string,
  previous: Record<string, string> = {},
): Record<string, string> {
  const eq = value.indexOf("=");
  const source = value.slice(0, eq).trim();
  const name = value.slice(eq + 1).trim();
  if (eq <= 0 || !name) {
    throw new InvalidArgumentError("Expected <source>=<connection>, e.g. --connection shop=my_shop.");
  }
  return { ...previous, [source]: name };
}

/**
 * The manifest as the server will compile it after `--connection`: each
 * remapped source becomes `{type, connection: <name>}`, so the CLI asks for
 * no `${NAME}` value and probes no certificate for it. A remap of a source
 * the manifest lacks is refused here, before any value is asked for.
 */
export function remapSources(manifest: AgentManifest, connections: Record<string, string> = {}): AgentManifest {
  const sources = manifest.sources ?? {};
  const unknown = Object.keys(connections).filter((name) => !Object.hasOwn(sources, name));
  if (unknown.length > 0) {
    throw new ManifestError(
      `The manifest has no source ${unknown.join(", ")}. Its sources: ${Object.keys(sources).join(", ") || "none"}.`,
    );
  }
  if (Object.keys(connections).length === 0) return manifest;
  return {
    ...manifest,
    sources: Object.fromEntries(
      Object.entries(sources).map(([name, doc]) => {
        const target = connections[name];
        return [name, target === undefined ? doc : { type: doc.type, connection: target }];
      }),
    ),
  };
}

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

export type { SecretIO } from "./connection-document.js";

/**
 * The value of every `${NAME}` the manifest's inline sources reference: from the
 * environment (a `ref+keyring://` or `ref+cmd://` value is resolved), else a
 * masked prompt on a terminal. An empty value counts as unset. Without a
 * terminal, every missing name is listed in one error before anything is
 * sent.
 */
export async function resolveSecrets(manifest: AgentManifest, io?: SecretIO): Promise<Record<string, string>> {
  const refs = secretReferences(manifest);
  return resolveNamedSecrets(refs.keys(), {
    io,
    label: (name) => `source ${(refs.get(name) ?? []).join(", ")}`,
    ask: "run apply in a terminal to be asked",
    fail: (message) => new ManifestError(message),
  });
}

// ---------------------------------------------------------------------------
// IBM i certificate pins
// ---------------------------------------------------------------------------

/** `--trust <source>=sha256:…`, repeatable → `{source: hex}`. */
export function collectSourceTrust(
  value: string,
  previous: Record<string, string> = {},
): Record<string, string> {
  const eq = value.indexOf("=");
  if (eq <= 0) {
    throw new InvalidArgumentError("Expected <source>=sha256:<fingerprint>, e.g. --trust prod=sha256:ab12….");
  }
  return { ...previous, [value.slice(0, eq).trim()]: parseFingerprint(value.slice(eq + 1)) };
}

export interface PinOptions {
  /** `--trust <source>=…`, as bare hex. */
  trust?: Record<string, string>;
  yes?: boolean;
  interactive?: boolean;
}

/**
 * The pin (`sha256:<hex>`) of each inline `type: ibmi` source (a named one
 * keeps its connection's pin), in this order:
 *
 * 1. The manifest's `fingerprint:` is the pin; nothing is probed.
 * 2. When the source's agent-owned connection already points at the same
 *    host and port (its `document` in `GET /agents/{id}/sources`), nothing is
 *    probed:
 *    without `--trust` no pin is sent and the server keeps the stored one;
 *    with `--trust <source>=…` that fingerprint is sent, and the server signs
 *    on through it when it differs from the stored one.
 * 3. With `--trust` on a new or moved source, the certificate is probed and
 *    must match.
 * 4. Otherwise the certificate is probed, shown, and trusted by `--yes` or a
 *    prompt.
 *
 * The host may itself be a `${NAME}` reference, so it is read after `secrets`
 * are resolved and compared with the host the connection stores. A source
 * whose document the caller cannot read, or that runs on a stored connection
 * today, counts as moved and is probed.
 */
export async function resolvePins(
  client: AgentOSClient,
  manifest: AgentManifest,
  secrets: Record<string, string>,
  opts: PinOptions = {},
): Promise<Record<string, string>> {
  const ibmi = Object.entries(manifest.sources ?? {}).filter(
    ([, doc]) => doc.type === IBMI_SOURCE_TYPE && !isNamedSource(doc),
  );
  const unknown = Object.keys(opts.trust ?? {}).filter((name) => !ibmi.some(([source]) => source === name));
  if (unknown.length > 0) {
    throw new ManifestError(
      `--trust names ${unknown.map((n) => `'${n}'`).join(", ")}, which ${unknown.length === 1 ? "is not an inline ibmi source" : "are not inline ibmi sources"} in this manifest.`,
    );
  }
  if (ibmi.length === 0) return {};
  const pins: Record<string, string> = {};
  let current: SourceView[] | null = null;
  for (const [name, doc] of ibmi) {
    const host = typeof doc.host === "string" ? substituteSecrets(doc.host, secrets).trim() : "";
    const port = Number(
      typeof doc.port === "string" ? substituteSecrets(doc.port, secrets) : (doc.port ?? DEFAULT_MAPEPIRE_PORT),
    );
    if (!host) throw new ManifestError(`Source '${name}' needs a host.`);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new ManifestError(`Source '${name}' has an invalid port.`);
    }
    if (typeof doc.fingerprint === "string") {
      const hex = fingerprintHex(doc.fingerprint);
      if (!/^[0-9a-f]{64}$/.test(hex)) {
        throw new ManifestError(`Source '${name}': fingerprint must be sha256:<64 hex digits>.`);
      }
      pins[name] = `sha256:${hex}`;
      continue;
    }
    const trust = opts.trust?.[name];
    current ??= await currentSources(client, manifest.id ?? "");
    if (current.some((s) => s.name === name && s.connection?.agent_owned && sameEndpoint(s.document, host, port))) {
      if (trust !== undefined) pins[name] = `sha256:${fingerprintHex(trust)}`;
      continue;
    }
    const cert = await probeCertificate(client, host, port);
    await trustCertificate(
      cert,
      host,
      port,
      { trust, yes: opts.yes },
      opts.interactive ?? Boolean(process.stdin.isTTY),
      `--trust ${name}=`,
    );
    pins[name] = `sha256:${fingerprintHex(cert.fingerprint)}`;
  }
  return pins;
}

/** The agent's sources as stored; [] for a new agent or when they cannot be read (then every source is probed). */
async function currentSources(client: AgentOSClient, agentId: string): Promise<SourceView[]> {
  if (!agentId) return [];
  try {
    const rows = await client.request<SourceView[]>("GET", `/agents/${encodeURIComponent(agentId)}/sources`);
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

function sameEndpoint(document: SourceView["document"], host: string, port: number): boolean {
  if (!document) return false;
  // Compared as the server compares it (whitespace trimmed, nothing else), so
  // a host the server would treat as moved is probed here.
  return (
    String(document.host ?? "").trim() === host.trim() && Number(document.port ?? DEFAULT_MAPEPIRE_PORT) === port
  );
}

// ---------------------------------------------------------------------------
// `agents call` parameters
// ---------------------------------------------------------------------------

/** `-p key=value`, repeatable → `{key: raw}` (a repeated key: the last wins). */
export function collectCallParam(
  value: string,
  previous: Record<string, string> = {},
): Record<string, string> {
  const eq = value.indexOf("=");
  if (eq <= 0) throw new InvalidArgumentError("Expected key=value, e.g. -p limit=10.");
  return { ...previous, [value.slice(0, eq)]: value.slice(eq + 1) };
}

/**
 * The `params` of `agents call`: `--params` JSON first, then each `-p`
 * over it. A `-p` value that reads as a JSON number, boolean, null, list or
 * object is sent as that value (Toolbox parameters are typed: `limit=10` is an
 * integer); anything else is a string. Pass `--params` to send a string that
 * looks like a number.
 */
export function callParams(json: string | undefined, pairs: Record<string, string> = {}): Record<string, unknown> {
  let base: Record<string, unknown> = {};
  if (json !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      throw new ManifestError("--params must be a JSON object, e.g. '{\"limit\": 10}'.");
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ManifestError("--params must be a JSON object, e.g. '{\"limit\": 10}'.");
    }
    base = parsed as Record<string, unknown>;
  }
  const typed = Object.fromEntries(
    Object.entries(pairs).map(([key, raw]) => {
      try {
        return [key, JSON.parse(raw) as unknown];
      } catch {
        return [key, raw];
      }
    }),
  );
  return { ...base, ...typed };
}

/** Rows as table cells: nested values as compact JSON. */
export function rowCells(rows: Array<Record<string, unknown>>): { keys: string[]; rows: Array<Record<string, unknown>> } {
  const keys: string[] = [];
  for (const row of rows) for (const key of Object.keys(row)) if (!keys.includes(key)) keys.push(key);
  return {
    keys,
    rows: rows.map((row) =>
      Object.fromEntries(
        keys.map((key) => {
          const value = row[key];
          return [key, value !== null && typeof value === "object" ? JSON.stringify(value) : value];
        }),
      ),
    ),
  };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** `instance`, `personal: devuser`, or `agent` for a source's own (agent-owned) connection. */
function connectionScope(connection: SourceConnection | null): string {
  if (!connection) return "-";
  if (connection.agent_owned) return "agent";
  return connection.scope === "personal" ? `personal: ${connection.owner}` : connection.scope;
}

/** The connection's name; an inline source on a diff has none yet. */
function connectionName(connection: SourceConnection | null): string {
  return connection?.name ?? "(inline)";
}

/** The apply and diff report's sources table. */
export const APPLY_SOURCES_TABLE = {
  columns: ["SOURCE", "TYPE", "CONNECTION", "SCOPE", "ACCESS", "ENFORCED BY", "STATUS"],
  keys: ["name", "type", "connection", "scope", "access", "enforced_by", "status"],
};

export function applySourceRows(sources: ApplySource[]): Array<Record<string, unknown>> {
  return sources.map((s) => ({
    name: s.name,
    type: s.type,
    connection: s.status === "removed" ? "-" : connectionName(s.connection),
    scope: connectionScope(s.connection),
    access: s.access ?? "-",
    enforced_by: s.enforced_by === "statement_gate" ? "statement gate" : s.enforced_by,
    status: s.status,
  }));
}

/**
 * The lines after the apply and diff report's sources table: each lend, then
 * (apply only) for each new source the reminder to keep its login narrow.
 */
export function lendLines(lends: Lend[], agentId: string, mode: "apply" | "diff"): string[] {
  return lends.map((lend) =>
    mode === "diff"
      ? `Would lend your connection ${lend.connection} to everyone who may run ${agentId}.`
      : `Lent your connection ${lend.connection} (source ${lend.source}) to ${lend.runners}.`,
  );
}

export function grantsReminders(sources: ApplySource[]): string[] {
  return sources
    .filter((s) => s.status === "created" && s.connection)
    .map((s) => `Give ${s.connection?.name} only the grants this agent's tools need.`);
}

/** The `agents get` sources table: `agents sources` without the tools. */
export const RUNTIME_SOURCES_TABLE = {
  columns: ["SOURCE", "TYPE", "CONNECTION", "SCOPE", "ACCESS", "STATE"],
  keys: ["name", "type", "connection", "scope", "access", "state"],
};

/**
 * The STATE cell. A Toolbox source is `running`, `draining` (every process of
 * it is finishing the runs that hold it, after an apply or a connection
 * update), `stopped` or `error`; an `ibmi` source `ready` or `error`. While an
 * old process drains beside a new one the server says `running`, so a count
 * above one is shown: `running (2 processes)`.
 */
function sourceState(s: SourceView): string {
  return (s.processes ?? 0) > 1 ? `${s.state} (${s.processes} processes)` : s.state;
}

/** `agents sources` and `agents get` rows; `check` adds OK and DETAIL. */
export function sourceRows(sources: SourceView[]): Array<Record<string, unknown>> {
  return sources.map((s) => ({
    name: s.name,
    type: s.type,
    connection: s.connection?.name ?? "-",
    scope: connectionScope(s.connection),
    access: s.access ?? "-",
    state: sourceState(s),
    tools: (s.tools ?? []).map((t) => t.name),
    ok: s.ok === undefined ? undefined : s.ok ? "ok" : "failed",
    detail: s.detail ?? s.error ?? "",
  }));
}

/** `agents prebuilt` rows: one per source type. */
export function prebuiltRows(types: PrebuiltType[]): Array<Record<string, unknown>> {
  return types.map((t) => ({
    type: t.type,
    default: t.default,
    toolsets: t.toolsets.map((set) => `${set.name} (${set.tools.length})`),
  }));
}

/** `agents prebuilt <type>` rows: one per tool in each toolset, with its description when the answer has it. */
export function prebuiltToolRows(entry: PrebuiltType): Array<Record<string, unknown>> {
  const descriptions = new Map((entry.tools ?? []).map((tool) => [tool.name, tool.description ?? ""]));
  return entry.toolsets.flatMap((set) =>
    set.tools.map((tool) => ({ toolset: set.name, tool, description: descriptions.get(tool) ?? "" })),
  );
}
