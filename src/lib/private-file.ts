import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";

// Files that hold secrets (.env, api.env, cached tokens) and the directory
// they live in are owner-only from the moment they exist.

/** Create `dir` (and missing parents) with mode 0700, and tighten it when it already exists. */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

/**
 * Replace `file` with `content`, mode 0600 from the first byte: written to a
 * fresh temp file beside it, then renamed over it. A reader sees the old file
 * or the new one, never a partial or wider-permission one. The parent
 * directory must exist.
 */
export function writePrivateFile(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  try {
    writeFileSync(tmp, content, { encoding: "utf-8", mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}
