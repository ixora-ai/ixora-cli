import { InvalidArgumentError } from "commander";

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
