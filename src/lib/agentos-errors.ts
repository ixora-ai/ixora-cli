import {
  APIError,
  BadRequestError,
  InternalServerError,
  NotFoundError,
  RateLimitError,
  RemoteServerUnavailableError,
  UnprocessableEntityError,
} from "@ibm/agentos-sdk";
import chalk from "chalk";
import { CLI_NAME } from "./constants.js";
import { instanceLocation } from "./systems.js";

// Error handling ported from agno-cli/src/lib/errors.ts.
// Diagnostic messages adjusted to point at ixora's CLI surface.

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface ErrorContext {
  resource?: string;
  url?: string;
  /** The id the user passed (echoed back so they can spot typos quickly). */
  identifier?: string;
  /**
   * Suggested command for discovering valid identifiers, e.g.
   * `ixora agents list`. Appended to NotFoundError messages.
   */
  listCommand?: string;
  /**
   * True when --url was overridden at the command line. Switches the
   * connection-error hint to a plain reachability check.
   */
  viaOverrideUrl?: boolean;
  /** The resolved instance id (from `urlContext`); undefined for a `--url` target. */
  instanceId?: string;
  /** Text appended to a NotFoundError message, after the id. */
  detail?: string;
}

/**
 * Refusals from ixora's auth layer (the caller middleware and the `/auth`
 * routes). They print as the server words them, followed by the status and the
 * id: `<detail> (401 session_revoked)`.
 */
const AUTH_ERROR_IDS: ReadonlySet<string> = new Set([
  "authentication_required",
  "invalid_credentials",
  "session_revoked",
  "session_stale",
  "invalid_token",
  "service_account_owner_disabled",
  "service_account_exceeds_role",
  "schedule_owner_inactive",
  "schedule_owner_denied",
  "no_role",
  "invalid_code",
  "password_required",
  "weak_password",
  "insufficient_scope",
  "route_unmapped",
  "people_only",
  "user_not_found",
  "user_exists",
  "user_disabled",
  "last_admin",
  "cannot_remove_self",
  "bootstrap_admin",
  "service_account_name_taken",
  "service_account_exists",
  "service_account_not_found",
  "service_account_lifetime",
  "service_account_mint_moved",
  "system_service_account",
  "privileged_scopes",
  "authz_read_only",
  "role_not_found",
  "role_exists",
  "invalid_role_name",
  "invalid_scope",
  "scope_reserved",
  "role_locked",
  "role_default",
  "role_in_use",
  "role_not_builtin",
  "role_required",
  "role_exceeds_owner",
  "role_reserved",
  "auth_disabled",
  "rate_limited",
  "auth_unavailable",
]);

function signInCommand(ctx?: ErrorContext): string {
  return `ixora login -i ${ctx?.instanceId ?? "<instance>"}`;
}

function signInHint(ctx?: ErrorContext): string {
  return `Sign in with \`${signInCommand(ctx)}\`, or pass a service-account token with --key-stdin or IXORA_KEY.`;
}

/** agno's 401 for a request with no credential: its middleware answers before ixora's. */
const MISSING_CREDENTIAL = "Authorization header missing";

/**
 * An auth refusal, or agno's own `{detail}`-only 401/403 ("Token has expired",
 * "Insufficient permissions. Required scope(s): …", "Invalid or expired
 * service account token"), which prints verbatim with its status. Read by
 * shape, not class, so any error carrying `status` and `errorId` qualifies
 * (the SDK's, and `AuthRequestError` from the public `/auth` routes).
 */
