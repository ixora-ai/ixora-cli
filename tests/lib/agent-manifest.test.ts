import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MANIFEST_KEYS,
  ManifestError,
  bundlePath,
  bundlePaths,
  loadManifest,
  parseManifestYaml,
  readGitSource,
  scaffoldManifest,
  slugify,
  validateManifest,
  withSkillNames,
} from "../../src/lib/agent-manifest.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ixora-manifest-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(rel: string, text: string): string {
  const path = join(dir, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  return path;
}

const MINIMAL = "kind: Agent\nid: order-holds\nname: Order Holds\n";

describe("validateManifest", () => {
  it("accepts a full v2 manifest and derives keys from the vendored schema", () => {
    expect(MANIFEST_KEYS.has("profiles")).toBe(true);
    expect(MANIFEST_KEYS.has("stage")).toBe(false);
    expect(MANIFEST_KEYS.has("db")).toBe(false);
    expect(() =>
      validateManifest({
        apiVersion: "ixora/v2",
        kind: "Agent",
        id: "order-holds",
        name: "Order Holds",
        description: "Holds.",
        instructions: { file: "instructions.md" },
        model: "anthropic:claude-sonnet-4-6",
        profiles: { inspect: { requires: { objects: [] } } },
        tools: { profile: "inspect", toolsets: [], ibmi: {}, ibmi_files: ["tools/holds.yaml"] },
        skills: ["ibmi", { name: "ops", version: 2 }, { path: "skills/mine" }],
        knowledge: "User Documents",
        learning: true,
        options: { markdown: true },
        metadata: { owner: "ops" },
      }),
    ).not.toThrow();
  });

  it.each([
    [{ instructionz: "x" }, /Unknown field\(s\) in manifest: instructionz/],
    [{ stage: "published" }, /Unknown field\(s\) in manifest: stage/],
    [{ id: undefined }, /Missing required field\(s\) in manifest: id/],
    [{ apiVersion: "ixora/v1" }, /Unsupported apiVersion 'ixora\/v1'/],
    [{ kind: "Team" }, /Unsupported kind/],
    [{ instructions: { path: "x" } }, /instructions. must be a string/],
    [{ tools: { toolsetz: [] } }, /Unknown field\(s\) in tools: toolsetz/],
    [{ tools: { ibmi: [] } }, /tools\.ibmi. must be a mapping/],
    [{ tools: { ibmi_files: "tools.yaml" } }, /tools\.ibmi_files. must be a list/],
    [{ skills: "ibmi" }, /skills. must be a list/],
    [{ skills: [{ name: "a", path: "b" }] }, /exactly one of name or path/],
    [{ skills: [{ nam: "a" }] }, /Unknown field\(s\) in skills entry/],
  ])("rejects %j", (patch, pattern) => {
    const spec = { ...parseManifestYaml(MINIMAL, "m"), ...patch };
    expect(() => validateManifest(spec as never)).toThrow(pattern);
  });
});

describe("parseManifestYaml", () => {
  it("parses a mapping and rejects empty input, lists and bad YAML", () => {
    expect(parseManifestYaml("name: A\n", "f")).toEqual({ name: "A" });
    expect(() => parseManifestYaml("", "f")).toThrow(ManifestError);
    expect(() => parseManifestYaml("- a\n", "f")).toThrow(/must be a YAML mapping/);
    expect(() => parseManifestYaml("name: [\n", "f")).toThrow(/Invalid YAML/);
  });
});

describe("bundlePath", () => {
  it("normalizes to a relative POSIX key and refuses escapes", () => {
    expect(bundlePath("./tools/holds.yaml", "f")).toBe("tools/holds.yaml");
    expect(bundlePath("tools\\holds.yaml", "f")).toBe("tools/holds.yaml");
    expect(bundlePath("a/../b.md", "f")).toBe("b.md");
    for (const bad of ["../x.md", "a/../../x.md", "/etc/passwd", "C:/x.md"]) {
      expect(() => bundlePath(bad, "instructions.file")).toThrow(
        /instructions\.file must be a relative path inside the manifest's folder/,
      );
    }
  });
});

describe("loadManifest", () => {
  it("reads a folder's agent.yaml and every file it references, keyed as the manifest names them", () => {
    write("instructions.md", "Report holds.\n");
    write("tools/holds.yaml", "tools:\n  list_holds:\n    statement: SELECT 1\n");
    write("unrelated.md", "never sent\n");
    write(
      "agent.yaml",
      `${MINIMAL}instructions: { file: ./instructions.md }\ntools:\n  ibmi_files: [./tools/holds.yaml]\n`,
    );
    const loaded = loadManifest(dir);
    expect(loaded.file).toBe(join(dir, "agent.yaml"));
    expect(loaded.manifest.instructions).toEqual({ file: "instructions.md" });
    expect(loaded.manifest.tools?.ibmi_files).toEqual(["tools/holds.yaml"]);
    expect(loaded.files).toEqual({
      "instructions.md": "Report holds.\n",
      "tools/holds.yaml": "tools:\n  list_holds:\n    statement: SELECT 1\n",
    });
    expect(bundlePaths(loaded)).toEqual(["agent.yaml", "instructions.md", "tools/holds.yaml"]);
  });

  it("accepts a single-file agent and sends no files", () => {
    const file = write("order-holds.yaml", `${MINIMAL}instructions: Report holds.\n`);
    const loaded = loadManifest(file);
    expect(loaded.files).toEqual({});
    expect(loaded.manifest.instructions).toBe("Report holds.");
  });

  it("names local skill folders by frontmatter, else by folder, without pushing", () => {
    write("skills/a/SKILL.md", "---\nname: ops-runbook\ndescription: d\n---\n# A\n");
    write("skills/b/SKILL.md", "# no frontmatter\n");
    const file = write(
      "agent.yaml",
      `${MINIMAL}skills: [ibmi, { path: ./skills/a }, { path: skills/b }]\n`,
    );
    const loaded = loadManifest(file);
    expect(loaded.skills.map((s) => [s.path, s.name])).toEqual([
      ["skills/a", "ops-runbook"],
      ["skills/b", "b"],
    ]);
    expect(withSkillNames(loaded).skills).toEqual([
      "ibmi",
      { name: "ops-runbook" },
      { name: "b" },
    ]);
    expect(loaded.manifest.skills?.[1]).toEqual({ path: "skills/a" }); // input untouched
  });

  it.each([
    ["missing manifest", () => loadManifest(join(dir, "nope.yaml")), /Manifest not found/],
    ["folder without agent.yaml", () => loadManifest(dir), /No agent\.yaml in/],
    [
      "escaping reference",
      () => loadManifest(write("agent.yaml", `${MINIMAL}instructions: { file: ../secret.md }\n`)),
      /instructions\.file must be a relative path/,
    ],
    [
      "missing referenced file",
      () => loadManifest(write("agent.yaml", `${MINIMAL}tools: { ibmi_files: [tools/x.yaml] }\n`)),
      /tools\.ibmi_files not found/,
    ],
    [
      "skill folder without SKILL.md",
      () => loadManifest(write("agent.yaml", `${MINIMAL}skills: [{ path: skills/none }]\n`)),
      /SKILL\.md of skills path skills\/none not found/,
    ],
  ])("rejects a %s", (_what, load, pattern) => {
    expect(load).toThrow(pattern);
  });
});

describe("readGitSource", () => {
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c", "user.email=t@example.com",
        "-c", "user.name=t",
        "-c", "commit.gpgsign=false",
        "-c", "tag.gpgsign=false",
        "-c", "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd: dir, stdio: "ignore" },
    );

  it("is empty outside a repository", () => {
    expect(readGitSource(dir, ["agent.yaml"])).toEqual({
      source: { ref: null, commit: null, dirty: false },
      display: null,
    });
  });

  it("reports the branch, the tag at HEAD, and dirtiness of the bundle paths only", () => {
    write("agent.yaml", MINIMAL);
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("commit", "-q", "-m", "init");

    const branch = readGitSource(dir, ["agent.yaml"]);
    expect(branch.source.ref).toBe("main");
    expect(branch.source.commit).toMatch(/^[0-9a-f]{7,}$/);
    expect(branch.source.dirty).toBe(false);
    expect(branch.display).toBe(`main@${branch.source.commit}`);

    write("unrelated.md", "x");
    expect(readGitSource(dir, ["agent.yaml"]).source.dirty).toBe(false);
    write("agent.yaml", `${MINIMAL}description: edited\n`);
    expect(readGitSource(dir, ["agent.yaml"]).source.dirty).toBe(true);

    git("commit", "-q", "-am", "edit");
    git("tag", "v1.1.0");
    const tagged = readGitSource(dir, ["agent.yaml"]);
    expect(tagged.source).toMatchObject({ ref: "v1.1.0", dirty: false });
    expect(tagged.display).toBe("v1.1.0");
  });
});

describe("scaffoldManifest", () => {
  it("emits a valid v2 manifest with the schema header", () => {
    const text = scaffoldManifest({ name: "Jobs Monitor" });
    expect(text.startsWith("# yaml-language-server: $schema=")).toBe(true);
    expect(text).toContain("agent-manifest.v2.schema.json");
    const spec = parseManifestYaml(text, "scaffold");
    expect(spec).toMatchObject({ apiVersion: "ixora/v2", kind: "Agent", id: "jobs-monitor" });
    expect(() => validateManifest(spec)).not.toThrow();
  });
});

describe("slugify", () => {
  it("mirrors agno's strict component-id mint", () => {
    expect(slugify("Active Jobs Monitor")).toBe("active-jobs-monitor");
    expect(slugify("  QSYS/Auditor v2!! ")).toBe("qsys-auditor-v2");
    expect(slugify("---")).toBe("component");
  });
});
