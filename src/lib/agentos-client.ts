import { AgentOSClient } from "@worksofadam/agentos-sdk";
import type { Command } from "commander";
import { getAgentOSContext } from "./agentos-context.js";

// Module-level client cache. Reused across commands within a single CLI
// invocation (same lifecycle as agno-cli's upstream cache).
let _client: AgentOSClient | null = null;

/**
 * Get or create the SDK client.
 *
 * The resolver (preAction hook) has already populated the AgentOS context
 * with {baseUrl, securityKey, timeout}. Per-command --url/--key/--timeout
 * flags can still override individual fields at call time.
 */
export function getClient(cmd?: Command): AgentOSClient {
  if (_client) return _client;

  const ctx = getAgentOSContext();
  let baseUrl = ctx.baseUrl;
  let apiKey = ctx.securityKey;
  let timeout = ctx.timeout;
  let connection = ctx.connection;

  if (cmd) {
    const globals = cmd.optsWithGlobals();
    if (typeof globals.url === "string") baseUrl = globals.url;
    if (typeof globals.key === "string") apiKey = globals.key;
    if (typeof globals.timeout === "number") timeout = globals.timeout;
    if (typeof globals.connection === "string") connection = globals.connection;
  }

  _client = new AgentOSClient({
    baseUrl,
    apiKey,
    timeout: timeout * 1000, // seconds -> milliseconds
    // Route IBM i tool calls to the selected connection (ibmi auth mode).
    // The SDK applies headers to every request; harmless against non-ibmi
    // targets (the platform ignores the header).
    ...(connection ? { headers: { "X-System-Connection": connection } } : {}),
  });
  return _client;
}

/**
 * Get the resolved AgentOS base URL for the current command.
 * Used to provide URL context in error messages.
 */
export function getBaseUrl(cmd?: Command): string {
  const ctx = getAgentOSContext();
  if (cmd) {
    const globals = cmd.optsWithGlobals();
    if (typeof globals.url === "string") return globals.url;
  }
  return ctx.baseUrl;
}

/**
 * True when the user passed --url on the command line. Connection-error
 * hints check this to avoid recommending `ixora stack status` (which only
 * diagnoses configured systems, not arbitrary URLs).
 */
export function isUrlOverridden(cmd?: Command): boolean {
  if (!cmd) return false;
  return typeof cmd.optsWithGlobals().url === "string";
}

/**
 * Build the shared transport-level fields every `handleError` call site
 * passes: the resolved URL and whether it came from a --url override.
 * Spread into the rest of the ErrorContext at the call site.
 */
export function urlContext(cmd?: Command): {
  url: string;
  viaOverrideUrl: boolean;
} {
  return { url: getBaseUrl(cmd), viaOverrideUrl: isUrlOverridden(cmd) };
}

/**
 * Reset the cached client. Exported for testing.
 */
export function resetClient(): void {
  _client = null;
}
