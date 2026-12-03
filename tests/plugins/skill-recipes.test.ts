import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Recipes the shipped skills and docs hand a coding agent: each must do what
// its prose says, since the agent runs it as written.
const ROOT = join(fileURLToPath(import.meta.url), "..", "..", "..");
const SKILL = "plugins/use-ixora/skills/build-ibmi-agent";
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");
const SHELLS = ["sh", "bash", "zsh"].filter((sh) => spawnSync(sh, ["-c", "exit 0"]).status === 0);

/** Every Markdown file under `dir`, not following symlinks (use-ixora's docs/ links to docs/). */
function markdown(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return markdown(rel);
    return entry.isFile() && entry.name.endsWith(".md") ? [rel] : [];
  });
}

describe("the profile scripts' password check", () => {
  const check = /```bash\n\s*(grep [^\n]*<choose>[^\n]*)\n/.exec(read(`${SKILL}/SKILL.md`))?.[1];

  it.each(SHELLS)("names a script whose <choose> was replaced, never the password (%s)", (shell) => {
    expect(check).toBeDefined();
    const dir = mkdtempSync(join(tmpdir(), "ixora-profiles-"));
    try {
      mkdirSync(join(dir, "profiles"));
      const line = (password: string): string =>
        `CL: CRTUSRPRF USRPRF(MWJOBS) PASSWORD(${password}) SPCAUT(*JOBCTL) INLMNU(*SIGNOFF) LMTCPB(*YES);\n`;
      const header = "-- Type the password over <choose> in the ACS editor and keep the quotes.\n";
      writeFileSync(join(dir, "profiles", "jobs.sql"), header + line("'<choose>'"));
      writeFileSync(join(dir, "profiles", "operator.sql"), header + "-- Notes:\n");
      const run = (): string =>
        spawnSync(shell, ["-c", check!], { cwd: dir, encoding: "utf8" }).stdout;
      expect(run()).toBe("");

      writeFileSync(join(dir, "profiles", "release.sql"), header + line("'Secr3t9x'"));
      writeFileSync(join(dir, "profiles", "audit.sql"), header + line("Plain7pw").toLowerCase());
      const out = run();
      expect(out.split("\n").filter(Boolean).sort()).toEqual(["profiles/audit.sql", "profiles/release.sql"]);
      expect(out).not.toMatch(/secr3t9x|plain7pw/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is required before every commit of profiles/", () => {
    const skill = read(`${SKILL}/SKILL.md`);
    expect(skill).toContain("**Never commit a password.**");
    expect(read(`${SKILL}/references/profiles.md`)).toContain("never save it to this file");
  });
});

describe("trace lookups", () => {
  const pages = [...markdown("docs"), ...markdown("plugins")];

  it.each(pages)("%s never passes a run id to traces get", (page) => {
    expect(read(page).match(/.*traces get\s+(?:"?\$\{?R(?:UN_)?ID\b|<run_id>).*/)?.[0]).toBeUndefined();
  });
});

describe("skill output format", () => {
  const pages = markdown("plugins");

  it.each(pages)("%s runs no command with -o table or -o wide", (page) => {
    const commands = read(page)
      .split("\n")
      .filter((l) => /(^|[\s`$(])ixora\s/.test(l))
      .map((l) => l.replace(/Do not use `-o table` or `-o wide`/g, ""));
    for (const line of commands) expect(line).not.toMatch(/-o (table|wide)\b/);
  });
});

describe("the build skill's profile step", () => {
  const skill = read(`${SKILL}/SKILL.md`);
  const profiles = read(`${SKILL}/references/profiles.md`);

  it("is offered after the first diff, which toolsets-only builds reach too", () => {
    const step = skill.slice(skill.indexOf("### Design the profiles"));
    expect(step.split("\n\n")[1]).toMatch(/^After the first successful `ixora agents diff`/);
  });

  it("reads bind as JSON and documents the JSON bind returns", () => {
    const blocks = [...skill.matchAll(/```bash\n([^`]*)```/g)].map((m) => m[1] ?? "");
    const binds = blocks.flatMap((b) => b.split("\n")).filter((l) => l.startsWith("ixora agents bind"));
    expect(binds.length).toBeGreaterThan(0);
    for (const bind of binds) expect(bind).toContain("--json");
    expect(skill).toMatch(/Bind's JSON[^\n]*`findings\[\]`[^\n]*`unknown`[^\n]*`notes\[\]`/);
    expect(profiles).toMatch(/`ixora agents bind [^`]*--json`/);
  });

  it("rehearses toolset tools with their statement, which explore tool cannot resolve", () => {
    const rehearse = profiles.slice(profiles.indexOf("## Rehearse"));
    expect(rehearse).toContain("ixora agents toolsets get <toolset> | jq -r '.tool_metadata.<tool>.statement'");
    expect(rehearse).toContain('ixora explore -c <connection> sql -- "$(cat <tool>.sql)"');
  });
});
