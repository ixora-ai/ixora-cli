/**
 * A v3 manifest's database sources on the client side: the `${NAME}` values
 * `agents apply` sends (`bundle.secrets`), the certificate pins of its IBM i
 * sources (`bundle.pins`), and how `agents sources`, `agents get`, the apply
 * report and `agents prebuilt` show sources and tools.
 *
 * The CLI never prints a secret value: it reads it from the environment (or a
 * `ref+…` the environment names), else from a masked prompt, and sends it only
 * on apply.
 */
import type { AgentOSClient } from "@ibm/agentos-sdk";
import { InvalidArgumentError } from "commander";
import { promptSecret } from "./agentos-admin.js";
import {
  IBMI_SOURCE_TYPE,
  ManifestError,
  secretReferences,
  substituteSecrets,
  type AgentManifest,
  type ApplySource,
} from "./agent-manifest.js";
import {
  fingerprintHex,
  parseFingerprint,
  probeCertificate,
  trustCertificate,
} from "./certificates.js";
import { isRef, resolveRef } from "./secrets.js";

const DEFAULT_MAPEPIRE_PORT = 8076;

// ---------------------------------------------------------------------------
// Server shapes (ixora PLAN.md section 4)
// ---------------------------------------------------------------------------

/** `GET /agents/{id}/sources` row; `POST /agents/{id}/sources:check` adds `ok` and `detail`. */
export interface SourceView {
  name: string;
  type: string;
  engine: "toolbox" | "ibmi";
  /** The managed IBM i connection (`<agent>.<source>`); null for a Toolbox source. */
  connection: string | null;
  /** The source document without secret values; `${NAME}` references stay as text. */
  config: Record<string, unknown>;
  /** The `${NAME}`s the source references. */
  secrets: string[];
  /** An ibmi source's managed connection's stored host and port; null when there is none. */
  endpoint?: { host: string; port: number } | null;
  state: "running" | "stopped" | "error" | "bound";
  tools: Array<{ name: string; description?: string }>;
  ok?: boolean;
  detail?: string | null;
}

/** `GET /agents/{id}/runtime` `sources` row. */
export interface RuntimeSource {
  name: string;
  type: string;
  engine: "toolbox" | "ibmi";
  connection: string | null;
  state: string;
}

/** `GET /toolbox/prebuilt` row; `GET /toolbox/prebuilt/{type}` adds `tools` with each tool's description. */
export interface PrebuiltType {
  type: string;
  toolsets: Array<{ name: string; tools: string[] }>;
  default: string;
  tools?: Array<{ name: string; description?: string }>;
}

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

export interface SecretIO {
  env: NodeJS.ProcessEnv;
  /** A terminal to ask on. */
  interactive: boolean;
  prompt: (message: string) => Promise<string>;
}

const defaultIO = (): SecretIO => ({
  env: process.env,
  interactive: Boolean(process.stdin.isTTY),
  prompt: promptSecret,
});

/**
 * The value of every `${NAME}` the manifest's sources reference: from the
 * environment (a `ref+keyring://` or `ref+cmd://` value is resolved), else a
 * masked prompt on a terminal. An empty value counts as unset. Without a
 * terminal, every missing name is listed in one error before anything is
 * sent.
 */
