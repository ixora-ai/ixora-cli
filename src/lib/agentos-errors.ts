import {
  APIError,
  AuthenticationError,
  BadRequestError,
  InternalServerError,
  NotFoundError,
  RateLimitError,
  RemoteServerUnavailableError,
  UnprocessableEntityError,
} from "@worksofadam/agentos-sdk";
import chalk from "chalk";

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
   * True when --url was overridden at the command line. Used to switch the
   * connection-error hint away from `ixora stack status` (which only checks
   * configured systems, not arbitrary URLs).
   */
  viaOverrideUrl?: boolean;
  /**
   * Kind of the resolved instance (from `urlContext`). Connection-error
   * hints branch on it: `ixora stack status` only diagnoses stack
   * instances, so external/workspace targets get their own hint.
   */
  instanceKind?: "stack" | "external" | "workspace";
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

function formatValidationError(message: string): string {
  try {
    const parsed = JSON.parse(message);
    if (parsed && Array.isArray(parsed.detail)) {
      const lines = parsed.detail.map(
        (d: { loc?: string[]; msg?: string }) => {
          // d.loc is typically ["body", "<field>", ...]. When the error is on
          // the body as a whole (loc=["body"]), slice(1).join(".") collapses
          // to "" — which would render as a bare "- : ..." line. Fall back
          // through `raw -> first loc element -> "request body"` so we never
          // emit an empty field name.
          const raw = d.loc?.slice(1).join(".") ?? "";
          const field = raw || d.loc?.[0] || "request body";
          return `  - ${field}: ${d.msg ?? "invalid"}`;
        },
      );
      return `Validation error:\n${lines.join("\n")}`;
    }
  } catch {
    /* not JSON */
  }
  return `Validation error: ${message}`;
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
  const head = id ? `${what} '${id}' not found.` : `${what} not found.`;
  if (!ctx?.listCommand) return head;
  return `${head} Run \`${ctx.listCommand}\` to see available IDs.`;
}

/**
 * Switch the connection-error hint based on what the user is targeting.
 * `ixora stack status` only diagnoses stack instances, so it's misleading
 * for an arbitrary --url, an external instance, or a workspace.
 */
function formatConnectionError(ctx?: ErrorContext): string {
  const target = ctx?.url ? ` to ${ctx.url}` : "";
  if (ctx?.viaOverrideUrl && ctx?.url) {
    return `Cannot connect${target} -- verify the URL is reachable (e.g. \`curl ${ctx.url}/health\`).`;
  }
  if (ctx?.instanceKind === "external") {
    const probe = ctx?.url ? ` (e.g. \`curl ${ctx.url}/health\`)` : "";
    return `Cannot connect${target} -- the instance is external; verify its AgentOS is up${probe}.`;
  }
  if (ctx?.instanceKind === "workspace") {
    return `Cannot connect${target} -- is the workspace up? Run \`ixora workspace up\` from its directory, or check \`ixora instances list\`.`;
  }
  return `Cannot connect${target} -- is the instance running? Try \`ixora stack status\`.`;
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
  const match = /^(\d{3}):\s*(.*)$/s.exec(err.message);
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
 * exception handlers emit agno's error identity (ixora: ibmi-agi/ixora#244;
 * before that an escaped error is a plain-text `Internal Server Error` with
 * nothing to key on). Either signal means the fix is a migration, not
 * `ixora stack status`.
 */
function formatMigrationRequired(err: InternalServerError): string | null {
  const isMigrationRequired =
    err.errorId === "migration_required_error" ||
    err.message.includes("/databases/all/migrate");
  if (!isMigrationRequired) return null;
  const table = /Table (\S+) has an invalid schema/.exec(err.message)?.[1];
  const where = table ? ` (table ${table})` : "";
  return `Database schema is behind this AgentOS version${where}. Run \`ixora databases migrate --all\`, then retry.`;
}

/**
 * Instance refusals (`error_id`) whose message already says what to run, so
 * they print without the `API error (<status>):` prefix: the run guard's 409
 * for an agent with unbound profile slots (it names the bind command), and the
 * definition guard's 409 for an edit to a manifest-defined agent.
 */
const SELF_EXPLAINING_REFUSALS: ReadonlySet<string> = new Set([
  "profile_unbound",
  "definition_managed",
]);

/**
 * Centralised error handler that maps SDK errors to actionable CLI messages.
 * Sets exit codes: 1 for user errors, 2 for system errors.
 */
export interface DescribedError {
  message: string;
  /** 1 = user/input error, 2 = system/stack fault. */
  exitCode: number;
}

/**
 * Map an error to its user-facing message + exit code WITHOUT printing or
 * exiting. handleError is the terminal wrapper every command uses; the chat
 * TUI renders the same messages in-transcript instead of exiting.
 */
export function describeError(err: unknown, ctx?: ErrorContext): DescribedError {
  if (err instanceof AuthenticationError) {
    return {
      message:
        "Authentication failed: the instance needs a valid access token (SYSTEM_<ID>_AGENTOS_KEY in ~/.ixora/.env). A stack instance's admin token is generated by `ixora stack start` when missing; for any other instance, ask an admin for one (`ixora tokens create`) and store it with `ixora stack config set SYSTEM_<ID>_AGENTOS_KEY <token>`.",
      exitCode: 1,
    };
  }
  if (err instanceof NotFoundError) {
    return { message: formatNotFound(ctx), exitCode: 1 };
  }
  if (err instanceof BadRequestError) {
    return { message: `Invalid request: ${err.message}`, exitCode: 1 };
  }
  if (err instanceof UnprocessableEntityError) {
    return { message: formatValidationError(err.message), exitCode: 1 };
  }
  if (err instanceof RateLimitError) {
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
      message: `Server error: ${err.message}\nRun \`ixora stack status\` for diagnostics.`,
      exitCode: 2,
    };
  }
  if (err instanceof RemoteServerUnavailableError) {
    // A 503 means the server responded but a subsystem is unavailable (e.g. a
    // missing optional dependency). Surface the backend detail instead of
    // masking every 503 as a generic outage — a truly-down server surfaces as
    // a connection error in the next branch, not a 503.
    const detail = err.message?.trim();
    return {
      message: detail
        ? `Server unavailable: ${detail}`
        : "Server unavailable. Is the instance running? `ixora stack status`",
      exitCode: 2,
    };
  }
  if (isConnectionError(err) || isNetworkAPIError(err)) {
    return { message: formatConnectionError(ctx), exitCode: 2 };
  }
  if (err instanceof APIError && err.status === 403) {
    const isAdmin = err.message.toLowerCase().includes("admin");
    return {
      message: isAdmin
        ? "This operation requires an admin token. Check which user your token acts as with `ixora whoami`."
        : "Access denied. Check which user your token acts as with `ixora whoami`.",
      exitCode: 1,
    };
  }
  if (err instanceof APIError && SELF_EXPLAINING_REFUSALS.has(err.errorId ?? "")) {
    return { message: err.message, exitCode: 1 };
  }
  if (err instanceof APIError) {
    return {
      message: `API error (${err.status}): ${err.message}`,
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
