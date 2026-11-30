import { AgentOSClient } from "@worksofadam/agentos-sdk";
import type { Command } from "commander";
import { getAgentOSContext, type ResolvedAgentOSContext } from "./agentos-context.js";
import {
  bearerForSignInKey,
  isSignInKey,
  type CredentialTarget,
} from "./agentos-auth.js";
import { assertSecureTransport } from "./transport.js";
import { readStdinSecret } from "./agentos-admin.js";
import { ConfigError } from "./agentos-errors.js";

// Module-level client cache. Reused across commands within a single CLI
// invocation (same lifecycle as agno-cli's upstream cache).
let _client: AgentOSClient | null = null;

type RequestArgs = Parameters<AgentOSClient["request"]>;
type StreamArgs = Parameters<AgentOSClient["requestStream"]>;

/** A 401 that a fresh JWT can fix; `session_revoked` means the sign-in itself is gone. */
function isStaleJwt(err: unknown): boolean {
  const { status, errorId } = (err ?? {}) as { status?: unknown; errorId?: unknown };
  return status === 401 && errorId !== "session_revoked";
}

/** Methods the SDK may send again after a 5xx, a 429 or a network error. */
const RETRYABLE_METHODS = new Set(["GET", "HEAD"]);

/**
 * The SDK client with the credential rule (`lib/agentos-auth.ts`): a sign-in
 * key is exchanged for a JWT sent on every call; any other credential is the
 * SDK's own bearer. A 401 on a call made with an exchanged JWT drops the
 * cache, exchanges once more, and retries the call once. No call goes out
 * over plain http to a remote host (`assertSecureTransport`).
 *
 * Only GET and HEAD use the SDK's automatic retries. Any other method is
 * sent once: a 5xx or a dropped connection does not say whether the server
 * acted, and sending a run, a mint or an invite again can do it twice.
 */
class IxoraClient extends AgentOSClient {
  readonly #signInKey?: string;
  readonly #target: CredentialTarget;
  readonly #sendOnce: AgentOSClient;
  #bearer?: Promise<string>;

  constructor(opts: { baseUrl: string; apiKey?: string; timeout: number }, target: CredentialTarget) {
    const signInKey = isSignInKey(opts.apiKey) ? opts.apiKey : undefined;
    const sdkOpts = { ...opts, apiKey: signInKey ? undefined : opts.apiKey };
    super(sdkOpts);
    this.#sendOnce = new AgentOSClient({ ...sdkOpts, maxRetries: 0 });
    this.#signInKey = signInKey;
    this.#target = target;
  }

  override request<T>(method: RequestArgs[0], path: string, options: RequestArgs[2] = {}): Promise<T> {
    return this.#withBearer((headers) => {
      const withHeaders = { ...options, headers: { ...options.headers, ...headers } };
      return RETRYABLE_METHODS.has(method ?? "GET")
        ? super.request<T>(method, path, withHeaders)
        : this.#sendOnce.request<T>(method, path, withHeaders);
    });
  }

  override requestStream(method: StreamArgs[0], path: string, options: StreamArgs[2] = {}): Promise<Response> {
    return this.#withBearer((headers) =>
      super.requestStream(method, path, { ...options, headers: { ...options.headers, ...headers } }),
    );
  }

  #currentBearer(key: string, fresh = false): Promise<string> {
    if (fresh || !this.#bearer) {
      this.#bearer = bearerForSignInKey(key, this.#target, { fresh }).catch((err: unknown) => {
        this.#bearer = undefined;
        throw err;
      });
    }
    return this.#bearer;
  }

  async #withBearer<T>(call: (headers: Record<string, string>) => Promise<T>): Promise<T> {
    assertSecureTransport(this.#target.baseUrl);
    const key = this.#signInKey;
    if (!key) return call({});
    const used = this.#currentBearer(key);
    const bearer = await used;
    try {
      return await call({ Authorization: `Bearer ${bearer}` });
    } catch (err) {
      // The key itself is the bearer only on an instance without auth.
      if (bearer === key || !isStaleJwt(err)) throw err;
      // A concurrent call may have refreshed it already: exchange only once.
      const fresh = await (this.#bearer === used ? this.#currentBearer(key, true) : this.#currentBearer(key));
      return call({ Authorization: `Bearer ${fresh}` });
    }
  }
}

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
  _client = new IxoraClient(
    { baseUrl, apiKey, timeout: timeout * 1000 }, // seconds -> milliseconds
    credentialTarget(cmd),
  );
  return _client;
}