export async function resolveSecrets(
  manifest: AgentManifest,
  io: SecretIO = defaultIO(),
): Promise<Record<string, string>> {
  const refs = secretReferences(manifest);
  const values: Record<string, string> = {};
  const missing: string[] = [];
  for (const name of refs.keys()) {
    const raw = io.env[name];
    if (raw) {
      if (isRef(raw)) {
        try {
          values[name] = resolveRef(raw);
        } catch (err) {
          throw new ManifestError(`Could not resolve ${name} from its ref: ${(err as Error).message}`);
        }
      } else {
        values[name] = raw;
      }
      if (!values[name]) throw new ManifestError(`${name} resolved to an empty value.`);
    } else {
      missing.push(name);
    }
  }
  if (missing.length === 0) return values;
  if (!io.interactive) {
    const lines = missing.map((name) => `  ${name} (source ${(refs.get(name) ?? []).join(", ")})`);
    throw new ManifestError(
      [
        `No value for ${missing.length === 1 ? "this reference" : "these references"}; export ${missing.length === 1 ? "it" : "them"}, or run apply in a terminal to be asked:`,
        ...lines,
      ].join("\n"),
    );
  }
  for (const name of missing) {
    values[name] = await io.prompt(`${name} (source ${(refs.get(name) ?? []).join(", ")}):`);
  }
  return values;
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
 * The pin (`sha256:<hex>`) of each `type: ibmi` source, in this order:
 *
 * 1. The manifest's `fingerprint:` is the pin; nothing is probed.
 * 2. When the agent's managed connection for the source already points at
 *    the same host and port (its `endpoint` in `GET /agents/{id}/sources`),
 *    nothing is probed:
 *    without `--trust` no pin is sent and the server keeps the stored one;
 *    with `--trust <source>=…` that fingerprint is sent, and the server signs
 *    on through it when it differs from the stored one.
 * 3. With `--trust` on a new or moved source, the certificate is probed and
 *    must match.
 * 4. Otherwise the certificate is probed, shown, and trusted by `--yes` or a
 *    prompt.
 *
 * The host may itself be a `${NAME}` reference, so it is read after `secrets`
 * are resolved and compared with the host the managed connection stores. A
 * source with no stored endpoint counts as moved and is probed.
 */
export async function resolvePins(
  client: AgentOSClient,
  manifest: AgentManifest,
  secrets: Record<string, string>,
  opts: PinOptions = {},
): Promise<Record<string, string>> {
  const ibmi = Object.entries(manifest.sources ?? {}).filter(([, doc]) => doc.type === IBMI_SOURCE_TYPE);
  const unknown = Object.keys(opts.trust ?? {}).filter((name) => !ibmi.some(([source]) => source === name));
  if (unknown.length > 0) {
    throw new ManifestError(
      `--trust names ${unknown.map((n) => `'${n}'`).join(", ")}, which ${unknown.length === 1 ? "is not an ibmi source" : "are not ibmi sources"} in this manifest.`,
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
    if (current.some((s) => s.name === name && s.connection && sameEndpoint(s.endpoint, host, port))) {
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

function sameEndpoint(endpoint: SourceView["endpoint"], host: string, port: number): boolean {
  if (!endpoint) return false;
  // Compared as the server compares it (whitespace trimmed, nothing else), so
  // a host the server would treat as moved is probed here.
  return String(endpoint.host ?? "").trim() === host.trim() && Number(endpoint.port ?? DEFAULT_MAPEPIRE_PORT) === port;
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

/** `postgres via Toolbox` / `ibmi`. */
function engineLabel(source: { type: string; engine: string }): string {
  return source.engine === "toolbox" ? `${source.type} via Toolbox` : source.type;
}

/**
 * The apply and diff report's line for one source:
 *
 *   source     shop (postgres via Toolbox) created, 4 tools
 *   source     prod (ibmi) updated, connection sales.prod
 */
export function sourceLine(source: ApplySource): string {
  const what = [`${source.status}`];
  if (source.tools.length > 0) what.push(`${source.tools.length} tool${source.tools.length === 1 ? "" : "s"}`);
  if (source.connection) what.push(`connection ${source.connection}`);
  return `  ${"source".padEnd(9)}  ${source.name} (${engineLabel(source)}) ${what.join(", ")}`;
}

/** The `agents get` sources table. */
export const RUNTIME_SOURCES_TABLE = {
  columns: ["SOURCE", "TYPE", "ENGINE", "CONNECTION", "STATE"],
  keys: ["name", "type", "engine", "connection", "state"],
};

export function runtimeSourceRows(sources: RuntimeSource[]): Array<Record<string, unknown>> {
  return sources.map((s) => ({ ...s, connection: s.connection ?? "-" }));
}

/** `agents sources` rows; `check` adds OK and DETAIL. */
export function sourceRows(sources: SourceView[]): Array<Record<string, unknown>> {
  return sources.map((s) => ({
    name: s.name,
    type: s.type,
    engine: s.engine,
    connection: s.connection ?? "-",
    state: s.state,
    secrets: s.secrets ?? [],
    tools: (s.tools ?? []).map((t) => t.name),
    ok: s.ok === undefined ? undefined : s.ok ? "ok" : "failed",
    detail: s.detail ?? "",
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
