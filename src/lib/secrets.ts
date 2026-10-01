import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { CLI_NAME, IXORA_DIR_DISPLAY, KEYRING_SERVICE } from "./flavor.js";

// Native modules can't be static-imported from bundled ESM without making the
// dependency load-bearing for every command; createRequire keeps it lazy.
const requireNative = createRequire(import.meta.url);

/**
 * Secret references — `.env` values of the form `ref+<backend>://<path>`
 * that resolve to a secret at use time instead of resting as plaintext.
 *
 * Backends:
 *   ref+keyring://<account>   OS credential store (macOS Keychain, Windows
 *                             Credential Manager, Linux Secret Service) via
 *                             @napi-rs/keyring. Service is KEYRING_SERVICE;
 *                             the account is conventionally the env key name.
 *   ref+cmd://<command>       Run <command> via the shell; trimmed stdout is
 *                             the secret. NOT URI-parsed — everything after
 *                             the scheme is the raw command line. Covers
 *                             1Password (`op read`), Vault, SOPS, etc.
 *
 * Within lib/ this module imports only flavor.ts (no env.ts dependency) so
 * env.ts can depend on it without a cycle.
 */

export { KEYRING_SERVICE };

const REF_PREFIX = "ref+";

export function isRef(value: string): boolean {
  return value.startsWith(REF_PREFIX);
}

export interface ParsedRef {
  backend: string;
  path: string;
}

export function parseRef(value: string): ParsedRef {
  const m = value.match(/^ref\+([a-z0-9-]+):\/\/([\s\S]*)$/);
  if (!m) {
    throw new Error(
      `malformed secret reference '${value}' (expected ref+<backend>://<path>)`,
    );
  }
  return { backend: m[1], path: m[2] };
}

/** Human label for config show ("keyring", "cmd"). */
export function refBackend(value: string): string {
  try {
    return parseRef(value).backend;
  } catch {
    return "unknown";
  }
}

// --- keyring backend -------------------------------------------------------

// @napi-rs/keyring is the CLI's only native dependency. Import lazily so a
// missing platform prebuild (or npm i --no-optional) degrades to "keyring
// backend unavailable" instead of breaking every CLI invocation.
interface KeyringEntry {
  getPassword(): string | undefined | null;
  setPassword(password: string): void;
  deletePassword(): boolean;
}
type EntryCtor = new (service: string, username: string) => KeyringEntry;

let entryCtor: EntryCtor | null | undefined; // undefined = untried
let loadError = "";

function loadKeyring(): EntryCtor | null {
  if (entryCtor !== undefined) return entryCtor;
  try {
    const mod = requireNative("@napi-rs/keyring") as { Entry: EntryCtor };
    entryCtor = mod.Entry;
  } catch (err) {
    loadError = err instanceof Error ? err.message : String(err);
    entryCtor = null;
  }
  return entryCtor;
}

export interface KeyringStatus {
  available: boolean;
  /** Why it isn't, when available=false. */
  reason?: string;
}

// Probe result is cached per CLI invocation only — daemon/keychain state can
// change between sessions (SSH vs desktop), so never persist it.
let probeStatus: KeyringStatus | undefined;

