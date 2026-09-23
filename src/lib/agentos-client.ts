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

  const { baseUrl, apiKey, timeout } = clientOptions(cmd);
  _client = new AgentOSClient({
    baseUrl,
    apiKey,
    timeout: timeout * 1000, // seconds -> milliseconds
  });
  return _client;
}

/**
 * Build a one-off client whose request timeout is `timeoutSeconds`, for the
 * few calls whose server contract blocks longer than the shared default
 * (`schedules trigger` waits for the run to finish). Not cached: the shared
 * client keeps the resolved / `--timeout` value for everything else.
 */
export function getClientWithTimeout(
  cmd: Command,
  timeoutSeconds: number,
): AgentOSClient {
  const { baseUrl, apiKey } = clientOptions(cmd);
  return new AgentOSClient({
    baseUrl,
    apiKey,
    timeout: timeoutSeconds * 1000,
  });
}

/** True when the user bounded the wait themselves with `--timeout`. */
export function hasExplicitTimeout(cmd: Command): boolean {
  return typeof cmd.optsWithGlobals().timeout === "number";
}

function clientOptions(cmd?: Command): {
  baseUrl: string;
  apiKey?: string;
  timeout: number;
} {
  const ctx = getAgentOSContext();
  let baseUrl = ctx.baseUrl;
  let apiKey = ctx.securityKey;
  let timeout = ctx.timeout;

  if (cmd) {
    const globals = cmd.optsWithGlobals();
    if (typeof globals.url === "string") baseUrl = globals.url;
    if (typeof globals.key === "string") apiKey = globals.key;
    if (typeof globals.timeout === "number") timeout = globals.timeout;
  }

  return { baseUrl, apiKey, timeout };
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
 * The instance a command acts on, as mutating commands name it in their
 * human output (`… on <instance>`): the resolved instance id, or the
 * `host:port` of a `--url` override.
 */
export function instanceLabel(cmd?: Command): string {
  const id = getAgentOSContext().instanceId;
  if (id) return id;
  const url = getBaseUrl(cmd);
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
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
 * passes: the resolved URL, whether it came from a --url override, and the
 * resolved instance kind (so connection hints don't point external/workspace
 * users at `ixora stack status`). Spread into the rest of the ErrorContext
 * at the call site.
 */
export function urlContext(cmd?: Command): {
  url: string;
  viaOverrideUrl: boolean;
  instanceKind?: "stack" | "external" | "workspace";
} {
  return {
    url: getBaseUrl(cmd),
    viaOverrideUrl: isUrlOverridden(cmd),
    instanceKind: getAgentOSContext().kind,
  };
}

/**
 * Reset the cached client. Exported for testing.
 */
export function resetClient(): void {
  _client = null;
}
