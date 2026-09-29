import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { ENV_FILE, IXORA_DIR, IXORA_DIR_DISPLAY } from "./constants.js";
import { envGet, envGetResolved, isSharedDb, removeEnvKey, updateEnvKey } from "./env.js";
import { isRef, keyringDelete, parseRef, refBackend, sealIfAvailable } from "./secrets.js";
import { warn } from "./ui.js";

/**
 * The two keys every stack instance boots with, both generated when missing
 * and never replaced:
 *
 *   - the vault key file (~/.ixora/secrets/<id>.vault.key, or one
 *     shared.vault.key for every instance under IXORA_DB_ISOLATION=shared),
 *     bind-mounted read-only into api-<id>; it encrypts the IBM i passwords
 *     the instance stores for its connections. Losing it loses those passwords.
 *   - the bootstrap sign-in key for the `admin` user (SYSTEM_<ID>_AGENTOS_KEY:
 *     in the OS keyring when usable, else plaintext in .env), which the
 *     runtime commands exchange for short-lived JWTs
 *     (lib/agentos-auth.ts). The container only ever gets its SHA-256
 *     (IXORA_ADMIN_TOKEN_SHA256). A value the API could never accept (not a
 *     well-formed `ixp_` key) counts as missing.
 */

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function base62(value: bigint, width: number): string {
  let out = "";
  for (let n = value; n > 0n; n /= 62n) out = BASE62[Number(n % 62n)] + out;
  return out.padStart(width, "0");
}

const ADMIN_TOKEN = /^ixp_[0-9A-Za-z]{49}$/;

function checksum(body: string): string {
  return base62(BigInt(crc32(body)), 6);
}

/** The API's `is_well_formed`: the `ixp_` shape and a matching checksum. */
function isWellFormedToken(token: string): boolean {
  return ADMIN_TOKEN.test(token) && token.slice(47) === checksum(token.slice(4, 47));
}

/**
 * `ixp_` + base62 of 32 random bytes (big-endian, zero-padded to 43 chars) +
 * base62 CRC32 of those 43 chars (zero-padded to 6). The API validates the
 * checksum with the same rule; `random` is injectable for test vectors only.
 */
export function generateAdminToken(random: Buffer = randomBytes(32)): string {
  const body = base62(BigInt(`0x${random.toString("hex")}`), 43);
  return `ixp_${body}${checksum(body)}`;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * The .env key holding the credential the CLI authenticates to an instance
 * with: a stack instance's bootstrap sign-in key, the sign-in key `ixora login`
 * stored, or a service-account token given at `ixora instances add`.
 */
export function adminTokenKey(id: string): string {
  return `SYSTEM_${id.toUpperCase().replace(/-/g, "_")}_AGENTOS_KEY`;
}

/**
 * Store instance `id`'s credential as its SYSTEM_<ID>_AGENTOS_KEY: in the OS
 * keyring when one is usable (.env then holds `ref+keyring://<KEY>`), else in
 * .env as plaintext (mode 0600). True when it went to the keyring; a caller
 * says where it went.
 */
export function storeInstanceKey(id: string, value: string, envFile: string = ENV_FILE): boolean {
  const key = adminTokenKey(id);
  const stored = sealIfAvailable(key, value);
  updateEnvKey(key, stored, envFile);
  return isRef(stored);
}

/** Where a credential stored with `storeInstanceKey` rests, for messages. */
export function keyStorageText(inKeyring: boolean): string {
  return inKeyring
    ? "in the OS keyring"
    : `in ${IXORA_DIR_DISPLAY}/.env (plaintext, mode 0600: no OS keyring is usable)`;
}

/** Remove instance `id`'s credential from .env, and its keyring entry when it is a keyring reference. */
export function removeInstanceKey(id: string, envFile: string = ENV_FILE): void {
  const key = adminTokenKey(id);
  const raw = envGet(key, envFile);
  if (refBackend(raw) === "keyring") keyringDelete(parseRef(raw).path);
  removeEnvKey(key, envFile);
}

/**
 * The vault key an instance mounts: its own, or under IXORA_DB_ISOLATION=shared
 * the one every instance mounts, since they share one database and so one vault
 * (an instance holding a different key refuses to boot on the others' secrets).
 */
export function vaultKeyName(id: string, envFile: string = ENV_FILE): string {
  return isSharedDb(envFile) ? "shared" : id;
}

/** Host path of a vault key file (mounted at /run/secrets/ixora-vault.key). */
export function vaultKeyFile(name: string): string {
  return join(IXORA_DIR, "secrets", `${name}.vault.key`);
}

/**
 * Generate the instance's bootstrap sign-in key into .env unless it already
 * holds one the API accepts. Any other value (an older install's key, a hand-set one)
 * could never authenticate, so it is replaced.
 *
 * Under IXORA_DB_ISOLATION=shared the instances share one database, where each
 * boot registers its key and revokes the admin's other bootstrap keys; so a
 * new instance takes the key a `peers` instance already holds.
 */
export function ensureAdminToken(
  id: string,
  envFile: string = ENV_FILE,
  peers: string[] = [],
): void {
  const key = adminTokenKey(id);
  if (isWellFormedToken(envGetResolved(key, envFile))) return;
  const shared = isSharedDb(envFile)
    ? peers
        .map((peer) => envGetResolved(adminTokenKey(peer), envFile))
        .find(isWellFormedToken)
    : undefined;
  if (!storeInstanceKey(id, shared ?? generateAdminToken(), envFile)) {
    warn(`The admin sign-in key for ${id} is stored ${keyStorageText(false)}.`);
  }
}

/**
 * Write a new base64url 32-byte key (padded, one line — the API's keyring
 * format) unless the file exists. `wx` refuses to replace a file created
 * concurrently, so an existing key is never overwritten.
 *
 * The file is 0644: a bind mount keeps the host owner and mode, and the api
 * image runs as uid 61000, which must read it (Linux Docker and rootless
 * Podman enforce this). The 0700 directory keeps other host users out.
 */
export function ensureVaultKeyFile(name: string): void {
  const file = vaultKeyFile(name);
  const dir = join(IXORA_DIR, "secrets");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  if (!existsSync(file)) {
    const key = randomBytes(32)
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
    writeFileSync(file, `${key}\n`, { flag: "wx" });
  }
  chmodSync(file, 0o644);
}
