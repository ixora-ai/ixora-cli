import { confirm, password } from "@inquirer/prompts";
import { ConfigError } from "./agentos-errors.js";

// Shared by the instance-administration commands (`connections`, `secrets`,
// `login`, `users`, `service-accounts`): JSON request bodies, secrets typed at
// a masked prompt or piped on stdin, and timestamps in tables.

/**
 * `client.request()` options for a JSON body. Pass the raw object: the SDK
 * stringifies it itself (a pre-stringified body double-encodes → server 422).
 */
export function jsonBody(body: unknown): {
  body: BodyInit;
  headers: Record<string, string>;
} {
  return {
    body: body as unknown as BodyInit,
    headers: { "Content-Type": "application/json" },
  };
}

/**
 * Read a secret piped on stdin, dropping one trailing newline (`\n` or
 * `\r\n`) the way `docker login --password-stdin` does. `flag` names the
 * option in errors: a terminal stdin would wait for Ctrl-D, and an empty
 * value is never a valid secret.
 */
export async function readStdinSecret(flag: string): Promise<string> {
  if (process.stdin.isTTY) {
    throw new ConfigError(
      `${flag} reads the value from stdin. Pipe it in, e.g. \`printf '%s' "$VALUE" | ixora … ${flag}\`.`,
    );
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  const value = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  if (!value) throw new ConfigError(`${flag}: nothing was piped on stdin.`);
  return value;
}

// Prompts render on stderr so a piped stdout (`-o json`) stays parseable.

/** Masked prompt for a secret; the caller has checked stdin is a terminal. */
export async function promptSecret(message: string): Promise<string> {
  return password(
    {
      message,
      mask: "*",
      validate: (value) => (value ? true : "A value is required"),
    },
    { output: process.stderr },
  );
}

/** Yes/no prompt that defaults to no. */
export async function confirmPrompt(message: string): Promise<boolean> {
  return confirm({ message, default: false }, { output: process.stderr });
}

/**
 * Ctrl+C / Esc at an @inquirer prompt. Actions rethrow it so the entry
 * point exits 130 quietly instead of `handleError` reporting a failure.
 */
export function isPromptCancellation(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return name === "ExitPromptError" || name === "AbortPromptError";
}

/**
 * ISO timestamp or epoch seconds (agno's service-account times) →
 * `2026-09-23 14:03` in UTC; `fallback` when null or unparseable.
 */
export function formatMinute(value: unknown, fallback = "-"): string {
  const ms =
    typeof value === "number" ? value * 1000 : typeof value === "string" ? Date.parse(value) : NaN;
  if (Number.isNaN(ms)) return fallback;
  return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
}

/** ISO timestamp → `2026-09-23T10:22:05Z`; `fallback` when null or unparseable. */
export function formatTimestamp(value: unknown, fallback = ""): string {
  if (typeof value !== "string") return fallback;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return fallback;
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}
