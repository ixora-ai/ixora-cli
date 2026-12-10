import { type AgentOSClient, APIError } from "@ibm/agentos-sdk";
import chalk from "chalk";
import { Command, InvalidArgumentError, Option } from "commander";
import { stringify } from "yaml";
import { formatTimestamp, isPromptCancellation, jsonBody, readStdinSecret } from "../lib/agentos-admin.js";
import {
  type CertificateConsent,
  fingerprintHex,
  parseFingerprint,
  probeCertificate,
  trustCertificate,
} from "../lib/certificates.js";
import { connectionChoices } from "../lib/agent-runtime.js";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { CONNECTION_IN_USE_HINT, ConfigError, handleError, sanitizeServerMessage } from "../lib/agentos-errors.js";
import { parsePositiveInt } from "../lib/agentos-options.js";
import { canPick, confirmAction, needArgument, pickOne } from "../lib/agentos-pick.js";
import {
  type CheckResult,
  type ConnectionView,
  type IbmiProfile,
  type UpdatedView,
  collectPair,
  connectionTarget,
  DEFAULT_IBMI_PORT,
  DocumentError,
  documentFromFlags,
  documentReferences,
  IBMI,
  PASSWORD,
  readDocumentFile,
  resolveNamedSecrets,
  sameDocument,
  withSet,
} from "../lib/connection-document.js";
import {
  getOutputFormat,
  outputDetail,
  outputList,
  fmt,
  printJson,
  reportMutation,
  writeError,
  writeWarning,
} from "../lib/agentos-output.js";

// `ixora connections` — stored database connections on the instance
// (`/connections`). A connection is a source document of one type (ibmi,
// postgres, mysql, sqlite, or another MCP Toolbox source type) and the
// values of the `${NAME}` references it carries, which the instance keeps in
// its vault. A personal connection is its owner's; an instance connection
// is added and changed by an admin and every member may read and use it. An
// IBM i connection also pins the TLS certificate of the system's Mapepire
// daemon. The CLI never keeps a secret: it goes from the prompt, stdin or
// the environment straight to the instance.

const SCOPES = ["personal", "instance"];
const ACCESS_LEVELS = ["read only", "read call", "all"];

type JsonObject = Record<string, unknown>;

export const connectionsCommand = new Command("connections")
  .description("Manage stored database connections (IBM i, Postgres, MySQL, SQLite, …)")
  .addHelpText(
    "after",
    "\nRead the IBM i as one of these connections: ixora explore -c <name> --help\n",
  );

// ── Option coercers (run at parse time, before any request) ──────────────

