import { type AgentOSClient, APIError } from "@worksofadam/agentos-sdk";
import chalk from "chalk";
import { Command, InvalidArgumentError } from "commander";
import {
  confirmPrompt,
  formatTimestamp,
  isPromptCancellation,
  jsonBody,
  promptSecret,
  readStdinSecret,
} from "../lib/agentos-admin.js";
import { type Connection, connectionChoices, specialAuthorities } from "../lib/agent-runtime.js";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { ConfigError, handleError, sanitizeServerMessage } from "../lib/agentos-errors.js";
import { parsePositiveInt } from "../lib/agentos-options.js";
import { askText, canPick, confirmAction, needArgument, pickOne } from "../lib/agentos-pick.js";
import {
  fmt,
  getOutputFormat,
  outputDetail,
  outputList,
  printJson,
  reportMutation,
  writeError,
  writeSuccess,
  writeWarning,
} from "../lib/agentos-output.js";

// `ixora connections` — stored IBM i sign-ons on the instance (`/connections`).
// A connection is one system + one user profile + its stored password + JDBC
// options + the pinned TLS certificate of the system's Mapepire daemon. Agents'
// profile slots bind to connections (`ixora agents bind`); a user's default
// connection (`connections default`) runs the unbound slots of the agents they
// may use it for. The CLI never keeps the password: it goes from the prompt
// (or stdin) straight to the instance.

