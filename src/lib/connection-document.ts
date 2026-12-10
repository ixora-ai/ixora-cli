/**
 * A connection's source document on the client side: the server's view of a
 * stored connection, the document that `connections add` and `update` build
 * from flags or read from a file, and the values of the `${NAME}` references
 * it carries.
 *
 * The CLI never prints a secret value. It reads each one from the
 * environment (or a `ref+…` reference the environment names), else from a
 * masked prompt, and sends it only in the request's `secrets`.
 */
import { readFileSync } from "node:fs";
import { InvalidArgumentError } from "commander";
import { parse } from "yaml";
import { promptSecret } from "./agentos-admin.js";
import { isRef, resolveRef } from "./secrets.js";

// ---------------------------------------------------------------------------
// Server shapes (ixora PLAN.md section 4.1)
// ---------------------------------------------------------------------------

/** What an IBM i reported at the last sign-on. */
export interface IbmiProfile {
  system_name: string | null;
  release: string | null;
  special_authorities: string[];
  group_profile: string | null;
}

/** A stored connection as `/connections` returns it; never a secret value. */
export interface ConnectionView {
  id: string;
  name: string;
  type: string;
  scope: "personal" | "instance";
  owner: string;
  /** Set on a connection an ixora/v3 agent's inline source owns. */
  agent: { id: string; source: string } | null;
  access: "read_only" | "read_write";
  /** The source document; `${NAME}` references stay text, other people's literal credentials read `***`. */
  document: Record<string, unknown>;
  /** The names the document references. */
  secrets: string[];
  ibmi: IbmiProfile | null;
  /** Agents whose sources use the connection, among those the caller may read. */
  used_by: string[];
  credential_version: number;
  created_at: string;
  updated_at: string;
  last_checked_at: string | null;
  last_used_at: string | null;
}

/** `POST /connections`: what checking the document reported, such as a type whose read_only is not enforced. */
export interface AddedView extends ConnectionView {
  warnings?: string[];
}

/** `PATCH /connections/{ref}`. */
export interface UpdatedView extends ConnectionView {
  replaced: { agents: string[]; processes: number; agents_kept_narrow: string[] };
  /** What checking a sent document reported; empty when only secrets change. */
  warnings?: string[];
}

/** `POST /connections/{ref}/check`. */
export interface CheckResult {
  ok: boolean;
  type: string;
  checked_at: string | null;
  ibmi: IbmiProfile | null;
}

export const IBMI = "ibmi";
export const SQLITE = "sqlite";
/** The reference a document built from flags uses for its password. */
export const PASSWORD = "PASSWORD";
export const DEFAULT_IBMI_PORT = 8076;

/** The keys that name where a source is, in the order `connectionTarget` reads them. */
const ENDPOINT_KEYS = ["host", "uri", "url", "connectionString", "baseUrl", "base_url"];