/** Mirrors the server's check: no whitespace and none of / ? # @. */
function parseHost(value: string): string {
  const host = value.trim();
  if (!host || /[\s/?#@]/.test(host)) {
    throw new InvalidArgumentError("Must be a host name or address, without spaces or / ? # @.");
  }
  return host;
}

function parsePort(value: string): number {
  const port = parsePositiveInt(value);
  if (port > 65535) throw new InvalidArgumentError("Must be a port number (1-65535).");
  return port;
}

/** `--option key=value` (IBM i JDBC options), repeatable; `access` must be a JDBC access level. */
function collectOption(value: string, previous?: Record<string, string>): Record<string, string> {
  const options = collectPair(value, previous);
  const access = options.access;
  if (access !== undefined && !ACCESS_LEVELS.includes(access)) {
    throw new InvalidArgumentError(`access must be one of: ${ACCESS_LEVELS.map((a) => `'${a}'`).join(", ")}.`);
  }
  return options;
}

function collectKey(value: string, previous: string[] = []): string[] {
  const key = value.trim();
  if (!key) throw new InvalidArgumentError("Must not be empty.");
  return [...previous, key];
}

const scopeOption = () =>
  new Option("--scope <scope>", "Pick the personal or the instance connection when both have the name").choices(SCOPES);

// ── Helpers ───────────────────────────────────────────────────────────────

export function connectionPath(ref: string, suffix = "", scope?: string): string {
  const query = scope ? `?scope=${encodeURIComponent(scope)}` : "";
  return `/connections/${encodeURIComponent(ref)}${suffix}${query}`;
}

export function notFoundContext(cmd: Command, ref: string | undefined) {
  return {
    resource: "Connection",
    identifier: ref,
    listCommand: "ixora connections list",
    ...urlContext(cmd),
  };
}

/** An IBM i's sign-on report, indented under the line that names the connection. */
function ibmiLines(ibmi: IbmiProfile | null): string[] {
  if (!ibmi) return [];
  const release = ibmi.release ? ` (${ibmi.release})` : "";
  return [
    `  System               ${ibmi.system_name ?? "(unknown)"}${release}`,
    `  Special authorities  ${ibmi.special_authorities.length > 0 ? ibmi.special_authorities.join(" ") : "(none)"}`,
    `  Group profile        ${ibmi.group_profile ?? "(none)"}`,
  ];
}

/**
 * The server's 400/422 refusals whose message says what to fix (`error_id`),
 * printed bare rather than as `Invalid request:` / `Validation error:`: a bad
 * document, name or option; a failed IBM i sign-on; a changed certificate.
 * The Toolbox and host refusals print bare through `handleError`.
 */
const REFUSALS: ReadonlySet<string> = new Set(["invalid_connection", "signon_failed", "certificate_mismatch"]);

/** Print a refusal's reason and exit 1; false for any other error. */
function reportRefusal(err: unknown, ref?: string): boolean {
  if (err instanceof DocumentError) {
    writeError(err.message);
    process.exitCode = 1;
    return true;
  }
  if (!(err instanceof APIError) || !REFUSALS.has(err.errorId ?? "")) return false;
  writeError(sanitizeServerMessage(err.message));
  if (ref && err.errorId === "certificate_mismatch") {
    process.stderr.write(
      `  If the new certificate is expected, pin it: ixora connections update ${ref} --trust-new-certificate\n`,
    );
  }
  process.exitCode = 1;
  return true;
}

/** `access=all` lifts the IBM i read-only floor; say so before it is stored. */
function warnIfWritable(doc: JsonObject): void {
  const options = doc.options as Record<string, string> | undefined;
  if (doc.type === IBMI && options?.access === "all") {
    writeWarning(
      "access=all opens writes on this connection: validate_and_run_sql and run_write_tool run without the read-only gate, limited only by the user profile's authority. run_tool still runs only queries.",
    );
  }
}

/**
 * Choose one of the connections the caller may see in a terminal; without
 * one (or with -o json) throw `needArgument` before any request. `filter`
 * narrows the choices.
 */
async function chooseConnection(
  cmd: Command,
  client: AgentOSClient,
  message: string,
  filter: (conn: ConnectionView) => boolean = (conn) => conn.agent === null,
): Promise<ConnectionView> {
  if (!canPick(cmd)) throw needArgument("a connection name", "ixora connections list");
  const conns = (await client.request<ConnectionView[]>("GET", "/connections")).filter(filter);
  const id = await pickOne(message, connectionPicks(conns), { empty: noConnections(cmd) });
  return conns.find((c) => c.id === id) as ConnectionView;
}

/** One choice per connection (name, type, scope, target), with the caller's default marked. */
function connectionPicks(conns: ConnectionView[]): Array<{ name: string; value: string }> {
  return connectionChoices(conns).map((choice, i) =>
    conns[i]?.is_default ? { ...choice, name: `${choice.name}  ${chalk.dim("(default)")}` } : choice,
  );
}

function noConnections(cmd: Command): string {
  return `You have no connections on ${instanceLabel(cmd)}. Add one first: ixora connections add <name> --type <type>`;
}

/**
 * The value of each name in `names`: `--password-stdin` is the value of
 * `${PASSWORD}`; every other name comes from the environment or a masked
 * prompt.
 */
async function secretValues(
  names: string[],
  piped: string | undefined,
  connection: string,
): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  if (piped !== undefined) values[PASSWORD] = piped;
  const rest = names.filter((name) => !(name in values));
  Object.assign(
    values,
    await resolveNamedSecrets(rest, {
      label: () => `connection ${connection}`,
      ask: "run the command in a terminal to be asked",
      fail: (message) => new ConfigError(message),
    }),
  );
  return Object.fromEntries(names.map((name) => [name, values[name] as string]));
}

