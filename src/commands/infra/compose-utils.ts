import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

import { execa } from "execa";

import { logger } from "../../infra/logging.js";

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

export async function runDockerComposeUp(
  composeFile: string,
  opts: { build?: boolean; detached?: boolean; pull?: boolean } = {},
): Promise<boolean> {
  const { build = true, detached = true, pull = false } = opts;
  const args = ["compose", "-f", composeFile, "up"];
  if (detached) args.push("-d");
  if (build) args.push("--build");
  if (pull) args.push("--pull", "always");
  try {
    logger.info(`Running: docker ${args.join(" ")}`);
    await execa("docker", args, { cwd: dirname(composeFile), stdio: "inherit" });
    return true;
  } catch (e) {
    logger.error(`Failed to start Docker Compose from ${composeFile}: ${String(e)}`);
    return false;
  }
}

export async function runDockerComposeDown(
  composeFile: string,
  opts: { removeVolumes?: boolean; removeImages?: boolean } = {},
): Promise<boolean> {
  const { removeVolumes = false, removeImages = false } = opts;
  const args = ["compose", "-f", composeFile, "down"];
  if (removeVolumes) args.push("--volumes");
  if (removeImages) args.push("--rmi", "all");
  try {
    logger.info(`Running: docker ${args.join(" ")}`);
    await execa("docker", args, { cwd: dirname(composeFile), stdio: "inherit" });
    return true;
  } catch (e) {
    logger.error(`Failed to stop Docker Compose from ${composeFile}: ${String(e)}`);
    return false;
  }
}
