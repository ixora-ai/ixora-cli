import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { password } from "@inquirer/prompts";
import { COMPOSE_FILE } from "./constants.js";
import { envGetResolved, updateEnvKey } from "./env.js";
import { isRef, sealIfAvailable } from "./secrets.js";
import { type ComposeCmd, getRuntimeBin } from "./platform.js";
import { fetchImageTags, RegistryAuthError } from "./registry.js";
import { bold, die, error, info, success } from "./ui.js";

/**
 * Private-preview registry access.
 *
 * The ghcr.io/ibmi-agi/* images are private during the preview; participants
 * receive a shared access token. Two independent auth surfaces need it:
 * the container engine (compose pull / implicit pull on up / manifest reads)
 * and the CLI's own HTTPS tag listing (registry.ts). This module owns both:
 * the token's storage (OS keyring via a ref in ~/.ixora/.env, CLI-only — it
 * must never reach a container env) and the engine login.
 */

export const GHCR_TOKEN_KEY = "GHCR_TOKEN";
/** Token expiry date (plain string, not a secret) — surfaced by `stack status`. */
export const GHCR_TOKEN_EXPIRES_KEY = "GHCR_TOKEN_EXPIRES";
const GHCR_REGISTRY = "ghcr.io";
// GHCR ignores the username when the password is a PAT; a fixed name keeps
// the login idempotent and identifies the credential's purpose in auth stores.
const GHCR_LOGIN_USER = "ixora-preview";
// Every profile pulls the api image, so it doubles as the access probe.
export const PREVIEW_PROBE_IMAGE = "ibmi-agi/ixora-api";

// Docker's config is the one auth store every pull path reads: docker itself,
// podman (documented read-fallback), the external docker-compose provider that
// `podman compose` may delegate to (which resolves credentials client-side
// from ONLY this file), and podman-compose. It is also persistent — podman's
// default authfile lives under $XDG_RUNTIME_DIR (tmpfs on Linux) and is lost
// on reboot.
const DOCKER_CONFIG_FILE = join(homedir(), ".docker", "config.json");

/**
 * The stored preview token, resolved from the keyring when sealed.
 * "" when never registered; throws (with envGetResolved's actionable
 * message) when the stored ref cannot be resolved.
 */
export function getStoredGhcrToken(): string {
  return envGetResolved(GHCR_TOKEN_KEY);
}

/** Persist the token (keyring when available, plaintext-0600 fallback). */
export function storeGhcrToken(token: string): string {
  const persisted = sealIfAvailable(GHCR_TOKEN_KEY, token);
  updateEnvKey(GHCR_TOKEN_KEY, persisted);
  return persisted;
}

/**
 * `<runtime> login ghcr.io` with the token on stdin — never in argv, so it
 * can't surface in ps output or execa error messages.
 */
export async function engineLogin(
  composeCmd: ComposeCmd,
  token: string,
): Promise<void> {
  const runtime = getRuntimeBin(composeCmd);
  const args = ["login", GHCR_REGISTRY, "-u", GHCR_LOGIN_USER, "--password-stdin"];
  if (runtime === "podman") {
    mkdirSync(join(homedir(), ".docker"), { recursive: true });
    args.push("--authfile", DOCKER_CONFIG_FILE);
  }
  await execa(runtime, args, { input: token });
}

/** True when an auth store already holds a ghcr.io credential. */
export function hasGhcrCredential(): boolean {
  try {
    const cfg = JSON.parse(readFileSync(DOCKER_CONFIG_FILE, "utf-8")) as {
      auths?: Record<string, unknown>;
      credHelpers?: Record<string, string>;
      credsStore?: string;
    };
    return Boolean(
      cfg.auths?.[GHCR_REGISTRY] ?? cfg.credHelpers?.[GHCR_REGISTRY],
    );
  } catch {
    return false;
  }
}

/**
 * Best-effort expiry lookup: api.github.com reports a classic PAT's
 * expiration in a response header. Null on any failure — never throws.
 */
