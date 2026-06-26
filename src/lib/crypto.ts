import { randomBytes } from "node:crypto";

/**
 * Generate a Fernet-compatible encryption key: url-safe base64 of 32 random
 * bytes (with padding), matching Python's `Fernet.generate_key()`. Used for a
 * managed ibmi-mode system's `SYSTEM_<ID>_AUTH_ENCRYPTION_KEY` — the platform
 * encrypts stored connection credentials with it. Must stay stable forever:
 * rotating it orphans every stored credential.
 */
export function generateEncryptionKey(): string {
  return randomBytes(32)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

/**
 * Generate a platform API key in the `ixr_` family. For an ibmi-mode system
 * this single key is both the runtime Bearer token and the bootstrap master
 * key the api container seeds as the local admin user.
 */
export function generateApiKey(): string {
  return `ixr_${randomBytes(24).toString("base64url")}`;
}
