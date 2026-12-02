// The use-ixora skill's docs/ is a symlink to the repo's docs/ tree so that
// git-clone installs (`npx skills add ixora-ai/ixora-cli`) pick up the docs.
// npm excludes symlinks from packages, so `prepack` runs this script to
// replace the symlink with a real copy before the tarball is built, and
// `postpack` runs it with --restore to put the symlink back afterward.
import { cpSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const src = join(root, "docs");
const dest = join(root, "plugins", "use-ixora", "skills", "use-ixora", "docs");

rmSync(dest, { recursive: true, force: true });
if (process.argv.includes("--restore")) {
  symlinkSync("../../../../docs", dest);
  console.log(`Restored symlink ${dest} -> ../../../../docs`);
} else {
  cpSync(src, dest, { recursive: true, dereference: true });
  console.log(`Synced docs/ -> ${dest}`);
}