const DEFAULT_PORT = 8076;
const ACCESS_LEVELS = ["read only", "read call", "all"];
const USER_PROFILE = /^[A-Z$#@][A-Z0-9$#@_]{0,9}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

type JsonObject = Record<string, unknown>;

/** `POST /connections/probe`: the daemon's certificate, fetched unverified. */
interface CertificateInfo {
  fingerprint: string;
  subject: string;
  issuer: string;
  not_after: string;
  self_signed: boolean;
}

/** How the user accepts a certificate: a fingerprint they expect, or --yes. */
interface CertificateConsent {
  trust?: string;
  yes?: boolean;
}

export const connectionsCommand = new Command("connections")
  .description("Manage stored IBM i connections (the sign-ons agents run under)")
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

function parseUserProfile(value: string): string {
  const user = value.trim().toUpperCase();
  if (!USER_PROFILE.test(user)) {
    throw new InvalidArgumentError(
      "Must be an IBM i user profile name: up to 10 characters, letters, digits, $ # @ _.",
    );
  }
  return user;
}

function parsePort(value: string): number {
  const port = parsePositiveInt(value);
  if (port > 65535) throw new InvalidArgumentError("Must be a port number (1-65535).");
  return port;
}

/** `sha256:AB:CD…`, `sha256:abcd…`, or bare hex → bare lowercase hex. */
function fingerprintHex(value: string): string {
  return value.trim().toLowerCase().replace(/^sha256:/, "").replace(/:/g, "");
}

function parseFingerprint(value: string): string {
  const hex = fingerprintHex(value);
  if (!SHA256_HEX.test(hex)) {
    throw new InvalidArgumentError(
      "Expected a SHA-256 certificate fingerprint (sha256:<64 hex digits>).",
    );
  }
  return hex;
}

/** `--option key=value`, repeatable → `{key: value}`. */
function collectOption(
  value: string,
  previous: Record<string, string> | undefined,
): Record<string, string> {
  const eq = value.indexOf("=");
  const key = eq > 0 ? value.slice(0, eq).trim() : "";
  if (!key) {
    throw new InvalidArgumentError("Expected key=value (e.g. naming=system).");
  }
  const optionValue = value.slice(eq + 1).trim();
  if (key === "access" && !ACCESS_LEVELS.includes(optionValue)) {
    throw new InvalidArgumentError(
      `access must be one of: ${ACCESS_LEVELS.map((a) => `'${a}'`).join(", ")}.`,
    );
  }
  return { ...previous, [key]: optionValue };
}

function collectKey(value: string, previous: string[] = []): string[] {
  const key = value.trim();
  if (!key) throw new InvalidArgumentError("Must not be empty.");
  return [...previous, key];
}

/** A typed `key=value; key=value` answer → the `--option` map; undefined when blank. */
function parseOptionList(value: string): Record<string, string> | undefined {
  let options: Record<string, string> | undefined;
  for (const part of value.split(";")) {
    if (part.trim()) options = collectOption(part.trim(), options);
  }
  return options;
}

/** A typed `key; key` answer → the `--unset-option` keys; undefined when blank. */
function parseKeyList(value: string): string[] | undefined {
  const keys = value.split(";").filter((part) => part.trim());
  return keys.length ? keys.reduce<string[]>((acc, key) => collectKey(key, acc), []) : undefined;
}

/** A prompt validator from an option coercer: its error message, or true. */
function validateWith(parse: (value: string) => unknown): (value: string) => true | string {
  return (value) => {
    try {
      parse(value);
      return true;
    } catch (err) {
      return (err as Error).message;
    }
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────

export function connectionPath(ref: string, suffix = ""): string {
  return `/connections/${encodeURIComponent(ref)}${suffix}`;
}

export function notFoundContext(cmd: Command, ref: string | undefined) {
  return {
    resource: "Connection",
    identifier: ref,
    listCommand: "ixora connections list",
    ...urlContext(cmd),
  };
}

/** What `add` and `check` print after a sign-on. */
function signOnSummary(conn: Connection): string {
  const release = conn.release ? ` (${conn.release})` : "";
  return [
    `Signed on to ${conn.system_name ?? conn.host}${release} as ${conn.user}`,
    `  Special authorities  ${specialAuthorities(conn)}`,
    `  Group profile        ${conn.group_profile ?? "(none)"}`,
  ].join("\n");
}

async function probeCertificate(
  client: AgentOSClient,
  host: string,
  port: number,
): Promise<CertificateInfo> {
  return client.request<CertificateInfo>(
    "POST",
    "/connections/probe",
    jsonBody({ host, port }),
  );
}

/**
 * Show the certificate and get the user's trust: `--trust` must match its
 * fingerprint, `--yes` accepts it with a warning naming the fingerprint (never
 * an expired one), otherwise ask. Throws when not trusted.
 * Without a terminal to ask on (`interactive` false: piped input, or stdin
 * already carrying the password) it throws naming the `--trust` value, after
 * the certificate is shown so the user can check it.
 */
async function trustCertificate(
  cert: CertificateInfo,
  host: string,
  port: number,
  consent: CertificateConsent,
  interactive: boolean,
): Promise<void> {
  const isExpired = Date.parse(cert.not_after) < Date.now();
  const expired = isExpired ? " (expired)" : "";
  process.stderr.write(
    [
      `Certificate presented by ${host}:${port}`,
      `  Subject      ${cert.subject}`,
      `  Issuer       ${cert.issuer}${cert.self_signed ? " (self-signed)" : ""}`,
      `  Expires      ${cert.not_after}${expired}`,
      `  Fingerprint  ${cert.fingerprint}`,
      "",
    ].join("\n"),
  );
  if (consent.trust !== undefined) {
    if (consent.trust !== fingerprintHex(cert.fingerprint)) {
      throw new ConfigError(
        `The certificate's fingerprint is ${cert.fingerprint}, not the one passed with --trust. Nothing was stored.`,
      );
    }
    return;
  }
  if (consent.yes) {
    // --yes pins whatever was presented: say what, and how to pin only the expected one.
    if (isExpired) {
      throw new ConfigError(
        `The certificate expired on ${cert.not_after}: --yes does not trust an expired certificate. If it is the one you expect, pass --trust ${cert.fingerprint}. Nothing was stored.`,
      );
    }
    process.stderr.write(
      `Warning: --yes pins ${cert.fingerprint} without checking it. To pin only the certificate you expect, pass --trust ${cert.fingerprint} instead.\n`,
    );
    return;
  }
  if (!interactive) {
    throw new ConfigError(
      `Cannot confirm the certificate without a terminal. If it is the one you expect, pass --trust ${cert.fingerprint}. Nothing was stored.`,
    );
  }
  if (!(await confirmPrompt(`Trust this certificate for ${host}?`))) {
    throw new ConfigError("Certificate not trusted. Nothing was stored.");
  }
}

/**
 * The server's 400/422 refusals whose message says what to fix (`error_id`),
 * printed bare rather than as `Invalid request:` / `Validation error:`: a bad
 * host, user, name or option; a failed sign-on (bad password, disabled
 * profile, unreachable daemon); a changed certificate. Its 409s (name taken,
 * in use, unreadable password) print bare through `handleError`.
 */
const REFUSALS: ReadonlySet<string> = new Set([
  "invalid_connection",
  "signon_failed",
  "certificate_mismatch",
]);

/** Print a refusal's reason and exit 1; false for any other error. */
function reportRefusal(err: unknown, ref?: string): boolean {
  if (!(err instanceof APIError) || !REFUSALS.has(err.errorId ?? "")) {
    return false;
  }
  writeError(sanitizeServerMessage(err.message));
  if (ref && err.errorId === "certificate_mismatch") {
    process.stderr.write(
      `  If the new certificate is expected, pin it: ixora connections update ${ref} --trust-new-certificate\n`,
    );
  }
  process.exitCode = 1;
  return true;
}

/** `access=all` lifts the read-only floor; say so before it is stored. */
function warnIfWritable(options: Record<string, string> | undefined): void {
  if (options?.access === "all") {
    writeWarning(
      "access=all opens writes on this connection: validate_and_run_sql and run_write_tool run without the read-only gate, limited only by the user profile's authority. run_tool still runs only queries.",
    );
  }
}

/** Agents bound to a connection, for the "in use" message; [] if unknown. */
async function boundAgents(client: AgentOSClient, ref: string): Promise<string[]> {
  try {
    const conn = await client.request<Connection>("GET", connectionPath(ref));
    return conn.bound_agents ?? [];
  } catch {
    return [];
  }
}

/**
 * Choose one of the caller's connections in a terminal; without one (or with
 * -o json) throw `needArgument` before any request.
 */
async function chooseConnection(
  cmd: Command,
  client: AgentOSClient,
  message: string,
): Promise<Connection> {
  if (!canPick(cmd)) throw needArgument("a connection name", "ixora connections list");
  const conns = await client.request<Connection[]>("GET", "/connections");
  const name = await pickOne(message, connectionPicks(conns), { empty: noConnections(cmd) });
  return conns.find((c) => c.name === name) as Connection;
}

/** The `agents bind` connection choices, with the caller's default marked. */
function connectionPicks(conns: Connection[]): Array<{ name: string; value: string }> {
  return connectionChoices(conns).map((choice, i) =>
    conns[i]?.is_default ? { ...choice, name: `${choice.name}  ${chalk.dim("(default)")}` } : choice,
  );
}

function noConnections(cmd: Command): string {
  return `You have no connections on ${instanceLabel(cmd)}. Add one first: ixora connections add`;
}

// ── Commands ──────────────────────────────────────────────────────────────

interface AddOptions extends CertificateConsent {
  host?: string;
  user?: string;
  port: number;
  name?: string;
  option?: Record<string, string>;
  passwordStdin?: boolean;
}

connectionsCommand
  .command("add")
  .description(
    "Sign on to an IBM i and store the connection (pins the TLS certificate on first use)",
  )
  .option(
    "--host <host>",
    "IBM i host running the Mapepire daemon; omit it to be asked in a terminal",
    parseHost,
  )
  .option(
    "--user <user>",
    "IBM i user profile to sign on as; omit it to be asked in a terminal",
    parseUserProfile,
  )
  .option("--port <port>", "Mapepire daemon port", parsePort, DEFAULT_PORT)
  .option(
    "--name <name>",
    "Connection name (default: <user>@<system>, as the IBM i reports its name)",
  )
  .option(
    "--option <key=value>",
    "JDBC option, e.g. access='read call' or naming=system (repeatable)",
    collectOption,
  )
  .option("--password-stdin", "Read the password from stdin instead of prompting")
  .option(
    "--trust <fingerprint>",
    "Trust the certificate only if its fingerprint is this sha256:… value (no prompt)",
    parseFingerprint,
  )
  .option("--yes", "Trust the presented certificate without a prompt")
  .action(async (_options, cmd: Command) => {
    const opts = cmd.optsWithGlobals<AddOptions>();
    try {
      const missing = [
        opts.host === undefined ? "--host <host>" : "",
        opts.user === undefined ? "--user <user>" : "",
      ].filter(Boolean);
      if (missing.length && !canPick(cmd)) throw needArgument(missing.join(" and "));
      const interactive = Boolean(process.stdin.isTTY) && !opts.passwordStdin;
      if (!interactive && !opts.passwordStdin) {
        throw new ConfigError(
          "No terminal to prompt for the password. Pipe it with --password-stdin.",
        );
      }
      const piped = opts.passwordStdin
        ? await readStdinSecret("--password-stdin")
        : undefined;
      const host =
        opts.host ??
        parseHost(
          await askText("Host running the Mapepire daemon", { validate: validateWith(parseHost) }),
        );
      const user =
        opts.user ??
        parseUserProfile(
          await askText("IBM i user profile", { validate: validateWith(parseUserProfile) }),
        );

      const client = getClient(cmd);
      const cert = await probeCertificate(client, host, opts.port);
      await trustCertificate(cert, host, opts.port, opts, interactive);
      const password = piped ?? (await promptSecret(`Password for ${user} on ${host}:`));

      const body: JsonObject = {
        host,
        port: opts.port,
        user,
        password,
        fingerprint: cert.fingerprint,
      };
      if (opts.name) body.name = opts.name;
      if (opts.option) body.options = opts.option;
      warnIfWritable(opts.option);
      const conn = await client.request<Connection>(
        "POST",
        "/connections",
        jsonBody(body),
      );

      if (getOutputFormat(cmd) !== "table") {
        printJson(conn);
        return;
      }
      const lines = [signOnSummary(conn), `Added connection ${conn.name} on ${instanceLabel(cmd)}`];
      // An owner's first connection becomes their default.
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
  .description("List your stored connections (--all: every owner's, admin only)")
  .option("--all", "Include every owner's connections (admin only)")
  .action(async (_options, cmd: Command) => {
    try {
      const all = Boolean(cmd.optsWithGlobals().all);
      const conns = await getClient(cmd).request<Connection[]>(
        "GET",
        all ? "/connections?all=true" : "/connections",
      );

      const rows =
        getOutputFormat(cmd) === "table"
          ? conns.map((c) => ({
              owner: c.owner,
              name: c.name,
              system: c.system_name ?? "",
              host: c.port === DEFAULT_PORT ? c.host : `${c.host}:${c.port}`,
              user: c.user,
              special: c.special_authorities.length > 0 ? c.special_authorities : "(none)",
              access: c.options.access ?? "",
              agents: c.bound_agents ?? [],
              default: c.is_default ? "*" : "",
            }))
          : (conns as unknown as JsonObject[]);
      const columns = ["NAME", "SYSTEM", "HOST", "USER", "SPECIAL", "ACCESS", "AGENTS", "DEFAULT"];
      const keys = ["name", "system", "host", "user", "special", "access", "agents", "default"];
      await outputList(cmd, rows, {
        columns: all ? ["OWNER", ...columns] : columns,
        keys: all ? ["owner", ...keys] : keys,
        hints: {
          name: { protected: true },
          special: { format: fmt.list, priority: 2 },
          agents: { format: fmt.list, priority: 2 },
          access: { priority: 1 },
        },
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

connectionsCommand
  .command("get")
  .argument("[name]", "Connection name or ID (admins: <owner>/<name>); omit it to choose in a terminal")
  .description("Show a connection: system, user, authorities, options, bound agents")
  .action(async (ref: string | undefined, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      ref ??= (await chooseConnection(cmd, client, "Connection")).name;
      const conn = await client.request<Connection>("GET", connectionPath(ref));
      if (getOutputFormat(cmd) !== "table") {
        outputDetail(cmd, conn as unknown as JsonObject, { labels: [], keys: [] });
        return;
      }
      outputDetail(
        cmd,
        {
          name: conn.name,
          id: conn.id,
          owner: conn.owner,
          default: conn.is_default ? "yes" : "no",
          system: conn.system_name ?? "",
          release: conn.release ?? "",
          host: conn.host,
          port: conn.port,
          user: conn.user,
          special: specialAuthorities(conn),
          group: conn.group_profile ?? "(none)",
          options: Object.entries(conn.options)
            .map(([key, value]) => `${key}=${value}`)
            .join(", "),
          agents: (conn.bound_agents ?? []).join(", ") || "(none)",
          fingerprint: conn.tls_fingerprint,
          created: formatTimestamp(conn.created_at),
          updated: formatTimestamp(conn.updated_at),
          checked: formatTimestamp(conn.last_checked_at, "never"),
          used: formatTimestamp(conn.last_used_at, "never"),
        },
        {
          labels: [
            "Name",
            "ID",
            "Owner",
            "Default",
            "System",
            "Release",
            "Host",
            "Port",
            "User",
            "Special authorities",
            "Group profile",
            "JDBC options",
            "Bound agents",
            "TLS fingerprint",
            "Created",
            "Updated",
            "Last checked",
            "Last used",
          ],
          keys: [
            "name",
            "id",
            "owner",
            "default",
            "system",
            "release",
            "host",
            "port",
            "user",
            "special",
            "group",
            "options",
            "agents",
            "fingerprint",
            "created",
            "updated",
            "checked",
            "used",
          ],
        },
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, notFoundContext(cmd, ref));
    }
  });

connectionsCommand
  .command("check")
  .argument("[name]", "Connection name or ID; omit it to choose in a terminal")
  .description(
    "Sign on again and refresh the release, special authorities, and group profile (exit 1 on failure)",
  )
  .action(async (refArg: string | undefined, _options, cmd: Command) => {
    let ref = refArg;
    try {
      const client = getClient(cmd);
      ref ??= (await chooseConnection(cmd, client, "Connection to check")).name;
      const conn = await client.request<Connection>("POST", connectionPath(ref, "/check"));
      if (getOutputFormat(cmd) !== "table") {
        printJson(conn);
        return;
      }
      process.stdout.write(`${signOnSummary(conn)}\nChecked connection ${conn.name}\n`);
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      if (reportRefusal(err, ref)) return;
      handleError(err, ref === undefined ? urlContext(cmd) : notFoundContext(cmd, ref));
    }
  });

function sameOptions(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

interface UpdateOptions extends CertificateConsent {
  option?: Record<string, string>;
  unsetOption?: string[];
  passwordStdin?: boolean;
  trustNewCertificate?: boolean;
}

/**
 * For a connection chosen in a terminal with no flags: ask what to change and
 * set the flag that change takes. The stored password needs no flag (no flags
 * means a new stored password); JDBC options are typed as `--option` and
 * `--unset-option` values.
 */
async function chooseChange(conn: Connection, opts: UpdateOptions): Promise<void> {
  const change = await pickOne(
    "What to change",
    [
      { name: "Stored password", value: "password" },
      { name: "JDBC options", value: "options" },
      { name: "Pinned certificate (fetch the host's current one and pin it)", value: "certificate" },
    ],
    { empty: "Nothing to change" },
  );
  if (change === "certificate") opts.trustNewCertificate = true;
  if (change !== "options") return;
  const current =
    Object.entries(conn.options)
      .map(([key, value]) => `${key}=${value}`)
      .join("; ") || "none";
  opts.option = parseOptionList(
    await askText(`Options to set, key=value separated by ';' (now: ${current}; blank for none)`, {
      validate: validateWith(parseOptionList),
    }),
  );
  opts.unsetOption = parseKeyList(
    await askText("Options to remove, keys separated by ';' (blank for none)", {
      validate: (value) => {
        const valid = validateWith(parseKeyList)(value);
        if (valid !== true) return valid;
        return opts.option || parseKeyList(value) ? true : "Give an option to set or remove";
      },
    }),
  );
}

connectionsCommand
  .command("update")
  .argument("[name]", "Connection name or ID; omit it to choose in a terminal")
  .description(
    "Change a connection's stored password, JDBC options, or pinned certificate (no flags: prompt for a new stored password; no name either: choose the connection and the change)",
  )
  .option("--option <key=value>", "Set a JDBC option (repeatable)", collectOption)
  .option("--unset-option <key>", "Remove a JDBC option (repeatable)", collectKey)
  .option("--password-stdin", "Read the new stored password from stdin")
  .option(
    "--trust-new-certificate",
    "Fetch the host's current TLS certificate and pin it",
  )
  .option(
    "--trust <fingerprint>",
    "With --trust-new-certificate: pin only this sha256:… fingerprint (no prompt)",
    parseFingerprint,
  )
  .option("--yes", "With --trust-new-certificate: pin the new certificate without a prompt")
  .action(async (refArg: string | undefined, _options, cmd: Command) => {
    const opts = cmd.optsWithGlobals<UpdateOptions>();
    let ref = refArg;
    try {
      if ((opts.trust !== undefined || opts.yes) && !opts.trustNewCertificate) {
        throw new ConfigError("--trust and --yes apply only with --trust-new-certificate.");
      }
      const client = getClient(cmd);
      if (ref === undefined) {
        const chosen = await chooseConnection(cmd, client, "Connection to update");
        ref = chosen.name;
        const flags = opts.passwordStdin || opts.option || opts.unsetOption || opts.trustNewCertificate;
        if (!flags) await chooseChange(chosen, opts);
      }
      const interactive = Boolean(process.stdin.isTTY) && !opts.passwordStdin;
      // No flags at all means the J5 rotation: prompt for the new password.
      const promptForPassword =
        !opts.passwordStdin &&
        !opts.option &&
        !opts.unsetOption &&
        !opts.trustNewCertificate;
      if (promptForPassword && !interactive) {
        throw new ConfigError(
          "Nothing to update. Pass --password-stdin, --option, --unset-option, or --trust-new-certificate (no terminal to prompt for a new stored password).",
        );
      }

      const patch: JsonObject = {};
      const changes: string[] = [];
      if (opts.passwordStdin) {
        patch.password = await readStdinSecret("--password-stdin");
        changes.push("stored password");
      }
      if (opts.option) patch.options = opts.option;
      if (opts.unsetOption) patch.unset_options = opts.unsetOption;
      if (opts.option || opts.unsetOption) changes.push("JDBC options");

      const setsOptions = Boolean(opts.option || opts.unsetOption);
      const current =
        opts.trustNewCertificate || setsOptions
          ? await client.request<Connection>("GET", connectionPath(ref))
          : undefined;
      if (current && opts.trustNewCertificate) {
        const cert = await probeCertificate(client, current.host, current.port);
        if (fingerprintHex(cert.fingerprint) === fingerprintHex(current.tls_fingerprint)) {
          process.stderr.write(
            `The certificate is unchanged: ${current.name} already pins ${cert.fingerprint}.\n`,
          );
        } else {
          await trustCertificate(cert, current.host, current.port, opts, interactive);
          patch.fingerprint = cert.fingerprint;
          changes.push("pinned certificate");
        }
      }
      if (promptForPassword) {
        patch.password = await promptSecret(`New stored password for ${ref}:`);
        changes.push("stored password");
      }
      // Only an unchanged certificate, already reported, leaves nothing to send.
      if (changes.length === 0) return;

      warnIfWritable(opts.option);
      const conn = await client.request<Connection>(
        "PATCH",
        connectionPath(ref),
        jsonBody(patch),
      );
      // The server keeps options that already match; do not report them.
      if (current && setsOptions && sameOptions(conn.options, current.options)) {
        process.stderr.write(
          `The JDBC options are unchanged: ${conn.name} already has them.\n`,
        );
        changes.splice(changes.indexOf("JDBC options"), 1);
        if (changes.length === 0) return;
      }
      reportMutation(
        cmd,
        conn as unknown as JsonObject,
        `Updated connection ${conn.name} on ${instanceLabel(cmd)}: ${changes.join(", ")}`,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      if (reportRefusal(err, ref)) return;
      handleError(err, ref === undefined ? urlContext(cmd) : notFoundContext(cmd, ref));
    }
  });

connectionsCommand
  .command("remove")
  .argument("[name...]", "Connection names or IDs; omit them to choose one in a terminal")
  .description("Remove stored connections (refused while an agent is bound to one)")
  .action(async (refArgs: string[] | undefined, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      const refs = refArgs ?? [];
      if (refs.length === 0) {
        const { name } = await chooseConnection(cmd, client, "Connection to remove");
        if (!(await confirmAction(`Remove connection ${name} on ${instanceLabel(cmd)}?`))) {
          process.stderr.write("Nothing changed.\n");
          return;
        }
        refs.push(name);
      }
      const removed: string[] = [];
      const failed: { name: string; error: string; agents?: string[] }[] = [];
      for (const ref of refs) {
        try {
          await client.request("DELETE", connectionPath(ref));
          removed.push(ref);
        } catch (err) {
          if (!(err instanceof APIError)) throw err;
          if (err.errorId === "connection_not_found") {
            failed.push({
              name: ref,
              error: `Connection '${ref}' not found. Run \`ixora connections list\` to see your connections.`,
            });
          } else if (err.errorId === "connection_in_use") {
            // The 409 body names the agents, but the SDK keeps only `detail`.
            const agents = await boundAgents(client, ref);
            failed.push({
              name: ref,
              error: agents.length
                ? `Connection '${ref}' is bound to ${agents.join(", ")}. Bind those agents to another connection or delete them first.`
                : err.message,
              agents,
            });
          } else {
            throw err;
          }
        }
      }

      if (getOutputFormat(cmd) !== "table") {
        printJson({ removed, failed });
      } else {
        const instance = instanceLabel(cmd);
        for (const name of removed) writeSuccess(`Removed connection ${name} on ${instance}`);
      }
      for (const { error } of failed) writeError(error);
      if (failed.length) process.exitCode = 1;
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, urlContext(cmd));
    }
  });

connectionsCommand
  .command("default")
  .argument(
    "[name]",
    "Connection to make your default (name or ID); omit it to choose in a terminal, or to show your default otherwise",
  )
  .option("--clear", "Remove your default connection")
  .description(
    "Show, set, or clear your default connection: it runs the unbound profile slots of built-in agents and agents you applied (never schedules)",
  )
  .action(async (refArg: string | undefined, options: { clear?: boolean }, cmd: Command) => {
    let ref = refArg;
    try {
      const client = getClient(cmd);
      const instance = instanceLabel(cmd);
      let clear = Boolean(options.clear);
      if (ref === undefined && !clear && canPick(cmd)) {
        const conns = await client.request<Connection[]>("GET", "/connections");
        const current = conns.find((c) => c.is_default);
        const choice = await pickOne<string | null>(
          "Default connection",
          [
            ...connectionPicks(conns),
            {
              name: "Clear the default",
              value: null,
              disabled: current ? false : "you have no default",
            },
          ],
          { empty: noConnections(cmd) },
        );
        if (choice === current?.name) {
          process.stderr.write(`${choice} is already your default connection on ${instance}.\n`);
          return;
        }
        if (choice === null) clear = true;
        else ref = choice;
      }
      if (clear) {
        if (ref !== undefined) throw new ConfigError("Pass a connection or --clear, not both.");
        await client.request("DELETE", "/connections:default");
        reportMutation(
          cmd,
          { default_connection: null },
          `Cleared your default connection on ${instance}`,
        );
        return;
      }
      if (ref === undefined) {
        const conn = await client.request<Connection>("GET", "/connections:default");
        if (getOutputFormat(cmd) !== "table") {
          outputDetail(cmd, conn as unknown as JsonObject, { labels: [], keys: [] });
          return;
        }
        process.stdout.write(
          `Default connection on ${instance}: ${conn.name} (${conn.user} on ${conn.system_name ?? conn.host})\n`,
        );
        return;
      }
      const conn = await client.request<Connection>(
        "PUT",
        "/connections:default",
        jsonBody({ connection: ref }),
      );
      reportMutation(
        cmd,
        conn as unknown as JsonObject,
        `Your default connection on ${instance} is now ${conn.name}`,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      if (err instanceof APIError && err.errorId === "no_default_connection") {
        writeError(
          `You have no default connection on ${instanceLabel(cmd)}. Set one: ixora connections default <name>`,
        );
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