function describeAuthRefusal(err: unknown, ctx?: ErrorContext): DescribedError | null {
  const { status, errorId, message: rawMessage } = (err ?? {}) as {
    status?: unknown;
    errorId?: unknown;
    message?: unknown;
  };
  if (typeof status !== "number" || typeof rawMessage !== "string") return null;
  const message = sanitizeServerMessage(rawMessage);
  if (typeof errorId !== "string") {
    if (status === 401 && message === MISSING_CREDENTIAL) {
      return { message: `${message}. ${signInHint(ctx)} (401)`, exitCode: 1 };
    }
    return status === 401 || status === 403
      ? { message: `${message} (${status})`, exitCode: 1 }
      : null;
  }
  if (!AUTH_ERROR_IDS.has(errorId)) return null;
  let text = message;
  if (errorId === "session_revoked") {
    const where = ctx?.instanceId ?? hostOf(ctx?.url) ?? "this instance";
    text = `Your sign-in on ${where} was revoked. Sign in again with \`${signInCommand(ctx)}\`.`;
  } else if (errorId === "authentication_required") {
    text = `${message.replace(/\.$/, "")}. ${signInHint(ctx)}`;
  }
  // agno and ixora word a missing scope the same way; only the status shows.
  const suffix = errorId === "insufficient_scope" ? `(${status})` : `(${status} ${errorId})`;
  return { message: `${text} ${suffix}`, exitCode: status >= 500 ? 2 : 1 };
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).host || undefined;
  } catch {
    return undefined;
  }
}

function isConnectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "ENOTFOUND")
    return true;
  if (err.message.includes("fetch failed")) return true;
  return false;
}

function isNetworkAPIError(err: unknown): boolean {
  return (
    err instanceof APIError &&
    err.status === 0 &&
    err.message.includes("Network error")
  );
}

/**
 * True when an error represents an HTTP 404 — whether raised as a typed
 * `NotFoundError`, a bare `APIError` with status 404, or the AgentOS backend's
 * habit of wrapping a 404 inside a 500 body prefixed `404:`. Lets callers
 * distinguish "resource genuinely missing" from other failures without
 * re-deriving the SDK's error taxonomy.
 */
export function isNotFoundError(err: unknown): boolean {
  if (err instanceof NotFoundError) return true;
  if (err instanceof APIError && err.status === 404) return true;
  if (err instanceof InternalServerError) return /^404:\s*/.test(err.message);
  return false;
}

/**
 * Error context for a failed `continue`. The route answers 404 for a missing
 * agent, team or workflow, and also ("No runs found for run ID <id>") for a
 * run the caller cannot see: another user's run, or a wrong run or session
 * id. The second names the run, keeps the server's words and states the
 * owner rule.
 */
export function continueErrorContext(
  err: unknown,
  resource: string,
  identifier: string | undefined,
  listCommand: string,
  runId: string | undefined,
): ErrorContext {
  const message = err instanceof Error ? err.message : "";
  if (isNotFoundError(err) && /\b(no runs found|run not found)\b/i.test(message)) {
    return {
      resource: "Run",
      identifier: runId,
      detail: `The server said: ${sanitizeServerMessage(message)}. Only the user a run belongs to can continue it; check the run id and --session-id.`,
    };
  }
  return { resource, identifier, listCommand };
}

/**
 * True when the SDK gave up waiting for a response: it raises a status-0
 * `APIError("Request timed out after <n>ms")`. Lets long-blocking commands
 * say what the server is still doing instead of the generic `API error (0)`.
 */
export function isTimeoutError(err: unknown): boolean {
  return (
    err instanceof APIError &&
    err.status === 0 &&
    /timed out/i.test(err.message)
  );
}

/**
 * FastAPI validation items as `field: message`. Their `input` and `ctx` are
 * never shown: they echo what was sent, which can be a password.
 */
function validationItems(detail: unknown[]): string[] {
  return detail.map((item) => {
    const d = (item ?? {}) as { loc?: unknown; msg?: unknown };
    // d.loc is typically ["body", "<field>", ...]. When the error is on the
    // body as a whole (loc=["body"]), slice(1).join(".") collapses to "" —
    // which would render as a bare "- : ..." line. Fall back through
    // `raw -> first loc element -> "request body"` so we never emit an empty
    // field name.
    const loc = Array.isArray(d.loc) ? d.loc.map(String) : [];
    const field = loc.slice(1).join(".") || loc[0] || "request body";
    return `${field}: ${typeof d.msg === "string" ? d.msg : "invalid"}`;
  });
}

