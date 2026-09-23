import { type AgentOSClient, APIError } from "@worksofadam/agentos-sdk";
import { Command, InvalidArgumentError } from "commander";
import {
  confirmPrompt,
  formatTimestamp,
  isPromptCancellation,
  jsonBody,
  promptSecret,
  readStdinSecret,
} from "../lib/agentos-admin.js";
import { getClient, urlContext } from "../lib/agentos-client.js";
import { ConfigError, handleError } from "../lib/agentos-errors.js";
import { parsePositiveInt } from "../lib/agentos-options.js";
import {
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
// profile slots bind to connections (`ixora agents bind`). The CLI never keeps
// the password: it goes from the prompt (or stdin) straight to the instance.

const DEFAULT_PORT = 8076;
const ACCESS_LEVELS = ["read only", "read call", "all"];
const USER_PROFILE = /^[A-Z$#@][A-Z0-9$#@_]{0,9}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

type JsonObject = Record<string, unknown>;

/** A connection as the server shows it (never the password). */
interface Connection {
  id: string;
  owner: string;
  name: string;
  host: string;
  port: number;
  user: string;
  system_name: string | null;
  release: string | null;
  special_authorities: string[];
  group_profile: string | null;
  options: Record<string, string>;
  tls_fingerprint: string;
  credential_version: number;
  created_at: string;
  updated_at: string;
  last_checked_at: string | null;
  last_used_at: string | null;
  /** On list/get only. */
  bound_agents?: string[];
}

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

export const connectionsCommand = new Command("connections").description(
  "Manage stored IBM i connections (the sign-ons agents run under)",
);

// ── Option coercers (run at parse time, before any request) ──────────────

function parseHost(value: string): string {
  const host = value.trim();
  if (!host) throw new InvalidArgumentError("Must not be empty.");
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

// ── Helpers ───────────────────────────────────────────────────────────────

function connectionPath(ref: string, suffix = ""): string {
  return `/connections/${encodeURIComponent(ref)}${suffix}`;
}

function notFoundContext(cmd: Command, ref: string) {
  return {
    resource: "Connection",
    identifier: ref,
    listCommand: "ixora connections list",
    ...urlContext(cmd),
  };
}

function specialAuthorities(conn: Connection): string {
  return conn.special_authorities.length
    ? conn.special_authorities.join(" ")
    : "(none)";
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
 * Refuse up front when a certificate would need a prompt that stdin cannot
 * answer (piped input, or stdin already carrying the password).
 */
function requireConsentWithoutPrompt(
  interactive: boolean,
  consent: CertificateConsent,
): void {
  if (!interactive && consent.trust === undefined && !consent.yes) {
    throw new ConfigError(
      "Cannot confirm the certificate without a terminal. Pass --trust <sha256:…> with the fingerprint you expect, or --yes.",
    );
  }
}

/**
 * Show the certificate and get the user's trust: `--trust` must match its
 * fingerprint, `--yes` accepts it, otherwise ask. Throws when not trusted.
 */
async function trustCertificate(
  cert: CertificateInfo,
  host: string,
  port: number,
  consent: CertificateConsent,
): Promise<void> {
  const expired = Date.parse(cert.not_after) < Date.now() ? " (expired)" : "";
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
  if (consent.yes) return;
  if (!(await confirmPrompt(`Trust this certificate for ${host}?`))) {
    throw new ConfigError("Certificate not trusted. Nothing was stored.");
  }
}

/**
 * The server's refusals whose message says what to fix (`error_id`): a bad
 * host, user, name or option; a failed sign-on (bad password, disabled
 * profile, unreachable daemon); a changed certificate; a name already taken.
 */
const REFUSALS: ReadonlySet<string> = new Set([
  "invalid_connection",
  "signon_failed",
  "certificate_mismatch",
  "connection_name_taken",
]);

/** Print a refusal's reason and exit 1; false for any other error. */
function reportRefusal(err: unknown, ref?: string): boolean {
  if (!(err instanceof APIError) || !REFUSALS.has(err.errorId ?? "")) {
    return false;
  }
  writeError(err.message);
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
      "access=all opens writes on this connection: its SQL runs without the read-only gate, limited only by the user profile's authority.",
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

// ── Commands ──────────────────────────────────────────────────────────────

interface AddOptions extends CertificateConsent {
  host: string;
  user: string;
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
  .requiredOption("--host <host>", "IBM i host running the Mapepire daemon", parseHost)
  .requiredOption("--user <user>", "IBM i user profile to sign on as", parseUserProfile)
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
      const interactive = Boolean(process.stdin.isTTY) && !opts.passwordStdin;
      if (!interactive && !opts.passwordStdin) {
        throw new ConfigError(
          "No terminal to prompt for the password. Pipe it with --password-stdin.",
        );
      }
      const piped = opts.passwordStdin
        ? await readStdinSecret("--password-stdin")
        : undefined;
      requireConsentWithoutPrompt(interactive, opts);

      const client = getClient(cmd);
      const cert = await probeCertificate(client, opts.host, opts.port);
      await trustCertificate(cert, opts.host, opts.port, opts);
      const password =
        piped ?? (await promptSecret(`Password for ${opts.user} on ${opts.host}:`));

      const body: JsonObject = {
        host: opts.host,
        port: opts.port,
        user: opts.user,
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
      process.stdout.write(
        `${signOnSummary(conn)}\nAdded connection ${conn.name}\n`,
      );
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
              special: specialAuthorities(c),
              access: c.options.access ?? "",
              agents: (c.bound_agents ?? []).join(", "),
            }))
          : (conns as unknown as JsonObject[]);
      const columns = ["NAME", "SYSTEM", "HOST", "USER", "SPECIAL", "ACCESS", "AGENTS"];
      const keys = ["name", "system", "host", "user", "special", "access", "agents"];
      outputList(cmd, rows, {
        columns: all ? ["OWNER", ...columns] : columns,
        keys: all ? ["owner", ...keys] : keys,
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

connectionsCommand
  .command("get")
  .argument("<name>", "Connection name or ID (admins: <owner>/<name>)")
  .description("Show a connection: system, user, authorities, options, bound agents")
  .action(async (ref: string, _options, cmd: Command) => {
    try {
      const conn = await getClient(cmd).request<Connection>(
        "GET",
        connectionPath(ref),
      );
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
      handleError(err, notFoundContext(cmd, ref));
    }
  });

connectionsCommand
  .command("check")
  .argument("<name>", "Connection name or ID")
  .description(
    "Sign on again and refresh the release, special authorities, and group profile (exit 1 on failure)",
  )
  .action(async (ref: string, _options, cmd: Command) => {
    try {
      const conn = await getClient(cmd).request<Connection>(
        "POST",
        connectionPath(ref, "/check"),
      );
      if (getOutputFormat(cmd) !== "table") {
        printJson(conn);
        return;
      }
      process.stdout.write(`${signOnSummary(conn)}\nChecked connection ${conn.name}\n`);
    } catch (err) {
      if (reportRefusal(err, ref)) return;
      handleError(err, notFoundContext(cmd, ref));
    }
  });

interface UpdateOptions extends CertificateConsent {
  option?: Record<string, string>;
  unsetOption?: string[];
  passwordStdin?: boolean;
  trustNewCertificate?: boolean;
}

connectionsCommand
  .command("update")
  .argument("<name>", "Connection name or ID")
  .description(
    "Change a connection's stored password, JDBC options, or pinned certificate (no flags: prompt for a new stored password)",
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
  .action(async (ref: string, _options, cmd: Command) => {
    const opts = cmd.optsWithGlobals<UpdateOptions>();
    try {
      if ((opts.trust !== undefined || opts.yes) && !opts.trustNewCertificate) {
        throw new ConfigError("--trust and --yes apply only with --trust-new-certificate.");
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
      if (opts.trustNewCertificate) requireConsentWithoutPrompt(interactive, opts);
      if (opts.option) patch.options = opts.option;
      if (opts.unsetOption) patch.unset_options = opts.unsetOption;
      if (opts.option || opts.unsetOption) changes.push("JDBC options");

      const client = getClient(cmd);
      if (opts.trustNewCertificate) {
        const current = await client.request<Connection>("GET", connectionPath(ref));
        const cert = await probeCertificate(client, current.host, current.port);
        if (fingerprintHex(cert.fingerprint) === fingerprintHex(current.tls_fingerprint)) {
          process.stderr.write(
            `The certificate is unchanged: ${current.name} already pins ${cert.fingerprint}.\n`,
          );
        } else {
          await trustCertificate(cert, current.host, current.port, opts);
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
      reportMutation(
        cmd,
        conn as unknown as JsonObject,
        `Updated connection ${conn.name}: ${changes.join(", ")}`,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      if (reportRefusal(err, ref)) return;
      handleError(err, notFoundContext(cmd, ref));
    }
  });

connectionsCommand
  .command("remove")
  .argument("<name...>", "Connection names or IDs")
  .description("Remove stored connections (refused while an agent is bound to one)")
  .action(async (refs: string[], _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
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
        for (const name of removed) writeSuccess(`Removed connection ${name}`);
      }
      for (const { error } of failed) writeError(error);
      if (failed.length) process.exitCode = 1;
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });
