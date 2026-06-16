import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { IXORA_INFRA_DIR } from "./constants.js";
import { logger } from "./logging.js";

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Read IXORA_INFRA_DIR from the environment, if set. */
export function getInfraDirFromEnv(): string | null {
  const dir = process.env[IXORA_INFRA_DIR];
  return dir != null && dir !== "" ? dir : null;
}

const INFRA_INDICATORS = [
  "compose.yaml",
  "docker-compose.yaml",
  "docker-compose.yml",
  "Dockerfile",
  "compose.yml",
];

/** True if the project root carries Docker infra files (no `infra/` dir needed). */
export function isDockerOnlyProject(infraRootPath: string): boolean {
  for (const indicator of INFRA_INDICATORS) {
    if (existsSync(join(infraRootPath, indicator))) {
      logger.debug(`Found infrastructure file '${indicator}'`);
      return true;
    }
  }
  return false;
}

/**
 * Best-effort scan of a pyproject.toml for `infra-path` under a
 * `[tool.ixora]`/`[tool.agno]` table. Avoids pulling in a TOML parser for the
 * single key we care about.
 */
function readInfraPathFromPyproject(pyprojectPath: string): string | null {
  try {
    const text = readFileSync(pyprojectPath, "utf8");
    let inTable = false;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith("[")) {
        inTable = line === "[tool.ixora]" || line === "[tool.agno]";
        continue;
      }
      if (!inTable) continue;
      const m = line.match(/^infra-path\s*=\s*["']([^"']+)["']/);
      if (m) return m[1];
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Resolve the `infra` directory inside a project root:
 *   1. an `infra/` subdirectory
 *   2. a path declared in pyproject.toml `[tool.ixora]`/`[tool.agno] infra-path`
 *   3. null if neither is found
 * Port of agno's get_infra_dir_path.
 */
export function getInfraDirPath(infraRootPath: string): string | null {
  logger.debug(`Searching for an infra directory in ${infraRootPath}`);

  const infraDir = join(infraRootPath, "infra");
  if (isDir(infraDir)) return infraDir;

  const pyproject = join(infraRootPath, "pyproject.toml");
  if (isFile(pyproject)) {
    const declared = readInfraPathFromPyproject(pyproject);
    if (declared != null) {
      const declaredPath = join(infraRootPath, declared);
      if (isDir(declaredPath)) return declaredPath;
    }
  }

  logger.debug(`Could not find an infra directory at: ${infraRootPath}`);
  return null;
}
