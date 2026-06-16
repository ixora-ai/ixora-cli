import { readdirSync } from "node:fs";
import { extname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";

import { logger } from "./logging.js";

/** Directories never scanned for resource modules. Mirrors agno's ignored_dirs. */
const IGNORED_DIRS = new Set([
  "ignore",
  "test",
  "tests",
  "config",
  "node_modules",
  "secrets",
  "example_secrets",
  "__pycache__",
  ".git",
]);

const SUPPORTED_EXTS = new Set([".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"]);
const TS_EXTS = new Set([".ts", ".mts", ".cts"]);

export interface LoadedModule {
  file: string;
  exports: Record<string, unknown>;
}

/** Recursively collect importable resource files under `dir`, skipping ignored dirs. */
export function findResourceFiles(dir: string): string[] {
  const files: string[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) {
        logger.debug(`Skipping ignored directory: ${full}`);
        continue;
      }
      files.push(...findResourceFiles(full));
    } else if (entry.isFile()) {
      const ext = extname(entry.name);
      if (!SUPPORTED_EXTS.has(ext)) continue;
      // Skip declaration files and index re-exports' siblings as needed.
      if (entry.name.endsWith(".d.ts")) continue;
      files.push(full);
    }
  }
  return files;
}

// jiti instance is created lazily (only when a TS workspace file is loaded).
let jitiInstance: { import: (id: string) => Promise<unknown> } | null = null;
async function getJiti(): Promise<{ import: (id: string) => Promise<unknown> }> {
  if (jitiInstance == null) {
    const { createJiti } = (await import("jiti")) as {
      createJiti: (
        id: string,
        opts?: Record<string, unknown>,
      ) => { import: (id: string) => Promise<unknown> };
    };
    jitiInstance = createJiti(import.meta.url, { interopDefault: true });
  }
  return jitiInstance;
}

function pathContainsIgnoredDir(file: string, root: string): boolean {
  const rel = file.startsWith(root) ? file.slice(root.length) : file;
  return rel
    .split(sep)
    .some((part) => IGNORED_DIRS.has(part));
}

/** Import one workspace module. `.ts`/`.mts` go through jiti; `.js`/`.mjs` are native. */
export async function importWorkspaceModule(file: string): Promise<Record<string, unknown>> {
  const ext = extname(file);
  if (TS_EXTS.has(ext)) {
    const jiti = await getJiti();
    return (await jiti.import(file)) as Record<string, unknown>;
  }
  return (await import(pathToFileURL(file).href)) as Record<string, unknown>;
}

/**
 * Load every resource module under `infraDir`. Returns each module's file path
 * and its exported namespace. Errors loading a single file are re-thrown
 * (matching agno, which raises on a bad resource file).
 */
export async function loadWorkspaceModules(infraDir: string): Promise<LoadedModule[]> {
  const files = findResourceFiles(infraDir);
  const loaded: LoadedModule[] = [];
  for (const file of files) {
    if (pathContainsIgnoredDir(file, infraDir)) continue;
    logger.debug(`Reading file: ${file}`);
    try {
      const exports = await importWorkspaceModule(file);
      loaded.push({ file, exports });
    } catch (e) {
      logger.warning(`Error in ${file}`);
      throw e;
    }
  }
  return loaded;
}