/** `--password-stdin` sets `${PASSWORD}`; refuse it for a document that does not reference that name. */
function checkPasswordStdin(doc: JsonObject, passwordStdin: boolean | undefined): void {
  if (passwordStdin && !documentReferences(doc).includes(PASSWORD)) {
    throw new ConfigError(
      `--password-stdin sets \${${PASSWORD}}, which this document does not reference. Export each \${NAME} it references instead.`,
    );
  }
}

/** Probe the IBM i's certificate and get the user's trust; returns its `sha256:` pin. */
async function trustedPin(
  client: AgentOSClient,
  doc: JsonObject,
  consent: CertificateConsent,
  interactive: boolean,
): Promise<string> {
  const host = String(doc.host ?? "");
  const port = Number(doc.port ?? DEFAULT_IBMI_PORT);
  const cert = await probeCertificate(client, host, port);
  await trustCertificate(cert, host, port, consent, interactive);
  return cert.fingerprint;
}

// ── Commands ──────────────────────────────────────────────────────────────

interface AddOptions extends CertificateConsent {
  file?: string;
  type?: string;
  host?: string;
  port?: number;
  user?: string;
  database?: string;
  databaseUrl?: string;
  access?: string;
  set?: Record<string, string>;
  option?: Record<string, string>;
  scope: string;
  passwordStdin?: boolean;
}