/** The server key of a `key=value` connection string (ADO `Server=`, libpq `host=`, an Oracle descriptor's `(HOST=`, Azure `Endpoint=`) and its value. */
const SERVER_PART = /(?:^|[;\s(])\s*(?:server|data source|host|hostname|hostaddr|addr|address|endpoint)\s*=\s*([^;\s()]+)/i;

const URL_SCHEME = /^([a-z][a-z0-9+.-]*):\/\//i;
/** A host as a TARGET may show it: a `${NAME}`, a hostname or IPv4 address, or a bracketed IPv6 address, with an optional port. */
const HOST = /^(?:\$\{[A-Z][A-Z0-9_]*\}|[A-Za-z0-9_][A-Za-z0-9_.-]*|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;
/** A connection string's server value: a host, optionally after `tcp:` and with a `,port` (SQL Server). */
const SERVER = /^(?:tcp:)?(?:[A-Za-z0-9_][A-Za-z0-9_.-]*|\[[0-9A-Fa-f:.]+\])(?:[:,]\d{1,5})?$/;
/** A path whose segments hold only unreserved characters. */
const PATH = /^(?:\/[A-Za-z0-9._~%-]*)*$/;

/**
 * A URL as a TARGET shows it: `scheme://user@host[:port][/path]`, with a
 * `${NAME}` password kept as written, built only from the parts this parser
 * extracts. The user info ends at the last `@`; when the user holds any of
 * `:/?#@`, a password holds any of `/?#@`, or the host fails `HOST`, the
 * split is ambiguous and the result is `scheme://…`. A path that fails
 * `PATH` is left out, and nothing after a `?`, `#` or `;` is shown.
 */
function printableUrl(value: string, scheme: string): string {
  const rest = value.slice(scheme.length + 3);
  const fallback = `${scheme}://…`;
  const at = rest.lastIndexOf("@");
  const server = rest.slice(at + 1);
  const hostEnd = server.search(/[/?#;]/);
  const host = hostEnd < 0 ? server : server.slice(0, hostEnd);
  if (!HOST.test(host)) return fallback;
  let userinfo = "";
  if (at >= 0) {
    const info = rest.slice(0, at);
    const colon = info.indexOf(":");
    const user = colon < 0 ? info : info.slice(0, colon);
    const password = colon < 0 ? "" : info.slice(colon + 1);
    if (/[:/?#@]/.test(user) || /[/?#@]/.test(password)) return fallback;
    if (user) userinfo = WHOLE_REF.test(password) ? `${user}:${password}@` : `${user}@`;
  }
  const tail = hostEnd < 0 ? "" : server.slice(hostEnd);
  const pathEnd = tail.search(/[?#;]/);
  const path = pathEnd < 0 ? tail : tail.slice(0, pathEnd);
  return `${scheme}://${userinfo}${host}${PATH.test(path) ? path : ""}`;
}

/**
 * The part of an endpoint that is safe to print, or null when the value does
 * not parse strictly. A URL goes through `printableUrl`. Text with a `=` in it
 * is a connection string and shows only its server value, as a URL or a
 * `SERVER`; one with a quote or a brace shows nothing, because a quoted value
 * can hide a `host=` inside a password. Any other text shows when it is a
 * `HOST` with an optional `PATH`.
 */
function printableEndpoint(endpoint: string): string | null {
  const scheme = URL_SCHEME.exec(endpoint);
  if (scheme) return printableUrl(endpoint, scheme[1] as string);
  if (endpoint.includes("=")) {
    if (/['"{]/.test(endpoint)) return null;
    const server = SERVER_PART.exec(endpoint)?.[1];
    if (!server) return null;
    const url = URL_SCHEME.exec(server);
    if (url) return printableUrl(server, url[1] as string);
    return SERVER.test(server) ? server : null;
  }
  const slash = endpoint.indexOf("/");
  const host = slash < 0 ? endpoint : endpoint.slice(0, slash);
  const path = slash < 0 ? "" : endpoint.slice(slash);
  return HOST.test(host) && PATH.test(path) ? endpoint : null;
}

/**
 * `user@endpoint/database` from whichever of these keys a document has:
 * `user` or `username`; the first of the endpoint keys, `addresses[0]` or
 * `hosts[0]`, else `project` with `/instance` when present; then
 * `/database`. The endpoint shows only what `printableEndpoint` builds, and
 * `(<field> not shown)` when the field's value does not parse as a host.
 * `USER@host` for ibmi, the file for sqlite.
 */
export function connectionTarget(conn: Pick<ConnectionView, "type" | "document">): string {
  const doc = conn.document;
  const text = (value: unknown): string => (typeof value === "string" || typeof value === "number" ? String(value) : "");
  if (conn.type === SQLITE) return text(doc.database);
  const user = text(doc.user) || text(doc.username);
  const first = (key: string): string => (Array.isArray(doc[key]) ? text((doc[key] as unknown[])[0]) : "");
  const fields: [string, string][] = [
    ...ENDPOINT_KEYS.map((key): [string, string] => [key, text(doc[key])]),
    ["addresses[0]", first("addresses")],
    ["hosts[0]", first("hosts")],
    ["project", [text(doc.project), text(doc.instance)].filter(Boolean).join("/")],
  ];
  const [field, value] = fields.find(([, v]) => v) ?? ["", ""];
  const endpoint = value ? (printableEndpoint(value) ?? `(${field} not shown)`) : "";
  const at = user && endpoint ? `${user}@${endpoint}` : endpoint || user;
  if (conn.type === IBMI) return at;
  const database = text(doc.database);
  return database ? `${at}/${database}` : at;
}

// ---------------------------------------------------------------------------
// References and their values
// ---------------------------------------------------------------------------

const SECRET_REF = /\$\{([A-Z][A-Z0-9_]*)\}/g;

/** The `${NAME}`s a document references, in order of first use. */
export function documentReferences(doc: unknown): string[] {
  const names: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      for (const match of value.matchAll(SECRET_REF)) {
        const name = match[1] as string;
        if (!names.includes(name)) names.push(name);
      }
    } else if (Array.isArray(value)) {
      for (const item of value) walk(item);
    } else if (value !== null && typeof value === "object") {
      for (const item of Object.values(value)) walk(item);
    }
  };
  walk(doc);
  return names;
}

export interface SecretIO {
  env: NodeJS.ProcessEnv;
  /** A terminal to ask on. */
  interactive: boolean;
  prompt: (message: string) => Promise<string>;
}

export const defaultSecretIO = (): SecretIO => ({
  env: process.env,
  interactive: Boolean(process.stdin.isTTY),
  prompt: promptSecret,
});

/**
 * The value of each name: from the environment (a `ref+keyring://` or
 * `ref+cmd://` value is resolved), else a masked prompt on a terminal. An
 * empty value counts as unset. Without a terminal, every missing name is
 * listed in one error before anything is sent. `label` says where a name is
 * used (`source shop`), `ask` how to get a terminal, `fail` builds the
 * caller's error.
 */
export async function resolveNamedSecrets(
  names: Iterable<string>,
  opts: {
    io?: SecretIO;
    label: (name: string) => string;
    ask: string;
    fail: (message: string) => Error;
  },
): Promise<Record<string, string>> {
  const io = opts.io ?? defaultSecretIO();
  const values: Record<string, string> = {};
  const missing: string[] = [];
  for (const name of names) {
    const raw = io.env[name];
    if (!raw) {
      missing.push(name);
      continue;
    }
    if (isRef(raw)) {
      try {
        values[name] = resolveRef(raw);
      } catch (err) {
        throw opts.fail(`Could not resolve ${name} from its ref: ${(err as Error).message}`);
      }
    } else {
      values[name] = raw;
    }
    if (!values[name]) throw opts.fail(`${name} resolved to an empty value.`);
  }
  if (missing.length === 0) return values;
  if (!io.interactive) {
    const one = missing.length === 1;
    throw opts.fail(
      [
        `No value for ${one ? "this reference" : "these references"}; export ${one ? "it" : "them"}, or ${opts.ask}:`,
        ...missing.map((name) => `  ${name} (${opts.label(name)})`),
      ].join("\n"),
    );
  }
  for (const name of missing) values[name] = await io.prompt(`${name} (${opts.label(name)}):`);
  return values;
}

// ---------------------------------------------------------------------------
// Documents from flags and files
// ---------------------------------------------------------------------------

/** `--set key=value` / `--option key=value`, repeatable → `{key: value}`. */
export function collectPair(value: string, previous: Record<string, string> = {}): Record<string, string> {
  const eq = value.indexOf("=");
  const key = eq > 0 ? value.slice(0, eq).trim() : "";
  if (!key) throw new InvalidArgumentError("Expected key=value.");
  return { ...previous, [key]: value.slice(eq + 1).trim() };
}

/** A `--set` value as the document holds it: the JSON value it parses as (a number, boolean, null, list or mapping), else the text. */
function setValue(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

const WHOLE_REF = /^\$\{[A-Z][A-Z0-9_]*\}$/;
const HAS_REF = /\$\{[A-Z][A-Z0-9_]*\}/;

/**
 * Where the password of a URL written as `scheme://user:password@host` sits
 * in `value`, as the platform's `url_password` reads it (the authority ends
 * at the first `/`, `?` or `#`, the user info at its last `@`); null when it
 * has none.
 */
export function urlPassword(value: string): { password: string; start: number; end: number } | null {
  const scheme = value.indexOf("://");
  if (scheme < 0) return null;
  const from = scheme + 3;
  const rest = value.slice(from);
  const stop = rest.search(/[/?#]/);
  const authority = stop < 0 ? rest : rest.slice(0, stop);
  const at = authority.lastIndexOf("@");
  if (at < 0) return null;
  const colon = authority.slice(0, at).indexOf(":");
  if (colon < 0 || colon + 1 === at) return null;
  return { password: authority.slice(colon + 1, at), start: from + colon, end: from + at };
}

/**
 * Whether a document key holds a credential by its name, the rule of
 * `credential_key` in the platform's app/manifest/v3.py: a password, secret,
 * token, credential, private key, API key, authorization, auth header or
 * cookie. The platform also counts every key under `headers`; the CLI does
 * not, so `Accept: application/json` stays writable.
 */
function credentialKey(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    lower.endsWith("key") ||
    lower.endsWith("auth") ||
    ["pass", "pwd", "secret", "token", "credential", "private", "authorization", "cookie"].some((word) =>
      lower.includes(word),
    )
  );
}

/**
 * The path of the first literal credential in a `--set` value: a number or a
 * non-empty text at a credential key without a `${NAME}`, or a URL whose
 * password is not one. As the platform's `credential_text` reads it, a
 * number counts as its text, and a boolean or the text `true` or `false` in
 * any case, around any whitespace, is never a credential.
 */
function literalCredential(value: unknown, path: string, key: string | null): string | null {
  if (typeof value === "number") return key !== null && credentialKey(key) ? path : null;
  if (typeof value === "string") {
    const flag = ["true", "false"].includes(value.trim().toLowerCase());
    if (key !== null && credentialKey(key) && value !== "" && !flag && !HAS_REF.test(value)) return path;
    const url = urlPassword(value);
    return url && !WHOLE_REF.test(url.password) ? path : null;
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = literalCredential(item, `${path}[${index}]`, null);
      if (found) return found;
    }
  } else if (value !== null && typeof value === "object") {
    for (const [name, item] of Object.entries(value)) {
      const found = literalCredential(item, `${path}.${name}`, name);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Apply `--set` pairs to a document. Each value is parsed first (a boolean,
 * or the text `true` or `false`, is never a credential here). A text or a number at a credential key, at
 * any depth, takes only a `${NAME}` reference, and a URL's password must be
 * one; a literal is refused by its path without being echoed. The instance
 * itself refuses only a literal `password` and stores any other literal
 * credential with a warning; the CLI refuses them because a flag's value
 * stays in the shell's history.
 */
export function withSet(doc: Record<string, unknown>, set: Record<string, string> = {}): Record<string, unknown> {
  const out = { ...doc };
  for (const [key, raw] of Object.entries(set)) {
    const value = setValue(raw);
    const path = literalCredential(value, key, key);
    if (path !== null) {
      const where = path === key ? `such as --set ${key}='\${NAME}'` : `at ${path} inside the --set ${key} value, such as '\${NAME}'`;
      throw new DocumentError(
        `--set ${path} holds a credential as literal text. Write it as a reference, ${where} with NAME exported or typed at the masked prompt, or \${${PASSWORD}} with --password-stdin; a key that is not a secret goes in a document passed with -f.`,
      );
    }
    out[key] = value;
  }
  return out;
}

export interface DocumentFlags {
  type: string;
  host?: string;
  port?: number;
  user?: string;
  database?: string;
  url?: string;
  access?: string;
  set?: Record<string, string>;
  option?: Record<string, string>;
  /** `--password-stdin`: the user supplies `${PASSWORD}`. */
  passwordStdin?: boolean;
}

export class DocumentError extends Error {}

/** `--database-url postgres://user@host:port/database` → its parts; a URL with a password, a query string or a fragment is refused. */
export function splitUrl(url: string): { host?: string; port?: number; user?: string; database?: string } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new DocumentError("--database-url must be a URL such as postgres://user@host:5432/database.");
  }
  if (parsed.password) throw new DocumentError("The URL carries a password. Remove it and pass --password-stdin.");
  // A query string (sslmode, a password) or a fragment would be dropped.
  if (/[?#]/.test(url)) {
    throw new DocumentError("--database-url takes user@host:port/database; pass other keys with --set.");
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  return {
    ...(parsed.hostname ? { host: parsed.hostname } : {}),
    ...(parsed.port ? { port: Number(parsed.port) } : {}),
    ...(parsed.username ? { user: decodeURIComponent(parsed.username) } : {}),
    ...(database ? { database } : {}),
  };
}

/**
 * The document `connections add` sends when no file is given. An `ibmi`
 * document has exactly host, port, user, password and options (the
 * fingerprint is added after the certificate is trusted). Every other type
 * is the Toolbox source document with exactly the keys the flags name, plus
 * `password: ${PASSWORD}` when they ask for a login: a user (`--user`, or
 * one in `--database-url`), or `--password-stdin` when no `--set` value
 * references `${PASSWORD}` already. A type that takes a password without a
 * user writes `--set password='${PASSWORD}'`, and a login without a password
 * (an IAM sign-in) writes `--set user=<name>`.
 */
export function documentFromFlags(flags: DocumentFlags): Record<string, unknown> {
  const { type } = flags;
  if (flags.url !== undefined && type !== "postgres" && type !== "mysql") {
    throw new DocumentError("--database-url is for postgres and mysql connections.");
  }
  const fromUrl = flags.url === undefined ? {} : splitUrl(flags.url);
  const host = flags.host ?? fromUrl.host;
  const port = flags.port ?? fromUrl.port;
  const user = flags.user ?? fromUrl.user;
  const database = flags.database ?? fromUrl.database;
  if (type === IBMI) {
    if (flags.database !== undefined || flags.set !== undefined || flags.access !== undefined) {
      throw new DocumentError(
        "An ibmi connection takes --host, --user, --port and --option; set its access with --option access='read only' (or 'read call', 'all').",
      );
    }
    if (!host || !user) throw new DocumentError("An ibmi connection needs --host and --user.");
    return {
      type,
      host,
      port: port ?? DEFAULT_IBMI_PORT,
      user: user.toUpperCase(),
      password: `\${${PASSWORD}}`,
      options: flags.option ?? {},
    };
  }
  if (flags.option !== undefined) throw new DocumentError("--option sets IBM i JDBC options; use --set for this type.");
  if (flags.access !== undefined && flags.access !== "read_only" && flags.access !== "read_write") {
    throw new DocumentError("--access must be read_only or read_write.");
  }
  const doc: Record<string, unknown> = { type };
  if (host !== undefined) doc.host = host;
  if (port !== undefined) doc.port = port;
  if (database !== undefined) doc.database = database;
  if (user !== undefined) doc.user = user;
  const setRefersPassword = Object.values(flags.set ?? {}).some((raw) => raw.includes(`\${${PASSWORD}}`));
  if (user !== undefined || (flags.passwordStdin && !setRefersPassword)) doc.password = `\${${PASSWORD}}`;
  const out = withSet(doc, flags.set);
  if (flags.access !== undefined) out.access = flags.access;
  return out;
}

/** A YAML or JSON source document from a file. */
export function readDocumentFile(path: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    throw new DocumentError(`Cannot read ${path}.`);
  }
  let parsed: unknown;
  try {
    parsed = parse(raw);
  } catch {
    throw new DocumentError(`${path} is not valid YAML or JSON.`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new DocumentError(`${path} must hold one source document (a mapping with a type).`);
  }
  const doc = parsed as Record<string, unknown>;
  if (typeof doc.type !== "string" || !doc.type) throw new DocumentError(`${path}: the document needs a type.`);
  return doc;
}

/** Structural equality of two documents (key order ignored). */
export function sameDocument(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameDocument(v, b[i]));
  }
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return (
    ka.length === kb.length &&
    ka.every((k) => sameDocument((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
  );
}
