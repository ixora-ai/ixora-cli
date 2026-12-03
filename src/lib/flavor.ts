import { homedir } from "node:os";
import { join } from "node:path";

// The names this CLI is known by on a machine: its npm package, command,
// config dir and OS keyring service.
export const PACKAGE_NAME = "@ibm/ixora";
export const CLI_NAME = "ixora";
export const IXORA_DIR_NAME = ".ixora";
export const KEYRING_SERVICE = "ixora";

/** The CLI's config dir (~/.ixora). */
export const IXORA_DIR = join(homedir(), IXORA_DIR_NAME);
/** IXORA_DIR as user-facing text names it. */
export const IXORA_DIR_DISPLAY = `~/${IXORA_DIR_NAME}`;
