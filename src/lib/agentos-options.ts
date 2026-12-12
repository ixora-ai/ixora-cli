import { InvalidArgumentError, Option } from "commander";
import type { Scope } from "./agent-manifest.js";
import { ConfigError } from "./agentos-errors.js";

// Shared option coercers for the ported agno command tree. Commander renders
// an InvalidArgumentError as `error: option '--limit <n>' argument 'abc' is
// invalid. <message>` and applyOutputConfig normalizes the prefix to the
// CLI-wide `Error:` convention (exit 1). Validating here — client-side,
// before any network call — matters: against an unreachable instance a bad
// value would otherwise round-trip and surface as a misleading connection
// error instead of an input error.

function parseStrictInt(value: string): number {
  // parseInt("5x") === 5 — reject trailing garbage outright.
  if (!/^\+?\d+$/.test(value.trim())) {
    throw new InvalidArgumentError("Must be an integer.");
  }
  return Number.parseInt(value, 10);
}

/** Coercer for counts that must be at least 1 (--limit, --page, --interval). */
export function parsePositiveInt(value: string): number {
  const n = parseStrictInt(value);
  if (n < 1) {
    throw new InvalidArgumentError("Must be a positive integer.");
  }
  return n;
}

/** Coercer for 0-legal counts (--last-event-index, --max-retries, --warmup-runs). */
export function parseNonNegativeInt(value: string): number {
  const n = parseStrictInt(value);
  if (n < 0) {
    throw new InvalidArgumentError("Must be zero or a positive integer.");
  }
  return n;
}

/** Coercer for --timeout: a number of seconds above zero. */
export function parsePositiveSeconds(value: string): number {
  const n = Number(value.trim());
  if (value.trim() === "" || !Number.isFinite(n) || n <= 0) {
    throw new InvalidArgumentError("Must be a number of seconds above zero.");
  }
  return n;
}

/** Coercer for an evaluation threshold: an integer from 1 to 10. */
export function parseThreshold(value: string): number {
  const n = parseStrictInt(value);
  if (n < 1 || n > 10) {
    throw new InvalidArgumentError("Must be an integer from 1 to 10.");
  }
  return n;
}

// ── Skill and toolkit scopes ─────────────────────────────────────────────
// Every skill and toolkit lives in one scope; a bare name resolves for the
// caller, most specific first: personal → instance → builtin.

/** Every scope, for the flags that address or filter an existing item. */
export const SCOPES: readonly Scope[] = ["personal", "instance", "builtin"];
/** The scopes a push or add writes to (builtin comes with the image). */
export const WRITE_SCOPES: readonly Scope[] = ["personal", "instance"];

export function scopeOption(description: string, choices: readonly Scope[] = SCOPES): Option {
  return new Option("--scope <scope>", description).choices(choices);
}

export interface ScopeFlags {
  scope?: string;
  owner?: string;
  all?: boolean;
}

/**
 * `scope`, `owner` and `all` query parameters for `/skills` and `/toolkits`.
 * `--owner` names a person's personal item (any member for skills, admins
 * for toolkits), so it sends `scope=personal` and refuses any other `--scope`.
 */
export function scopeParams(flags: ScopeFlags): URLSearchParams {
  const params = new URLSearchParams();
  if (flags.owner !== undefined) {
    if (flags.scope !== undefined && flags.scope !== "personal") {
      throw new ConfigError(`--owner names a personal item; drop --scope ${flags.scope}.`);
    }
    params.set("scope", "personal");
    params.set("owner", flags.owner);
  } else if (flags.scope !== undefined) {
    params.set("scope", flags.scope);
  }
  if (flags.all) params.set("all", "true");
  return params;
}

/** `path` with the scope query string, if any. */
export function withScope(path: string, flags: ScopeFlags): string {
  const query = scopeParams(flags).toString();
  return query ? `${path}?${query}` : path;
}