export function keyringStatus(): KeyringStatus {
  if (probeStatus) return probeStatus;
  const Entry = loadKeyring();
  if (!Entry) {
    probeStatus = {
      available: false,
      reason: `@napi-rs/keyring failed to load (no prebuild for this platform?): ${loadError}`,
    };
    return probeStatus;
  }
  try {
    const probe = new Entry(KEYRING_SERVICE, "__ixora_probe__");
    probe.setPassword("probe");
    probe.getPassword();
    probe.deletePassword();
    probeStatus = { available: true };
  } catch (err) {
    probeStatus = {
      available: false,
      reason: `platform credential store not usable (no Secret Service daemon / locked keychain?): ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
  return probeStatus;
}

export function keyringAvailable(): boolean {
  return keyringStatus().available;
}

/** Test hook: clear the cached load/probe state. */
export function resetKeyringCache(): void {
  entryCtor = undefined;
  probeStatus = undefined;
  loadError = "";
}

function keyringGet(account: string): string {
  const Entry = loadKeyring();
  if (!Entry) {
    throw new Error(
      `keyring backend unavailable (${loadError}). Store it in .env as plaintext instead: ${CLI_NAME} stack config set ${account} (prompts for the value)`,
    );
  }
  let value: string | undefined | null;
  try {
    value = new Entry(KEYRING_SERVICE, account).getPassword();
  } catch (err) {
    throw new Error(
      `keyring read failed for '${account}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (value == null) {
    throw new Error(
      `entry '${account}' not found in the OS keyring — was ${IXORA_DIR_DISPLAY} copied from another machine? ` +
        `Store it again with: ${CLI_NAME} stack config set ${account} --secret (prompts for the value)`,
    );
  }
  return value;
}

export function keyringSet(account: string, value: string): void {
  const Entry = loadKeyring();
  if (!Entry) {
    throw new Error(`keyring backend unavailable: ${loadError}`);
  }
  new Entry(KEYRING_SERVICE, account).setPassword(value);
}

/** Delete an entry; missing entries and unavailable backends are no-ops. */
export function keyringDelete(account: string): void {
  const Entry = loadKeyring();
  if (!Entry) return;
  try {
    new Entry(KEYRING_SERVICE, account).deletePassword();
  } catch {
    // NoEntry / locked store — nothing to clean up.
  }
}

// --- resolution ------------------------------------------------------------

export function resolveRef(value: string): string {
  const { backend, path } = parseRef(value);
  switch (backend) {
    case "keyring":
      return keyringGet(path);
    case "cmd": {
      if (!path.trim()) throw new Error("ref+cmd:// has an empty command");
      // node:child_process, not execa: this module is on every command's
      // startup path, and execa costs ~25 ms to import.
      const result = spawnSync(path, { shell: true, encoding: "utf8" });
      if (result.error || result.status !== 0) {
        // Only the exit code: the command's own output (stderr) can carry the
        // secret or a token of its tool.
        throw new Error(
          result.error || result.status === null
            ? "the command did not run to completion; run it yourself to see why"
            : `the command exited ${result.status}; run it yourself to see why`,
        );
      }
      // execa stripped one final (CR)LF before this trim; keep that for
      // Windows shells.
      return result.stdout.replace(/\r?\n$/, "").replace(/\n+$/, "");
    }
    default:
      throw new Error(
        `unknown secret backend '${backend}' (supported: keyring, cmd)`,
      );
  }
}

export interface ResolveFailure {
  key: string;
  ref: string;
  message: string;
}

/**
 * Resolve every ref-valued entry. Never throws — failures are collected so
 * callers can report all of them at once instead of one per run.
 */
export function resolveEnvSecrets(refs: Record<string, string>): {
  resolved: Record<string, string>;
  failures: ResolveFailure[];
} {
  const resolved: Record<string, string> = {};
  const failures: ResolveFailure[] = [];
  for (const [key, ref] of Object.entries(refs)) {
    try {
      resolved[key] = resolveRef(ref);
    } catch (err) {
      failures.push({
        key,
        ref,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { resolved, failures };
}

// --- write helpers ---------------------------------------------------------

/** Store a value in the keyring and return the ref string to persist. */
export function sealSecret(account: string, value: string): string {
  keyringSet(account, value);
  return `ref+keyring://${account}`;
}

/**
 * Store in the keyring when available, else return the value unchanged
 * (plaintext fallback). Write paths use this so a missing keyring never
 * blocks them (the preview registry token).
 */
export function sealIfAvailable(account: string, value: string): string {
  if (!value || isRef(value) || !keyringAvailable()) return value;
  return sealSecret(account, value);
}
