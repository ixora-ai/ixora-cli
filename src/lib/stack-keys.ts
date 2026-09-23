import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { ENV_FILE, IXORA_DIR } from "./constants.js";
import { envGet, updateEnvKey } from "./env.js";

/**
 * The two keys every stack instance boots with, both generated once and never
 * overwritten:
 *
 *   - the vault key file (~/.ixora/secrets/<id>.vault.key), bind-mounted
 *     read-only into api-<id>; it encrypts the IBM i passwords the instance
 *     stores for its connections. Losing it loses those passwords.
 *   - the admin token (SYSTEM_<ID>_AGENTOS_KEY in .env), which the runtime
 *     commands send as their bearer token. The container only ever gets its
 *     SHA-256 (IXORA_ADMIN_TOKEN_SHA256).
 */

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function base62(value: bigint, width: number): string {
  let out = "";
  for (let n = value; n > 0n; n /= 62n) out = BASE62[Number(n % 62n)] + out;
  return out.padStart(width, "0");
}

/**
 * `ixp_` + base62 of 32 random bytes (big-endian, zero-padded to 43 chars) +
 * base62 CRC32 of those 43 chars (zero-padded to 6). The API validates the
 * checksum with the same rule; `random` is injectable for test vectors only.
 */
export function generateAdminToken(random: Buffer = randomBytes(32)): string {
  const body = base62(BigInt(`0x${random.toString("hex")}`), 43);
  return `ixp_${body}${base62(BigInt(crc32(body)), 6)}`;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function adminTokenKey(id: string): string {
  return `SYSTEM_${id.toUpperCase().replace(/-/g, "_")}_AGENTOS_KEY`;
}

/** Host path of an instance's vault key file (mounted at /run/secrets/ixora-vault.key). */
export function vaultKeyFile(id: string): string {
  return join(IXORA_DIR, "secrets", `${id}.vault.key`);
}

/** Generate the instance's admin token into .env unless it already has one. */
export function ensureAdminToken(id: string, envFile: string = ENV_FILE): void {
  const key = adminTokenKey(id);
  if (!envGet(key, envFile)) updateEnvKey(key, generateAdminToken(), envFile);
}

/**
 * Write a new base64url 32-byte key (padded, one line — the API's keyring
 * format) unless the file exists. `wx` refuses to replace a file created
 * concurrently, so an existing key is never overwritten.
 */
export function ensureVaultKeyFile(id: string): void {
  const file = vaultKeyFile(id);
  const dir = join(IXORA_DIR, "secrets");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  if (existsSync(file)) return;
  const key = randomBytes(32)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
  writeFileSync(file, `${key}\n`, { mode: 0o600, flag: "wx" });
}
