import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

import { execa } from "../../lib/lazy-deps.js";

import { logger } from "../../infra/logging.js";
import { detectComposeCmd, getComposeParts } from "../../lib/platform.js";

const COMPOSE_NAMES = [
  "docker-compose.yml",
  "docker-compose.yaml",
  "compose.yml",
  "compose.yaml",
];

/**
 * Find Docker Compose files in a workspace directory. These belong to the user's
 * workspace (not the ixora stack), so they are driven with a plain
 * `docker compose -f <file>` invocation. Port of agno's find_compose_files.
 */
export function findComposeFiles(directory: string): string[] {
  return COMPOSE_NAMES.map((n) => join(directory, n)).filter((p) => existsSync(p));
}

/** Exit code from a compose invocation: 0 on success, the compose exit code (or 1) on failure. */
function exitCodeOf(e: unknown): number {
  const code = (e as { exitCode?: unknown }).exitCode;
  return typeof code === "number" && code !== 0 ? code : 1;
}

export async function runDockerComposeUp(
  composeFile: string,
  opts: { build?: boolean; detached?: boolean; pull?: boolean } = {},
): Promise<number> {
  const { build = true, detached = true, pull = false } = opts;
  const [bin, sub] = getComposeParts(await detectComposeCmd());
  const args = [...sub, "-f", composeFile, "up"];
  if (detached) args.push("-d");
  if (build) args.push("--build");
  if (pull) args.push("--pull", "always");
  try {
    logger.info(`Running: ${bin} ${args.join(" ")}`);
    await execa(bin, args, { cwd: dirname(composeFile), stdio: "inherit" });
    return 0;
  } catch (e) {
    // The failure detail is already on the inherited stderr; the caller surfaces
    // a single user-facing error and propagates the exit code.
    return exitCodeOf(e);
  }
}

export async function runDockerComposeDown(
  composeFile: string,
  opts: { removeVolumes?: boolean; removeImages?: boolean } = {},
): Promise<number> {
  const { removeVolumes = false, removeImages = false } = opts;
  const [bin, sub] = getComposeParts(await detectComposeCmd());
  const args = [...sub, "-f", composeFile, "down"];
  if (removeVolumes) args.push("--volumes");
  if (removeImages) args.push("--rmi", "all");
  try {
    logger.info(`Running: ${bin} ${args.join(" ")}`);
    await execa(bin, args, { cwd: dirname(composeFile), stdio: "inherit" });
    return 0;
  } catch (e) {
    return exitCodeOf(e);
  }
}