/**
 * A client for a target resolved outside the preAction hook, with the same
 * credential rule as `getClient`. Not cached.
 */
export function clientForContext(ctx: ResolvedAgentOSContext): AgentOSClient {
  return new IxoraClient(
    { baseUrl: ctx.baseUrl, apiKey: ctx.securityKey, timeout: ctx.timeout * 1000 },
    { baseUrl: ctx.baseUrl, instanceId: ctx.instanceId, label: ctx.instanceId ?? ctx.baseUrl },
  );
}

/**
 * The Authorization header the client would send to `ctx`, for a raw `fetch`
 * outside the SDK (`GET /info`). Empty without a credential. Refuses plain http
 * to a remote host, as the client does.
 */
export async function authHeaders(ctx: ResolvedAgentOSContext): Promise<Record<string, string>> {
  const key = ctx.securityKey;
  if (!key) return {};
  assertSecureTransport(ctx.baseUrl);
  const bearer = isSignInKey(key)
    ? await bearerForSignInKey(key, {
        baseUrl: ctx.baseUrl,
        instanceId: ctx.instanceId,
        label: ctx.instanceId ?? ctx.baseUrl,
      })
    : key;
  return { Authorization: `Bearer ${bearer}` };
}

/** The instance a credential belongs to, for the exchange's "sign in again" message. */
function credentialTarget(cmd?: Command): CredentialTarget {
  return {
    baseUrl: getBaseUrl(cmd),
    instanceId: getAgentOSContext().instanceId,
    label: instanceLabel(cmd),
  };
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
  return new IxoraClient(
    { baseUrl, apiKey, timeout: timeoutSeconds * 1000 },
    credentialTarget(cmd),
  );
}

/**
 * How long a run request waits for its answer: `agents|teams|workflows run`
 * and `continue` without --stream answer only when the run finishes, which
 * often takes longer than the shared default.
 */
export const RUN_TIMEOUT_SECONDS = 600;

/**
 * The client for a request that waits until a run finishes: the user's
 * `--timeout` when given, else RUN_TIMEOUT_SECONDS.
 */
export function getRunClient(cmd: Command): AgentOSClient {
  return hasExplicitTimeout(cmd) ? getClient(cmd) : getClientWithTimeout(cmd, RUN_TIMEOUT_SECONDS);
}

let stdinCredential: Promise<string> | undefined;

/**
 * The credential this invocation overrides the instance's with: `--key`,
 * `--key-stdin` (read once per process), else the IXORA_KEY variable.
 * Undefined when none is given.
 */
export async function credentialOverride(globals: Record<string, unknown>): Promise<string | undefined> {
  if (typeof globals.key === "string" && globals.keyStdin) {
    throw new ConfigError("Pass --key or --key-stdin, not both.");
  }
  if (typeof globals.key === "string") return globals.key;
  if (globals.keyStdin) return (stdinCredential ??= readStdinSecret("--key-stdin"));
  return process.env.IXORA_KEY || undefined;
}

/** The credential the command authenticates with: the override (`credentialOverride`), else the instance's `SYSTEM_<ID>_AGENTOS_KEY`. */
export function getCredential(cmd?: Command): string | undefined {
  return clientOptions(cmd).apiKey;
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
 * hints then suggest a plain reachability check.
 */
export function isUrlOverridden(cmd?: Command): boolean {
  if (!cmd) return false;
  return typeof cmd.optsWithGlobals().url === "string";
}

/**
 * Build the shared transport-level fields every `handleError` call site
 * passes: the resolved URL, whether it came from a --url override, and the
 * instance id. Spread into the rest of the ErrorContext at the call site.
 */
export function urlContext(cmd?: Command): {
  url: string;
  viaOverrideUrl: boolean;
  instanceId?: string;
} {
  return {
    url: getBaseUrl(cmd),
    viaOverrideUrl: isUrlOverridden(cmd),
    instanceId: getAgentOSContext().instanceId,
  };
}

/**
 * Reset the cached client and the credential read with --key-stdin. Exported
 * for testing.
 */
export function resetClient(): void {
  _client = null;
  stdinCredential = undefined;
}