export async function fetchTokenExpiration(
  token: string,
): Promise<string | null> {
  try {
    const res = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${token}`,
        "User-Agent": "ixora-cli",
      },
      signal: AbortSignal.timeout(3000),
    });
    return res.headers.get("github-authentication-token-expiration");
  } catch {
    return null;
  }
}

function firstLine(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.split("\n")[0];
}

function firstStderrLine(err: unknown): string {
  const e = err as { stderr?: unknown };
  const stderr = typeof e.stderr === "string" ? e.stderr.trim() : "";
  return stderr.split("\n")[0] || firstLine(err);
}

/**
 * Shared registration core: validate the token against the registry BEFORE
 * persisting (a failed re-register must not clobber a working stored token),
 * then store it, log the engine in, and print a summary. Exits on failure.
 */
export async function performRegistration(
  token: string,
  composeCmd: ComposeCmd,
): Promise<void> {
  info("Verifying token with ghcr.io...");
  try {
    await fetchImageTags(PREVIEW_PROBE_IMAGE, token);
  } catch (err) {
    if (err instanceof RegistryAuthError) {
      die(
        `ghcr.io rejected the token (HTTP ${err.status}). Check with your preview contact that the token is current, then re-run: ${bold("ixora stack register")}`,
      );
    }
    error(
      `Could not reach ghcr.io (${firstLine(err)}). Check your network and retry: ${bold("ixora stack register")}`,
    );
    process.exit(2);
  }

  const persisted = storeGhcrToken(token);
  const expiry = await fetchTokenExpiration(token);
  if (expiry) updateEnvKey(GHCR_TOKEN_EXPIRES_KEY, expiry);

  const runtime = getRuntimeBin(composeCmd);
  try {
    await engineLogin(composeCmd, token);
  } catch (err) {
    error(`${runtime} login ${GHCR_REGISTRY} failed: ${firstStderrLine(err)}`);
    console.error(
      `  The token was verified and stored — retry the login with: ${bold("ixora stack register")}`,
    );
    process.exit(2);
  }

  success("Registered for the Ixora private preview");
  console.log(`  ${bold("Registry:")} ${GHCR_REGISTRY} (${runtime})`);
  console.log(
    `  ${bold("Token:")}    ${
      isRef(persisted)
        ? "stored in the OS keyring"
        : "stored in ~/.ixora/.env (plaintext, file mode 0600)"
    }`,
  );
  if (expiry) console.log(`  ${bold("Expires:")}  ${expiry}`);
  if (!existsSync(COMPOSE_FILE)) {
    console.log(`  Next: ${bold("ixora stack install")}`);
  }
  console.log();
}

/**
 * Install/upgrade preflight. Returns the token to use for registry HTTPS
 * calls ("" when none is needed).
 *
 * With a stored token: re-login the engine idempotently — this covers a
 * rebooted podman box, a copied ~/.ixora, and a --runtime switch. Without
 * one: an anonymous probe decides whether the images are even private yet,
 * so installs stay frictionless until the preview flip (and afterwards the
 * prompt activates by itself).
 */
export async function ensureRegistryAuth(
  composeCmd: ComposeCmd,
): Promise<string> {
  let token = "";
  try {
    token = getStoredGhcrToken();
  } catch (err) {
    die(
      `${firstLine(err)}\n  Re-register with: ${bold("ixora stack register")}`,
    );
  }

  if (token) {
    try {
      await engineLogin(composeCmd, token);
    } catch {
      die(
        `ghcr.io login failed — the stored preview token may have expired or been revoked.\n  Get a current token from your preview contact, then run: ${bold("ixora stack register")}`,
      );
    }
    return token;
  }

  try {
    await fetchImageTags(PREVIEW_PROBE_IMAGE);
    return ""; // images are public — nothing to register (pre-flip)
  } catch (err) {
    // Network problems are not an auth gate: fall through to the pull,
    // which reports reality (and works offline with cached images).
    if (!(err instanceof RegistryAuthError)) return "";
  }

  if (!process.stdin.isTTY) {
    die(
      `This Ixora release is a private preview — pulling images requires a registered access token.\n  Run: ${bold("ixora stack register")}`,
    );
  }

  info(
    "Ixora is in private preview — a registry access token is required to pull images.",
  );
  const entered = await password({
    message: "Preview access token:",
    mask: "*",
    validate: (v) => (v.trim() ? true : "Token is required"),
  });
  const trimmed = entered.trim();
  await performRegistration(trimmed, composeCmd);
  return trimmed;
}