connectionsCommand
  .command("add")
  .argument("<name>", "Connection name")
  .description(
    "Sign on with a source document and store the connection (an IBM i one pins its TLS certificate)",
  )
  .option("-f, --file <file>", "A YAML or JSON source document of any type")
  .option("--type <type>", "Source type without a file: ibmi, postgres, mysql, sqlite, or another Toolbox type")
  .option("--host <host>", "Database host (an IBM i: the host running the Mapepire daemon)", parseHost)
  .option("--port <port>", "Database port (IBM i default 8076)", parsePort)
  .option("--user <user>", "Database login (an IBM i: the user profile)")
  .option("--database <database>", "Database name (sqlite: the file)")
  // Not --url: that global option names the instance.
  .option("--database-url <url>", "postgres or mysql: user@host:port/database as a URL, without a password")
  .option("--access <access>", "read_only (default) or read_write; IBM i uses --option access=…")
  .option("--set <key=value>", "Any other document key (repeatable)", collectPair)
  .option("--option <key=value>", "IBM i JDBC option, e.g. access='read call' or naming=system (repeatable)", collectOption)
  .addOption(new Option("--scope <scope>", "personal (default) or instance (admins)").choices(SCOPES).default("personal"))
  .option("--password-stdin", "Read the value of ${PASSWORD} from stdin instead of prompting")
  .option(
    "--trust <fingerprint>",
    "IBM i: trust the certificate only if its fingerprint is this sha256:… value (no prompt)",
    parseFingerprint,
  )
  .option("--yes", "IBM i: trust the presented certificate without a prompt")
  .action(async (name: string, _options, cmd: Command) => {
    const opts = cmd.optsWithGlobals<AddOptions>();
    try {
      let doc: JsonObject;
      if (opts.file !== undefined) {
        const flags = ["type", "host", "port", "user", "database", "databaseUrl", "access", "set", "option"].filter(
          (key) => opts[key as keyof AddOptions] !== undefined,
        );
        if (flags.length) {
          const named = flags.map((f) => `--${f.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
          throw new ConfigError(`-f takes the whole document; leave out ${named.join(", ")}.`);
        }
        doc = readDocumentFile(opts.file);
      } else {
        if (opts.type === undefined) throw new ConfigError("Name the source type with --type <type>, or pass a document with -f <file>.");
        doc = documentFromFlags({ ...opts, url: opts.databaseUrl, type: opts.type });
      }
      checkPasswordStdin(doc, opts.passwordStdin);
      const interactive = Boolean(process.stdin.isTTY) && !opts.passwordStdin;
      const piped = opts.passwordStdin ? await readStdinSecret("--password-stdin") : undefined;
      const client = getClient(cmd);
      if (doc.type === IBMI && doc.fingerprint === undefined) {
        doc = { ...doc, fingerprint: await trustedPin(client, doc, opts, interactive) };
      }
      const secrets = await secretValues(documentReferences(doc), piped, name);
      warnIfWritable(doc);
      const conn = await client.request<ConnectionView>(
        "POST",
        "/connections",
        jsonBody({ name, scope: opts.scope, document: doc, secrets }),
      );

      if (getOutputFormat(cmd) !== "table") {
        printJson(conn);
        return;
      }
      const lines = [
        `Added connection ${conn.name} (${conn.type}, ${conn.scope}).`,
        ...ibmiLines(conn.ibmi),
        "Give this login only the grants your agents need.",
      ];
      // An owner's first personal IBM i connection becomes their default.
      if (conn.is_default) lines.push(`Default connection: ${conn.name}`);
      process.stdout.write(`${lines.join("\n")}\n`);
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      if (reportRefusal(err)) return;
      handleError(err, urlContext(cmd));
    }
  });

connectionsCommand
  .command("list")
  .description("List your personal connections and the instance's (--all: every owner's, admin only)")
  .option("--all", "Include every owner's connections, agent-owned ones too (admin only)")
  .option("--type <type>", "Only connections of this type")
  .addOption(new Option("--scope <scope>", "Only personal or only instance connections").choices(SCOPES))
  .action(async (_options, cmd: Command) => {
    try {
      const opts = cmd.optsWithGlobals<{ all?: boolean; type?: string; scope?: string }>();
      const query = new URLSearchParams();
      if (opts.all) query.set("all", "true");
      if (opts.type) query.set("type", opts.type);
      if (opts.scope) query.set("scope", opts.scope);
      const qs = query.toString();
      const conns = await getClient(cmd).request<ConnectionView[]>("GET", `/connections${qs ? `?${qs}` : ""}`);

      const rows =
        getOutputFormat(cmd) === "table"
          ? conns.map((c) => ({
              name: c.agent ? `${c.name} (agent ${c.agent.id})` : c.name,
              type: c.type,
              scope: c.scope,
              owner: c.owner,
              access: c.access,
              target: connectionTarget(c),
              used_by: c.used_by,
              default: c.is_default ? "*" : "",
            }))
          : (conns as unknown as JsonObject[]);
      await outputList(cmd, rows, {
        columns: ["NAME", "TYPE", "SCOPE", "OWNER", "ACCESS", "TARGET", "USED BY", "DEFAULT"],
        keys: ["name", "type", "scope", "owner", "access", "target", "used_by", "default"],
        hints: {
          name: { protected: true },
          used_by: { format: fmt.list, priority: 2 },
          target: { priority: 1 },
        },
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

connectionsCommand
  .command("get")
  .argument("[name]", "Connection name or ID (admins: <owner>/<name>); omit it to choose in a terminal")
  .addOption(scopeOption())
  .description("Show a connection: its type, scope, owner, access, the agents that use it, and its document")
  .action(async (refArg: string | undefined, _options, cmd: Command) => {
    let ref = refArg;
    try {
      const client = getClient(cmd);
      let scope = cmd.optsWithGlobals<{ scope?: string }>().scope;
      if (ref === undefined) {
        const chosen = await chooseConnection(cmd, client, "Connection", () => true);
        ref = chosen.id;
        scope = undefined;
      }
      const conn = await client.request<ConnectionView>("GET", connectionPath(ref, "", scope));
      if (getOutputFormat(cmd) !== "table") {
        outputDetail(cmd, conn as unknown as JsonObject, { labels: [], keys: [] });
        return;
      }
      const rows: Array<[string, string, unknown]> = [
        ["Name", "name", conn.name],
        ["ID", "id", conn.id],
        ["Type", "type", conn.type],
        ["Scope", "scope", conn.scope],
        ["Owner", "owner", conn.owner],
        ...(conn.agent ? [["Agent", "agent", `${conn.agent.id} (source ${conn.agent.source})`] as [string, string, unknown]] : []),
        ["Access", "access", conn.access],
        ["Secrets", "secrets", conn.secrets.join(", ") || "(none)"],
        ["Used by", "used_by", conn.used_by.join(", ") || "(none)"],
        ...(conn.type === IBMI && !conn.agent ? [["Default", "default", conn.is_default ? "yes" : "no"] as [string, string, unknown]] : []),
        ...(conn.ibmi
          ? ([
              ["System", "system", conn.ibmi.system_name ?? ""],
              ["Release", "release", conn.ibmi.release ?? ""],
              ["Special authorities", "special", conn.ibmi.special_authorities.join(" ") || "(none)"],
              ["Group profile", "group", conn.ibmi.group_profile ?? "(none)"],
            ] as Array<[string, string, unknown]>)
          : []),
        ["Created", "created", formatTimestamp(conn.created_at)],
        ["Updated", "updated", formatTimestamp(conn.updated_at)],
        ["Last checked", "checked", formatTimestamp(conn.last_checked_at, "never")],
        ["Last used", "used", formatTimestamp(conn.last_used_at, "never")],
      ];
      outputDetail(cmd, Object.fromEntries(rows.map(([, key, value]) => [key, value])), {
        labels: rows.map(([label]) => label),
        keys: rows.map(([, key]) => key),
      });
      const yaml = stringify(conn.document).trimEnd().split("\n");
      process.stdout.write(`Document:\n${yaml.map((line) => `  ${line}`).join("\n")}\n`);
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, notFoundContext(cmd, ref));
    }
  });

connectionsCommand
  .command("check")
  .argument("[name]", "Connection name or ID; omit it to choose in a terminal")
  .addOption(scopeOption())
  .description("Sign on again with the stored values (an IBM i refreshes its release and authorities); exit 1 on failure")
  .action(async (refArg: string | undefined, _options, cmd: Command) => {
    let ref = refArg;
    try {
      const client = getClient(cmd);
      let scope = cmd.optsWithGlobals<{ scope?: string }>().scope;
      let label = ref;
      if (ref === undefined) {
        const chosen = await chooseConnection(cmd, client, "Connection to check");
        ref = chosen.id;
        label = chosen.name;
        scope = undefined;
      }
      const result = await client.request<CheckResult>("POST", connectionPath(ref, "/check", scope));
      if (getOutputFormat(cmd) !== "table") {
        printJson(result);
        return;
      }
      process.stdout.write(`${[`${label}: signed on (${result.type}).`, ...ibmiLines(result.ibmi)].join("\n")}\n`);
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      if (reportRefusal(err, ref)) return;
      handleError(err, ref === undefined ? urlContext(cmd) : notFoundContext(cmd, ref));
    }
  });

interface UpdateOptions extends CertificateConsent {
  file?: string;
  set?: Record<string, string>;
  unset?: string[];
  option?: Record<string, string>;
  unsetOption?: string[];
  passwordStdin?: boolean;
  secret?: string[];
  trustNewCertificate?: boolean;
  scope?: string;
}

/** The document `update` sends: the file's, or the current one with the flags applied. */
async function updatedDocument(
  client: AgentOSClient,
  current: ConnectionView,
  opts: UpdateOptions,
  interactive: boolean,
): Promise<JsonObject> {
  const ibmi = current.type === IBMI;
  if ((opts.option || opts.unsetOption || opts.trustNewCertificate) && !ibmi) {
    throw new ConfigError("--option, --unset-option and --trust-new-certificate are for IBM i connections.");
  }
  if (opts.file !== undefined) {
    const other = [opts.set && "--set", opts.unset && "--unset", opts.option && "--option", opts.unsetOption && "--unset-option"].filter(Boolean);
    if (other.length) throw new ConfigError(`-f takes the whole document; leave out ${other.join(", ")}.`);
  }
  let doc: JsonObject = opts.file !== undefined ? readDocumentFile(opts.file) : withSet(current.document, opts.set);
  for (const key of opts.unset ?? []) delete doc[key];
  if (opts.option || opts.unsetOption) {
    const options = { ...((doc.options as Record<string, string> | undefined) ?? {}), ...opts.option };
    for (const key of opts.unsetOption ?? []) delete options[key];
    doc = { ...doc, options };
  }
  if (opts.trustNewCertificate) {
    const host = String(doc.host ?? "");
    const port = Number(doc.port ?? DEFAULT_IBMI_PORT);
    const cert = await probeCertificate(client, host, port);
    if (fingerprintHex(cert.fingerprint) === fingerprintHex(String(doc.fingerprint ?? ""))) {
      process.stderr.write(`The certificate is unchanged: ${current.name} already pins ${cert.fingerprint}.\n`);
    } else {
      await trustCertificate(cert, host, port, opts, interactive);
      doc = { ...doc, fingerprint: cert.fingerprint };
    }
  } else if (ibmi && opts.file !== undefined && doc.fingerprint === undefined) {
    doc = { ...doc, fingerprint: await trustedPin(client, doc, opts, interactive) };
  }
  return doc;
}

connectionsCommand
  .command("update")
  .argument("[name]", "Connection name or ID; omit it to choose in a terminal")
  .description(
    "Change a connection's document or rotate its stored secrets (no flags: prompt for a new value of each secret)",
  )
  .option("-f, --file <file>", "A whole new document (YAML or JSON); its type must stay the same")
  .option("--set <key=value>", "Set a document key (repeatable)", collectPair)
  .option("--unset <key>", "Remove a document key (repeatable)", collectKey)
  .option("--option <key=value>", "IBM i: set a JDBC option (repeatable)", collectOption)
  .option("--unset-option <key>", "IBM i: remove a JDBC option (repeatable)", collectKey)
  .option("--password-stdin", "Read the new value of ${PASSWORD} from stdin")
  .option("--secret <NAME>", "Send this secret again: from the environment, else a prompt (repeatable)", collectKey)
  .option("--trust-new-certificate", "IBM i: fetch the host's current TLS certificate and pin it")
  .option(
    "--trust <fingerprint>",
    "With --trust-new-certificate: pin only this sha256:… fingerprint (no prompt)",
    parseFingerprint,
  )
  .option("--yes", "With --trust-new-certificate: pin the new certificate without a prompt")
  .addOption(scopeOption())
  .action(async (refArg: string | undefined, _options, cmd: Command) => {
    const opts = cmd.optsWithGlobals<UpdateOptions>();
    let ref = refArg;
    try {
      if ((opts.trust !== undefined || opts.yes) && !opts.trustNewCertificate) {
        throw new ConfigError("--trust and --yes apply only with --trust-new-certificate.");
      }
      const client = getClient(cmd);
      let scope = opts.scope;
      if (ref === undefined) {
        ref = (await chooseConnection(cmd, client, "Connection to update")).id;
        scope = undefined;
      }
      const current = await client.request<ConnectionView>("GET", connectionPath(ref, "", scope));
      if (current.agent) {
        throw new ConfigError(
          `Connection ${current.name} belongs to agent ${current.agent.id} (source ${current.agent.source}). Change it with ixora agents apply, or remove it with ixora agents delete.`,
        );
      }
      const changesDocument =
        opts.file !== undefined || opts.set || opts.unset || opts.option || opts.unsetOption || opts.trustNewCertificate;
      const flags = changesDocument || opts.passwordStdin || opts.secret;
      const interactive = Boolean(process.stdin.isTTY) && !opts.passwordStdin;
      if (!flags && !interactive) {
        throw new ConfigError(
          "Nothing to update. Pass -f, --set, --unset, --option, --unset-option, --secret, --password-stdin or --trust-new-certificate (no terminal to prompt for new secret values).",
        );
      }

      const doc = changesDocument ? await updatedDocument(client, current, opts, interactive) : current.document;
      const changed = !sameDocument(doc, current.document);
      const refs = documentReferences(doc);
      checkPasswordStdin(doc, opts.passwordStdin);
      const unknown = (opts.secret ?? []).filter((name) => !refs.includes(name));
      if (unknown.length) {
        throw new ConfigError(`The document does not reference ${unknown.map((n) => `\${${n}}`).join(", ")}.`);
      }
      // A changed document must come with every value it references; else
      // send what was asked for, and with no flags rotate every secret.
      const names = changed
        ? refs
        : flags
          ? refs.filter((name) => opts.secret?.includes(name) || (opts.passwordStdin && name === PASSWORD))
          : refs;
      if (!changed && names.length === 0) {
        process.stderr.write(`Nothing changed: ${current.name} already has this document.\n`);
        return;
      }
      const piped = opts.passwordStdin ? await readStdinSecret("--password-stdin") : undefined;
      const secrets = await secretValues(names, piped, current.name);
      if (changed) warnIfWritable(doc);
      const updated = await client.request<UpdatedView>(
        "PATCH",
        connectionPath(current.id),
        jsonBody({ ...(changed ? { document: doc } : {}), secrets }),
      );
      if (getOutputFormat(cmd) !== "table") {
        printJson(updated);
        return;
      }
      const { agents, processes, agents_kept_narrow: narrow } = updated.replaced;
      const lines = [`Updated ${updated.name}.`];
      if (processes > 0) {
        lines[0] += ` Restarted ${processes} Toolbox process${processes === 1 ? "" : "es"} (agents: ${agents.join(", ")}).`;
      }
      for (const agent of narrow) lines.push(`${agent} keeps read_only access until it is applied again.`);
      process.stdout.write(`${lines.join("\n")}\n`);
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      if (reportRefusal(err, ref)) return;
      handleError(err, ref === undefined ? urlContext(cmd) : notFoundContext(cmd, ref));
    }
  });

connectionsCommand
  .command("remove")
  .argument("[name...]", "Connection names or IDs; omit them to choose one in a terminal")
  .addOption(scopeOption())
  .description("Remove stored connections (refused while an agent uses one)")
  .action(async (refArgs: string[] | undefined, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      let scope = cmd.optsWithGlobals<{ scope?: string }>().scope;
      const refs = [...(refArgs ?? [])];
      const names = new Map<string, string>();
      if (refs.length === 0) {
        const chosen = await chooseConnection(cmd, client, "Connection to remove");
        if (!(await confirmAction(`Remove connection ${chosen.name} on ${instanceLabel(cmd)}?`))) {
          process.stderr.write("Nothing changed.\n");
          return;
        }
        refs.push(chosen.id);
        names.set(chosen.id, chosen.name);
        scope = undefined;
      }
      const removed: string[] = [];
      const failed: { name: string; error: string; agents?: string[] }[] = [];
      for (const ref of refs) {
        const name = names.get(ref) ?? ref;
        try {
          await client.request("DELETE", connectionPath(ref, "", scope));
          removed.push(name);
        } catch (err) {
          if (!(err instanceof APIError)) throw err;
          if (err.errorId === "connection_not_found") {
            failed.push({
              name,
              error: `Connection '${name}' not found. Run \`ixora connections list\` to see your connections.`,
            });
          } else if (err.errorId === "connection_in_use") {
            // The 409 body names the agents, but the SDK keeps only `detail`.
            const agents = await usedBy(client, ref, scope);
            const what = agents.length
              ? `Connection '${name}' is used by ${agents.join(", ")}.`
              : sanitizeServerMessage(err.message);
            failed.push({ name, error: `${what}\n  ${CONNECTION_IN_USE_HINT}`, agents });
          } else {
            throw err;
          }
        }
      }

      if (getOutputFormat(cmd) !== "table") {
        printJson({ removed, failed });
      } else {
        for (const name of removed) process.stdout.write(`Removed ${name}.\n`);
      }
      for (const { error } of failed) writeError(error);
      if (failed.length) process.exitCode = 1;
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, urlContext(cmd));
    }
  });

