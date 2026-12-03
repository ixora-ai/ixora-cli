import { createHash } from "node:crypto";
import { ENV_FILE, IXORA_DIR_DISPLAY } from "./constants.js";
import { envGet, removeEnvKey, updateEnvKey } from "./env.js";
import { isRef, keyringDelete, parseRef, refBackend, sealIfAvailable } from "./secrets.js";

// The credential the CLI keeps for each configured instance, as
// SYSTEM_<ID>_AGENTOS_KEY in .env: in the OS keyring when one is usable
// (.env then holds a `ref+keyring://` reference), else plaintext (mode 0600).

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * The .env key holding the credential the CLI authenticates to an instance
 * with: the sign-in key `ixora login` stored, or a service-account token or
 * sign-in key given at `ixora instances add`.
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
  removeStoredKey(adminTokenKey(id), envFile);
}

/**
 * The .env keys a 0.x stack entry kept for its IBM i sign-on. The v1 CLI
 * never writes them; removing the entry removes them.
 */
export function legacyStackKeys(id: string): string[] {
  const prefix = `SYSTEM_${id.toUpperCase().replace(/-/g, "_")}_`;
  return ["HOST", "PORT", "USER", "PASS", "JDBC_OPTIONS"].map((name) => prefix + name);
}

/** Remove `key` from .env, and its keyring entry when it is a keyring reference. */
export function removeStoredKey(key: string, envFile: string = ENV_FILE): void {
  const raw = envGet(key, envFile);
  if (refBackend(raw) === "keyring") keyringDelete(parseRef(raw).path);
  removeEnvKey(key, envFile);
}