/** C0 and C1 control characters other than tab and newline: terminal escapes a server's text must not carry. */
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * A server's error text as the CLI prints it: a JSON body is reduced to its
 * `detail` (a validation list to field and message only), and control
 * characters other than tab and newline are removed. The text is printed
 * whole. Every 4xx/5xx body the CLI shows goes through here.
 */
export function sanitizeServerMessage(message: string): string {
  let text = message;
  try {
    const parsed: unknown = JSON.parse(message);
    if (parsed && typeof parsed === "object") {
      const detail = (parsed as { detail?: unknown }).detail;
      text = Array.isArray(detail)
        ? validationItems(detail).join("; ")
        : typeof detail === "string"
          ? detail
          : "(the response had no detail)";
    }
  } catch {
    // plain text
  }
  return text.replace(CONTROL_CHARACTERS, "");
}

function formatValidationError(message: string): string {
  try {
    const parsed = JSON.parse(message);
    if (parsed && Array.isArray(parsed.detail)) {
      const lines = validationItems(parsed.detail).map((line) => `  - ${line}`);
      return `Validation error:\n${lines.join("\n")}`;
    }
  } catch {
    /* not JSON */
  }
  return `Validation error: ${sanitizeServerMessage(message)}`;
}

function writeErr(msg: string): void {
  process.stderr.write(`${chalk.red("Error:")} ${msg}\n`);
}

/**
 * Render a NotFoundError message that echoes the bad id and suggests a
 * discovery command when the call site provides one. Falls back to the
 * pre-existing terse form when no context is supplied so legacy call sites
 * keep working until they're updated.
 */
function formatNotFound(ctx?: ErrorContext): string {
  const what = ctx?.resource ?? "Resource";
  const id = ctx?.identifier;
  const base = id ? `${what} '${id}' not found.` : `${what} not found.`;
  const head = ctx?.detail ? `${base} ${ctx.detail}` : base;
  if (!ctx?.listCommand) return head;
  return `${head} Run \`${ctx.listCommand}\` to see available IDs.`;
}

/**
 * The connection-error hint, by what the user is targeting: an arbitrary
 * --url, a local instance (runs from the release compose file) or a remote one.
 */
function formatConnectionError(ctx?: ErrorContext): string {
  const target = ctx?.url ? ` to ${ctx.url}` : "";
  const probe = ctx?.url ? ` (e.g. \`curl ${ctx.url}/health\`)` : "";
  if (ctx?.viaOverrideUrl && ctx?.url) {
    return `Cannot connect${target} -- verify the URL is reachable${probe}.`;
  }
  if (ctx?.url && instanceLocation(ctx.url) === "local") {
    return `Cannot connect${target} -- is the local instance running? Check with \`docker compose ps\` or \`podman compose ps\` in its folder.`;
  }
  return `Cannot connect${target} -- verify the instance's AgentOS is up${probe}.`;
}

/**
 * Recover the real HTTP status from server-side error messages of the
 * form "404: <detail>" or "400: <detail>" that the AgentOS backend wraps
 * in a 500 response. Returns null when the prefix is absent so callers
 * fall back to the generic InternalServerError handling.
 */
function reclassifyInternalServerError(
  err: InternalServerError,
  ctx?: ErrorContext,
): { message: string; exitCode: number } | null {
  const match = /^(\d{3}):\s*(.*)$/s.exec(sanitizeServerMessage(err.message));
  if (!match) return null;
  const status = Number.parseInt(match[1] ?? "", 10);
  const detail = (match[2] ?? "").trim();
  if (!detail) return null;
  if (status === 404) {
    // Prefer the detail from the server, but layer on the listCommand
    // breadcrumb the call site provided.
    const hint = ctx?.listCommand
      ? ` Run \`${ctx.listCommand}\` to see available IDs.`
      : "";
    return { message: `${detail}.${hint}`, exitCode: 1 };
  }
  if (status >= 400 && status < 500) {
    return { message: detail, exitCode: 1 };
  }
  return null;
}

