import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { IXORA_DIR, UPGRADE_GUIDE_URL } from "./constants.js";
import { ConfigError, sanitizeServerMessage } from "./agentos-errors.js";
import { sha256Hex } from "./instance-keys.js";
import { assertSecureTransport } from "./transport.js";
import { ensurePrivateDir, writePrivateFile } from "./private-file.js";

// The CLI's credential rule. A sign-in key (`ixp_…`) is never sent to an
// AgentOS route: it is exchanged at `POST /auth/token` for a 15-minute JWT,
// which is cached per key under ~/.ixora/cache/jwt/ (0600) and reused until
// 60 s before it expires. Any other credential (an `agno_pat_…` service-account
// token) is sent as the bearer as is.
//
// The public `/auth` routes (`login`, `token`, `logout`) go through plain
// fetch rather than the SDK: they take no JWT, and `password_required` carries
// fields (`name`, `role`, `purpose`) the SDK's error drops.

export const SIGN_IN_KEY_PREFIX = "ixp_";

const REFRESH_MARGIN_MS = 60_000;
const AUTH_TIMEOUT_MS = 30_000;

/** A refusal from a public `/auth` route: the status, `error_id`, `detail`, and the whole body. */
export class AuthRequestError extends Error {
  constructor(
    readonly status: number,
    readonly errorId: string | undefined,
    message: string,
    readonly body: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AuthRequestError";
  }
}

/** The `user` block of a sign-in or exchange response. */
export interface AuthUser {
  name: string;
  role: string;
}

/** `POST /auth/token` 200. */
interface TokenResponse {
  access_token: string;
  expires_in: number;
  user: AuthUser;
}

/** `POST /auth/login` 200: a JWT plus the sign-in key the CLI keeps. */
export interface LoginResponse extends TokenResponse {
  sign_in_key: string;
  sign_in_key_id: string;
  sign_in_key_expires_at: string | null;
}

/** Where a credential belongs, for the "sign in again" message. */
export interface CredentialTarget {
  baseUrl: string;
  /** The configured instance id; undefined for a `--url` target. */
  instanceId?: string;
  /** The instance id, or the `--url` host. */
  label: string;
}

export function isSignInKey(credential: string | undefined): credential is string {
  return credential?.startsWith(SIGN_IN_KEY_PREFIX) ?? false;
}

/** POST a JSON body to a public `/auth` route; 204 resolves to undefined. */
export async function postAuth<T>(
  baseUrl: string,
  path: string,
  init: { bearer?: string; body?: unknown } = {},
): Promise<T> {
  assertSecureTransport(baseUrl);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (init.bearer) headers.Authorization = `Bearer ${init.bearer}`;
  const response = await fetch(`${baseUrl.replace(/\/$/, "")}${path}`, {
    method: "POST",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
  });
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object") json = parsed as Record<string, unknown>;
  } catch {
    // not JSON: the text is the message
  }
  if (!response.ok) {
    const detail = sanitizeServerMessage(text) || response.statusText;
    const errorId = typeof json.error_id === "string" ? json.error_id : undefined;
    throw new AuthRequestError(response.status, errorId, detail, json);
  }
  return json as T;
}

function cacheFile(credential: string): string {
  return join(IXORA_DIR, "cache", "jwt", `${sha256Hex(credential).slice(0, 16)}.json`);
}

/** The cached JWT for `credential`, unless it expires within 60 s. */
export function readCachedJwt(credential: string, now: number = Date.now()): string | null {
  try {
    const cached = JSON.parse(readFileSync(cacheFile(credential), "utf-8")) as {
      access_token?: unknown;
      expires_at?: unknown;
    };
    if (
      typeof cached.access_token === "string" &&
      typeof cached.expires_at === "number" &&
      cached.expires_at * 1000 - REFRESH_MARGIN_MS > now
    ) {
      return cached.access_token;
    }
  } catch {
    // absent or unreadable: exchange again
  }
  return null;
}

/** Cache a JWT (`expires_at` in epoch seconds) in a 0600 file under a 0700 directory. */
export function writeCachedJwt(credential: string, accessToken: string, expiresIn: number): void {
  const file = cacheFile(credential);
  ensurePrivateDir(join(file, ".."));
  const expiresAt = Math.floor(Date.now() / 1000) + expiresIn;
  writePrivateFile(file, JSON.stringify({ access_token: accessToken, expires_at: expiresAt }));
}

/**
 * Who the cached JWT for `credential` names: its `sub` and `role` claims, read
 * without verifying the signature and whatever the token's age. A display hint
 * only; null when nothing is cached or the token does not decode.
 */
export function cachedIdentity(credential: string): AuthUser | null {
  try {
    const cached = JSON.parse(readFileSync(cacheFile(credential), "utf-8")) as {
      access_token?: unknown;
    };
    if (typeof cached.access_token !== "string") return null;
    const payload = cached.access_token.split(".")[1] ?? "";
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf-8")) as {
      sub?: unknown;
      role?: unknown;
    };
    if (typeof claims.sub === "string" && typeof claims.role === "string") {
      return { name: claims.sub, role: claims.role };
    }
  } catch {
    // absent, unreadable, or not a JWT
  }
  return null;
}

export function dropCachedJwt(credential: string): void {
  rmSync(cacheFile(credential), { force: true });
}

/**
 * The bearer to send for a sign-in key: the cached JWT, else a fresh exchange
 * (`fresh` skips the cache). An instance running without auth answers the
 * exchange with `409 auth_disabled`; the key itself is then sent, which such an
 * instance ignores. A 401 means the key is revoked, expired, or its user is
 * disabled: the fix is to sign in again. A 404 means the route does not exist:
 * a pre-v1 image.
 */
export async function bearerForSignInKey(
  key: string,
  target: CredentialTarget,
  opts: { fresh?: boolean } = {},
): Promise<string> {
  if (opts.fresh) dropCachedJwt(key);
  else {
    const cached = readCachedJwt(key);
    if (cached) return cached;
    // The version check and the command start together: one exchange serves both.
    const pending = exchanges.get(key);
    if (pending) return pending;
  }
  const exchange = exchangeSignInKey(key, target).finally(() => {
    if (exchanges.get(key) === exchange) exchanges.delete(key);
  });
  exchanges.set(key, exchange);
  return exchange;
}

/** Exchanges in flight, by sign-in key. */
const exchanges = new Map<string, Promise<string>>();

async function exchangeSignInKey(key: string, target: CredentialTarget): Promise<string> {
  try {
    const token = await postAuth<TokenResponse>(target.baseUrl, "/auth/token", { bearer: key });
    writeCachedJwt(key, token.access_token, token.expires_in);
    return token.access_token;
  } catch (err) {
    if (err instanceof AuthRequestError && err.errorId === "auth_disabled") return key;
    if (err instanceof AuthRequestError && err.status === 401) {
      throw new ConfigError(
        `Your sign-in on ${target.label} is no longer valid. Sign in again: ixora login -i ${target.instanceId ?? "<instance>"}`,
      );
    }
    if (err instanceof AuthRequestError && err.status === 404) {
      throw new ConfigError(
        `${target.label} runs a pre-v1 image, which this CLI cannot sign in to. See ${UPGRADE_GUIDE_URL}`,
      );
    }
    throw err;
  }
}
