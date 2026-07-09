// Mirror the repo's docs/ tree into the use-ixora skill as real files.
// The skill's SKILL.md points agents at docs/ as the authoritative flag
// reference, but npm excludes symlinks from packages — so a symlink there
// ships nothing and `ixora skills install` installs the skill without its
// docs. Runs as part of `npm run build` (and therefore prepublishOnly).
import { cpSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const src = join(root, "docs");
const dest = join(root, "plugins", "use-ixora", "skills", "use-ixora", "docs");

rmSync(dest, { recursive: true, force: true });
cpSync(src, dest, { recursive: true, dereference: true });
console.log(`Synced docs/ -> ${dest}`);