/**
 * agno >= 3.0 validates a table's schema on first read and raises
 * MigrationRequiredError, which reaches the wire in one of two shapes. A route
 * that wraps it (`GET /metrics`) answers a 500 whose detail ends by pointing
 * at `POST /databases/all/migrate` (agno's non-migratable sibling,
 * `schema_mismatch_error`, deliberately omits the route). A route that lets it
 * escape (`GET /sessions` and most others) answers
 * `Internal server error (MigrationRequiredError)` with
 * `error_id: "migration_required_error"` — but only when the server's
 * exception handlers emit agno's error identity (ixora: ixora-ai/ixora#244;
 * before that an escaped error is a plain-text `Internal Server Error` with
 * nothing to key on). Either signal means the fix is a migration.
 */
function formatMigrationRequired(err: InternalServerError): string | null {
  const isMigrationRequired =
    err.errorId === "migration_required_error" ||
    err.message.includes("/databases/all/migrate");
  if (!isMigrationRequired) return null;
  const table = /Table (\S+) (?:has an invalid schema|was written by an older version)/.exec(err.message)?.[1];
  const where = table ? ` (table ${table})` : "";
  return `Database schema is behind this AgentOS version${where}. Run \`ixora databases migrate --all\`, then retry.`;
}

/**
 * Refusals about an agent's database sources (ixora-tb): the server's message
 * names what is wrong, so it prints bare, before the 400/422/5xx branches
 * would prefix it, with a hint on what to do. 502 `toolbox_unavailable` is a
 * system fault (exit 2); the rest are the user's to fix (exit 1).
 */
/** PLAN.md 7.4's hint for 409 `connection_in_use`, also printed by `connections remove`. */
export const CONNECTION_IN_USE_HINT =
  "Point the agents at another connection first: ixora agents apply <manifest> --connection <source>=<name>";

const SOURCE_REFUSALS: Record<
  string,
  { exitCode: number; hint?: (agent?: string, message?: string) => string | undefined }
