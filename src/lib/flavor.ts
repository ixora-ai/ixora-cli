import { homedir } from "node:os";
import { join } from "node:path";

// ── v1-dev flavor ──────────────────────────────────────────────────────────
// Every name this build shares with the released @ibm/ixora 0.7.x lives here,
// so the two run side by side on one machine: this one never reads or writes
// the released CLI's command, config dir, or keyring entries.
//
// At the v1 cutover these are renamed back to the released values:
//   @ibm/ixora · ixora · ~/.ixora · keyring "ixora"
// The same cutover also:
//   - package.json: name and bin back to @ibm/ixora / ixora (dropping the
//     ixora-use bin and its files entry), drop "private": true, set the
//     release version;
//   - package-lock.json: the root package's name, version and bin to match;
//   - tests/lib/constants.test.ts: the literal v1 values it asserts;
//   - deletes docs/v1-dev.md, scripts/ixora-use, and the v1-dev banner at
//     the top of README.md.
export const PACKAGE_NAME = "@ibm/ixora-v1";
export const CLI_NAME = "ixora-v1";
export const IXORA_DIR_NAME = ".ixora-v1";
export const KEYRING_SERVICE = "ixora-v1";

/** The CLI's config dir (~/.ixora-v1). */
export const IXORA_DIR = join(homedir(), IXORA_DIR_NAME);
/** IXORA_DIR as user-facing text names it. */
export const IXORA_DIR_DISPLAY = `~/${IXORA_DIR_NAME}`;
