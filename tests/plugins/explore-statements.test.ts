import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The build skill tells a coding agent how to hand a SQL statement to
// `ixora explore validate|sql`. Inside shell double quotes `$` expands
// (MYLIB.CUST$MST arrives as MYLIB.CUST, and the IBM i answers SQL0204) and `"`
// ends the string, so the documented form must deliver the statement byte for byte.
const ROOT = join(fileURLToPath(import.meta.url), "..", "..", "..");
const SKILL = "plugins/use-ixora/skills/build-ixora-agent";
const PAGES = [
  `${SKILL}/SKILL.md`,
  `${SKILL}/references/introspection.md`,
  `${SKILL}/references/tool-yaml.md`,
  "docs/runtime/explore.md",
];
// What double quotes would change: `$` in names, `$#`, a delimited identifier;
// plus an odd apostrophe in a comment, which bash 3.2 misparses in a heredoc
// inside `$(…)`.
const STATEMENT = [
  "-- don't guess: CUST$MST is the customer master",
  'SELECT "Name", CUSNO FROM MYLIB.CUST$MST, MYLIB.X$#Y',
  "WHERE CUSNO = :customer AND NOTE <> 'it''s'",
].join("\n");
const SHELLS = ["sh", "bash", "zsh"].filter((sh) => spawnSync(sh, ["-c", "exit 0"]).status === 0);

describe("SQL statements in the build skill", () => {
  it.each(PAGES)("%s never puts a statement in shell double quotes", (page) => {
    const text = readFileSync(join(ROOT, page), "utf8");
    expect(text.match(/.*\bexplore\b.*\b(?:validate|sql)\b.*"<[^"\n]*>".*/)?.[0]).toBeUndefined();
    expect(text.match(/.*\$\(cat <<.*/)?.[0]).toBeUndefined();
  });

  it.each(SHELLS)("the SKILL.md recipe hands the statement to ixora verbatim (%s)", (shell) => {
    const block = /```bash\n([^`]*<<'SQL'[^`]*)```/.exec(
      readFileSync(join(ROOT, SKILL, "SKILL.md"), "utf8"),
    )?.[1];
    expect(block).toBeDefined();
    const dir = mkdtempSync(join(tmpdir(), "ixora-skill-"));
    try {
      const script = block!
        .replace(/<file>/g, join(dir, "stmt"))
        .replace(/<[A-Za-z][^<>\n]*>/g, "X")
        .replace(/(<<'SQL'[^\n]*\n)X\n/, (_, head: string) => `${head}${STATEMENT}\n`);
      const run = spawnSync(
        shell,
        ["-c", `ixora() { for a in "$@"; do last=$a; done; }\n${script}\nprintf '%s' "$last"`],
        { encoding: "utf8" },
      );
      expect(run.stderr).toBe("");
      expect(run.stdout).toBe(STATEMENT);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