> = {
  secret_missing: {
    exitCode: 1,
    hint: () => "Export each name before `ixora agents apply`, or run it in a terminal to be asked.",
  },
  secret_invalid: { exitCode: 1 },
  source_pin_required: {
    exitCode: 1,
    hint: () =>
      "Run `ixora agents apply` in a terminal to check the certificate, or pass --trust <source>=sha256:… (or --yes), or add fingerprint: to the source.",
  },
  sqlite_admin_only: { exitCode: 1 },
  // A source type that signs in as the instance's own cloud identity (a
  // Google type such as bigquery): only an admin declares or uses one.
  source_admin_only: { exitCode: 1 },
  source_host_refused: { exitCode: 1 },
  toolbox_rejected: { exitCode: 1 },
  tool_error: { exitCode: 1 },
  // 404s that name a tool or a source type, not the agent: without this they
  // would read as "Agent '<id>' not found".
  tool_not_found: {
    exitCode: 1,
    hint: (agent) => `List the agent's tools: ixora agents sources ${agent ?? "<agent>"}`,
  },
  type_not_found: { exitCode: 1 },
  toolbox_not_installed: {
    exitCode: 1,
    hint: () => "This instance's image has no MCP Toolbox binary; only type: ibmi sources run on it.",
  },
  toolbox_unavailable: {
    exitCode: 2,
    // Outside an agent command (a team run) the failing agent is named only in
    // the message, so there is no hint.
    hint: (agent) => (agent ? `Check the agent's sources: ixora agents sources check ${agent}` : undefined),
  },
  connection_managed: {
    exitCode: 1,
    hint: () =>
      "This connection belongs to an agent. Change it with ixora agents apply, or remove it with ixora agents delete",
  },
  sources_changed: { exitCode: 1 },
  // Named sources (ixora-tb phase 2): the hint texts are fixed by PLAN.md 7.4.
  source_connection_not_found: {
    exitCode: 1,
    hint: () =>
      "List the connections you may name: ixora connections list. Or map the source: ixora agents apply <manifest> --connection <source>=<name>",
  },
  source_type_mismatch: {
    exitCode: 1,
    hint: () => "The source's type must be the connection's type: ixora connections get <name>",
  },
  source_access_widened: {
    exitCode: 1,
    hint: () => "A manifest can only narrow access. Remove access: read_write, or use a read_write connection",
  },
  remap_unknown_source: { exitCode: 1 },
  lend_confirmation_required: { exitCode: 1, hint: () => "Pass --yes to confirm" },
  agent_needs_apply: { exitCode: 1, hint: () => "Apply the agent's manifest again: ixora agents apply <manifest>" },
  connection_in_use: { exitCode: 1, hint: () => CONNECTION_IN_USE_HINT },
  // Team manifests (ixora-tb phase 3): the server's sentence names the id and
  // what to do; `teams apply` adds the restore command to team_archived.
  team_id_taken: { exitCode: 1 },
  team_archived: { exitCode: 1 },
  // A team run, continue or apply: the sentence names the member and the
  // scope (agents:<member>:run), which the hint repeats as the fix.
  member_run_denied: {
    exitCode: 1,
    hint: (_agent, message) => {
      const scope = /\bagents:[^:\s]+:run\b/.exec(message ?? "")?.[0];
      return scope ? `Ask an admin for a role that holds ${scope}: ixora roles edit <role> --add ${scope}` : undefined;
    },
  },
  // A schedule's or a Company Task's run with no owner, of a stored agent or team.
  run_owner_required: { exitCode: 1 },
  agent_needs_conversion: {
    exitCode: 1,
    hint: () =>
      "Write the agent as an ixora/v3 manifest with a sources: block and apply it: ixora agents apply <manifest>",
  },
  // IBM i on the same path (ixora-tb phase 2, S4).
  tool_needs_approval: {
    exitCode: 1,
    hint: () => "This tool pauses for approval. Run it through the agent: ixora agents run <agent> '<message>'",
  },
  source_connection_gone: {
    exitCode: 1,
    hint: () =>
      "Apply the agent's manifest again and name a connection: ixora agents apply <manifest> --connection <source>=<name>",
  },
  // Override on a run, `agents run --connection` (ixora-tb phase 2, S5).
  override_not_allowed: { exitCode: 1 },
  override_people_only: { exitCode: 1 },
  override_type_mismatch: {
    exitCode: 1,
    hint: (agent) => `See the agent's sources and their types: ixora agents sources ${agent ?? "<agent>"}`,
  },
  override_unknown_source: {
    exitCode: 1,
    hint: (agent) => `See the agent's sources and their types: ixora agents sources ${agent ?? "<agent>"}`,
  },
  override_personal_toolkit: {
    exitCode: 1,
    hint: () => "Override is off while the agent uses a personal toolkit",
  },
  // A 400 the server words fully (a team or workflow run, a continue, or a
  // background run); without this entry it would print as "Invalid request: …".
  override_not_supported: { exitCode: 1 },
  override_connection_gone: {
    exitCode: 1,
    hint: () => "The connection this run was started on is gone. Start the run again",
  },
  // Toolbox processes and explore on Toolbox types (ixora-tb phase 2, S6).
  // A 503: the instance is busy, not the user's to fix, so exit 2 as for
  // toolbox_unavailable. The server's sentence says what is busy (every
  // process, or one process's call slots) and to try again, so no hint.
  toolbox_at_capacity: { exitCode: 2 },
  // `explore` fills in its -c connection (src/agentos/explore.ts).
  explore_ibmi_only: {
    exitCode: 1,
    hint: (connection) =>
      `Where this connection's type has execute_sql, use: ixora explore -c ${connection ?? "<connection>"} sql '<statement>'`,
  },
};

export function describeSourceRefusal(err: unknown, agent?: string): DescribedError | null {
  if (!(err instanceof APIError) || !err.errorId) return null;
  const refusal = SOURCE_REFUSALS[err.errorId];
  if (!refusal) return null;
  const message = sanitizeServerMessage(err.message);
  const hint = refusal.hint?.(agent, message);
  return { message: hint ? `${message}\n  ${hint}` : message, exitCode: refusal.exitCode };
}

