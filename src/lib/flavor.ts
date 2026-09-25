import { homedir } from "node:os";
import { join } from "node:path";

// ── v1-dev flavor ──────────────────────────────────────────────────────────
// Every name this build shares with the released @ibm/ixora 0.7.x lives here,
// so the two run side by side on one machine: this one never reads or writes
// the released CLI's command, config dir, compose project (containers,
// network, volumes), host ports, or keyring entries.
//
// At the v1 cutover these are renamed back to the released values:
//   @ibm/ixora · ixora · ~/.ixora · compose project ixora · keyring "ixora" ·
//   ports 18000 (API) / 15432 (DB) / 13000 (UI)
// Keep package.json's name and bin in step with PACKAGE_NAME and CLI_NAME.
export const PACKAGE_NAME = "@ibm/ixora-v1";
export const CLI_NAME = "ixora-v1";
export const IXORA_DIR_NAME = ".ixora-v1";
export const DEFAULT_COMPOSE_PROJECT = "ixora-v1";
export const KEYRING_SERVICE = "ixora-v1";
export const DEFAULT_API_PORT = 28000;
export const DEFAULT_DB_PORT = 25432;
export const DEFAULT_UI_PORT = 23000;

/** The CLI's config dir (~/.ixora-v1). */
export const IXORA_DIR = join(homedir(), IXORA_DIR_NAME);
/** IXORA_DIR as user-facing text names it. */
export const IXORA_DIR_DISPLAY = `~/${IXORA_DIR_NAME}`;