/** The agents that use a connection, for the "in use" message; [] if unknown. */
async function usedBy(client: AgentOSClient, ref: string, scope?: string): Promise<string[]> {
  try {
    return (await client.request<ConnectionView>("GET", connectionPath(ref, "", scope))).used_by ?? [];
  } catch {
    return [];
  }
}

/** A connection `connections default` accepts: a personal IBM i one that no agent owns. */
const defaultable = (conn: ConnectionView): boolean =>
  conn.type === IBMI && conn.scope === "personal" && conn.agent === null;

connectionsCommand
  .command("default")
  .argument(
    "[name]",
    "Connection to make your default (name or ID); omit it to choose in a terminal, or to show your default otherwise",
  )
  .option("--clear", "Remove your default connection")
  .description(
    "Show, set, or clear your default connection (a personal IBM i one): it runs the unbound profile slots of built-in agents and agents you applied (never schedules)",
  )
  .action(async (refArg: string | undefined, options: { clear?: boolean }, cmd: Command) => {
    let ref = refArg;
    try {
      const client = getClient(cmd);
      const instance = instanceLabel(cmd);
      let clear = Boolean(options.clear);
      if (ref === undefined && !clear && canPick(cmd)) {
        const conns = (await client.request<ConnectionView[]>("GET", "/connections")).filter(defaultable);
        const current = conns.find((c) => c.is_default);
        const choice = await pickOne<string | null>(
          "Default connection",
          [
            ...connectionPicks(conns),
            { name: "Clear the default", value: null, disabled: current ? false : "you have no default" },
          ],
          { empty: noConnections(cmd) },
        );
        if (choice !== null && choice === current?.id) {
          process.stderr.write(`${current.name} is already your default connection on ${instance}.\n`);
          return;
        }
        if (choice === null) clear = true;
        else ref = choice;
      }
      if (clear) {
        if (ref !== undefined) throw new ConfigError("Pass a connection or --clear, not both.");
        await client.request("DELETE", "/connections:default");
        reportMutation(cmd, { default_connection: null }, `Cleared your default connection on ${instance}`);
        return;
      }
      if (ref === undefined) {
        const conn = await client.request<ConnectionView>("GET", "/connections:default");
        if (getOutputFormat(cmd) !== "table") {
          outputDetail(cmd, conn as unknown as JsonObject, { labels: [], keys: [] });
          return;
        }
        process.stdout.write(`Default connection on ${instance}: ${conn.name} (${connectionTarget(conn)})\n`);
        return;
      }
      const conn = await client.request<ConnectionView>("PUT", "/connections:default", jsonBody({ connection: ref }));
      reportMutation(cmd, conn as unknown as JsonObject, `Your default connection on ${instance} is now ${conn.name}`);
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      if (err instanceof APIError && err.errorId === "no_default_connection") {
        writeError(`You have no default connection on ${instanceLabel(cmd)}. Set one: ixora connections default <name>`);
        process.exitCode = 1;
        return;
      }
      // Another owner's connection (an admin's <owner>/<name>): the server says whose.
      if (err instanceof APIError && err.errorId === "connection_not_owned") {
        writeError(sanitizeServerMessage(err.message));
        process.exitCode = 1;
        return;
      }
      handleError(err, ref === undefined ? urlContext(cmd) : notFoundContext(cmd, ref));
    }
  });