/**
 * Centralised error handler that maps SDK errors to actionable CLI messages.
 * Sets exit codes: 1 for user errors, 2 for system errors.
 */
export interface DescribedError {
  message: string;
  /** 1 = user/input error, 2 = system fault. */
  exitCode: number;
}

/**
 * Map an error to its user-facing message + exit code WITHOUT printing or
 * exiting. handleError is the terminal wrapper every command uses; the chat
 * TUI renders the same messages in-transcript instead of exiting.
 */
export function describeError(err: unknown, ctx?: ErrorContext): DescribedError {
  const auth = describeAuthRefusal(err, ctx);
  if (auth) return auth;
  const source = describeSourceRefusal(err, ctx?.resource === "Agent" ? ctx.identifier : undefined);
  if (source) return source;
  if (err instanceof NotFoundError) {
    return { message: formatNotFound(ctx), exitCode: 1 };
  }
  if (err instanceof BadRequestError) {
    return { message: `Invalid request: ${sanitizeServerMessage(err.message)}`, exitCode: 1 };
  }
  if (err instanceof UnprocessableEntityError) {
    return { message: formatValidationError(err.message), exitCode: 1 };
  }
  if (err instanceof RateLimitError) {
    // A 429 with an `error_id` (e.g. `run_continue_limit`: too many continues
    // in flight) says when to retry; keep its message.
    if (err.errorId) {
      return {
        message: `${sanitizeServerMessage(err.message)} (429 ${err.errorId})`,
        exitCode: 2,
      };
    }
    return { message: "Rate limited. Wait and retry.", exitCode: 2 };
  }
  if (err instanceof InternalServerError) {
    const migration = formatMigrationRequired(err);
    if (migration) {
      return { message: migration, exitCode: 2 };
    }
    // The AgentOS backend frequently dresses 4xx errors as 500s with bodies
    // like "404: No database found with id 'x'" or "400: Invalid start_time".
    // Recover the real status from the prefix so exit codes and hints match.
    const reclassified = reclassifyInternalServerError(err, ctx);
    if (reclassified) {
      return { message: reclassified.message, exitCode: reclassified.exitCode };
    }
    return {
      message: `Server error: ${sanitizeServerMessage(err.message)}\nRun \`${CLI_NAME} status\` for diagnostics.`,
      exitCode: 2,
    };
  }
  if (err instanceof RemoteServerUnavailableError) {
    // A 503 means the server responded but a subsystem is unavailable (e.g. a
    // missing optional dependency). Surface the backend detail instead of
    // masking every 503 as a generic outage — a truly-down server surfaces as
    // a connection error in the next branch, not a 503.
    const detail = sanitizeServerMessage(err.message ?? "").trim();
    return {
      message: detail
        ? `Server unavailable: ${detail}`
        : `Server unavailable. Is the instance running? \`${CLI_NAME} status\``,
      exitCode: 2,
    };
  }
  if (isConnectionError(err) || isNetworkAPIError(err)) {
    return { message: formatConnectionError(ctx), exitCode: 2 };
  }
  // A refusal that carries an `error_id` (every ixora route's refusals, e.g.
  // the run guard's `connection_owner_disabled`, `connection_in_use`,
  // `credential_unreadable`) and that no branch above words better: its
  // detail says what to fix, so it prints without the HTTP prefix.
  if (err instanceof APIError && err.errorId && err.status >= 400 && err.status < 500) {
    return { message: sanitizeServerMessage(err.message), exitCode: 1 };
  }
  if (err instanceof APIError) {
    return {
      message: `API error (${err.status}): ${sanitizeServerMessage(err.message)}`,
      exitCode: err.status >= 500 ? 2 : 1,
    };
  }
  if (err instanceof ConfigError) {
    return { message: err.message, exitCode: 1 };
  }
  return {
    message: err instanceof Error ? err.message : String(err),
    exitCode: 2,
  };
}

export function handleError(err: unknown, ctx?: ErrorContext): never {
  const described = describeError(err, ctx);
  writeErr(described.message);
  process.exitCode = described.exitCode;
  process.exit();
}
