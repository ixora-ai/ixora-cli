import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

// `npx skills` and `ixora skills install` read each SKILL.md frontmatter as
// strict YAML. `npx skills` also scans .agents/skills/, which holds the skills
// for people who work on this repo.
const ROOT = join(fileURLToPath(import.meta.url), "..", "..", "..");
const skills = (dir: string): string[] =>
  readdirSync(join(ROOT, dir), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `${dir}/${entry.name}/SKILL.md`);

function frontmatter(rel: string): Record<string, unknown> {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(readFileSync(join(ROOT, rel), "utf8"));
  expect(match, `${rel} has no frontmatter`).not.toBeNull();
  return parse(match![1]) as Record<string, unknown>;
}

describe("SKILL.md frontmatter", () => {
  it.each(skills("plugins/use-ixora/skills"))("%s is a shipped skill", (rel) => {
    const meta = frontmatter(rel);
    expect(typeof meta.name).toBe("string");
    expect(typeof meta.description).toBe("string");
    expect(meta.metadata).toBeUndefined();
  });

  it.each(skills(".agents/skills"))("%s is hidden from skill installers", (rel) => {
    const meta = frontmatter(rel);
    expect(typeof meta.description).toBe("string");
    expect(meta.metadata).toEqual({ internal: true });
  });
});
