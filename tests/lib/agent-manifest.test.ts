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
  scaffoldAgent,
  slugify,
  sourceLabel,
  validateManifest,
  withSkillNames,
} from "../../src/lib/agent-manifest.js";
import { AGENT_MANIFEST_SCHEMA } from "../../src/lib/agent-manifest-schema.js";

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

const MINIMAL = "apiVersion: ixora/v3\nkind: Agent\nid: order-holds\nname: Order Holds\n";

describe("validateManifest", () => {
  it("accepts a full manifest and derives keys from the vendored schema", () => {
    expect(MANIFEST_KEYS.has("sources")).toBe(true);
    expect(MANIFEST_KEYS.has("profiles")).toBe(false);
    expect(MANIFEST_KEYS.has("stage")).toBe(false);
    expect(() =>
      validateManifest({
        apiVersion: "ixora/v3",
        kind: "Agent",
        id: "order-holds",
        name: "Order Holds",
        description: "Holds.",
        instructions: { file: "instructions.md" },
        model: "anthropic:claude-sonnet-4-6",
        sources: { system: { type: "ibmi", connection: "acmedev" } },
        tools: { list_holds: { type: "ibmi-sql", source: "system", statement: "SELECT 1" } },
        tool_files: ["tools/holds.yaml"],
        prebuilt: [{ source: "system", toolsets: ["sql"] }],
        toolkits: ["web", { name: "github", scope: "instance", include_tools: ["search_issues"] }],
        skills: ["ibmi", { name: "ops", version: 2 }, { path: "skills/mine" }],
        knowledge: "User Documents",
        learning: true,
        options: { markdown: true },
        metadata: { owner: "ops" },
      }),
    ).not.toThrow();
  });

  it.each(["true", "false", "shared", "isolated"])("accepts learning: %s, and the schema lists the two string modes", (value) => {
    const spec = parseManifestYaml(`${MINIMAL}learning: ${value}\n`, "agent.yaml");
    expect(() => validateManifest(spec)).not.toThrow();
    expect(JSON.stringify(AGENT_MANIFEST_SCHEMA.properties.learning)).toContain('"enum":["shared","isolated"]');
  });

  it("accepts offload at the agent, on a tool and on a prebuilt entry", () => {
    const spec = parseManifestYaml(
      `${MINIMAL}offload: { threshold_chars: 4000, ttl: 12h }\n` +
        "sources: { shop: { type: postgres, connection: shop_ro } }\n" +
        "tools: { top: { type: postgres-sql, source: shop, description: Top, statement: SELECT 1, offload: false } }\n" +
        "prebuilt: [{ source: shop, toolsets: [data], offload: [execute_sql] }]\n",
      "agent.yaml",
    );
    expect(MANIFEST_KEYS.has("offload")).toBe(true);
    expect(() => validateManifest(spec)).not.toThrow();
    const bad = parseManifestYaml(`${MINIMAL}prebuilt: [{ source: shop, offload: execute_sql }]\n`, "agent.yaml");
    expect(() => validateManifest(bad)).toThrow(/prebuilt entry's offload must be a list of names/);
  });

  it("accepts a skills entry that picks a scope", () => {
    const spec = parseManifestYaml(
      `${MINIMAL}skills: [{ name: ibmi, scope: instance }, { name: ops, scope: personal, version: 2 }]\n`,
      "agent.yaml",
    );
    expect(() => validateManifest(spec)).not.toThrow();
  });

  it("accepts another member's skill as owner/name or {name, owner}", () => {
    const spec = parseManifestYaml(
      `${MINIMAL}skills: [alice/order-rules, { name: ops, owner: alice, version: 2 }]\n`,
      "agent.yaml",
    );
    expect(() => validateManifest(spec)).not.toThrow();
  });

  it.each([
    [{ instructionz: "x" }, /Unknown field\(s\) in manifest: instructionz/],
    [{ stage: "published" }, /Unknown field\(s\) in manifest: stage/],
    [{ id: undefined }, /Missing required field\(s\) in manifest: id/],
    [{ apiVersion: "ixora/v2" }, /Unsupported apiVersion 'ixora\/v2'. Write the agent as an ixora\/v3 manifest/],
    [{ apiVersion: undefined }, /Missing apiVersion: set apiVersion: ixora\/v3/],
    [{ profiles: {} }, /Unknown field\(s\) in manifest: profiles/],
    [{ kind: "Team" }, /This is a team manifest \(kind: Team\)\. Apply it with `ixora teams apply`/],
    [{ kind: "Workflow" }, /Unsupported kind/],
    [{ instructions: { path: "x" } }, /instructions. must be a string/],
    [{ tools: { toolsets: ["daily_health"] } }, /Tool 'toolsets' must be a mapping/],
    [{ tool_files: "tools.yaml" }, /tool_files. must be a list/],
    [{ skills: "ibmi" }, /skills. must be a list/],
    [{ skills: [{ name: "a", path: "b" }] }, /exactly one of name or path/],
    [{ skills: [{ nam: "a" }] }, /Unknown field\(s\) in skills entry/],
    [{ skills: [{ path: "b", owner: "alice" }] }, /owner names a stored skill; it cannot go with path/],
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
    write("tools/holds.yaml", "tools:\n  list_holds:\n    type: ibmi-sql\n    source: system\n    statement: SELECT 1\n");
    write("unrelated.md", "never sent\n");
    write(
      "agent.yaml",
      `${MINIMAL}instructions: { file: ./instructions.md }\ntool_files: [./tools/holds.yaml]\n`,
    );
    const loaded = loadManifest(dir);
    expect(loaded.file).toBe(join(dir, "agent.yaml"));
    expect(loaded.manifest.instructions).toEqual({ file: "instructions.md" });
    expect(loaded.manifest.tool_files).toEqual(["tools/holds.yaml"]);
    expect(loaded.files).toEqual({
      "instructions.md": "Report holds.\n",
      "tools/holds.yaml": "tools:\n  list_holds:\n    type: ibmi-sql\n    source: system\n    statement: SELECT 1\n",
    });
    expect(bundlePaths(loaded)).toEqual(["agent.yaml", "instructions.md", "tools/holds.yaml"]);
  });

  it("accepts a single-file agent and sends no files", () => {
    const file = write("order-holds.yaml", `${MINIMAL}instructions: Report holds.\n`);
    const loaded = loadManifest(file);
    expect(loaded.files).toEqual({});
    expect(loaded.manifest.instructions).toBe("Report holds.");
  });

  it("names local skill folders by frontmatter, else by folder, in personal scope, without pushing", () => {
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
    // diff compares against the applier's personal skill, where apply pushes it.
    expect(withSkillNames(loaded).skills).toEqual([
      "ibmi",
      { name: "ops-runbook", scope: "personal" },
      { name: "b", scope: "personal" },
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
      () => loadManifest(write("agent.yaml", `${MINIMAL}tool_files: [tools/x.yaml]\n`)),
      /tool_files not found/,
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
    expect(readGitSource(dir, ["agent.yaml"])).toEqual({ ref: null, commit: null, dirty: false });
  });

  it("reports the branch, the tag at HEAD, and dirtiness of the bundle paths only", () => {
    write("agent.yaml", MINIMAL);
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("commit", "-q", "-m", "init");

    const branch = readGitSource(dir, ["agent.yaml"]);
    expect(branch.ref).toBe("main");
    expect(branch.commit).toMatch(/^[0-9a-f]{7,}$/);
    expect(branch.dirty).toBe(false);

    write("unrelated.md", "x");
    expect(readGitSource(dir, ["agent.yaml"]).dirty).toBe(false);
    write("agent.yaml", `${MINIMAL}description: edited\n`);
    expect(readGitSource(dir, ["agent.yaml"]).dirty).toBe(true);

    git("commit", "-q", "-am", "edit");
    git("tag", "v1.1.0");
    expect(readGitSource(dir, ["agent.yaml"])).toMatchObject({ ref: "v1.1.0", dirty: false });
  });
});

describe("sourceLabel", () => {
  it.each([
    [{ ref: "main", commit: "3f9c2e1", dirty: false }, "main@3f9c2e1"],
    [{ ref: "v1.1.0", commit: "3f9c2e1", dirty: false }, "v1.1.0@3f9c2e1"],
    [{ ref: "main", commit: "3f9c2e1", dirty: true }, "main@3f9c2e1, dirty"],
    [{ ref: null, commit: "3f9c2e1", dirty: false }, "3f9c2e1"],
    [{ ref: null, commit: "3f9c2e1", dirty: true }, "3f9c2e1, dirty"],
    [{ ref: "main", commit: null, dirty: false }, null],
    [null, null],
  ])("%j → %j", (source, label) => {
    expect(sourceLabel(source)).toBe(label);
  });
});

describe("scaffoldAgent", () => {
  it("writes an ixora/v3 IBM i starter by default: one source, one tool, the built-in toolsets", () => {
    const files = scaffoldAgent({ id: "order-holds", type: "ibmi" });
    expect(Object.keys(files)).toEqual(["agent.yaml", "instructions.md"]);
    for (const [rel, text] of Object.entries(files)) write(rel, text);

    const manifest = files["agent.yaml"] ?? "";
    expect(manifest.startsWith("# yaml-language-server: $schema=")).toBe(true);
    expect(manifest).toContain("agent-manifest.v3.schema.json");
    expect(manifest).not.toContain("security");
    const loaded = loadManifest(dir);
    expect(loaded.manifest).toMatchObject({
      apiVersion: "ixora/v3",
      kind: "Agent",
      id: "order-holds",
      name: "Order Holds",
      instructions: { file: "instructions.md" },
      prebuilt: [{ source: "main", toolsets: ["sql", "discovery", "cl"] }],
    });
    expect(loaded.manifest.sources?.main?.type).toBe("ibmi");
    const tool = loaded.manifest.tools?.system_status;
    expect(tool).toMatchObject({ type: "ibmi-sql", source: "main" });
    expect(String(tool?.statement)).toContain("FROM QSYS2.SYSTEM_STATUS_INFO");
  });

  it("takes a display name, quoting it when YAML needs that", () => {
    const text = scaffoldAgent({ id: "jobs", name: "Jobs: the monitor", type: "postgres" })["agent.yaml"] ?? "";
    expect(parseManifestYaml(text, "scaffold").name).toBe("Jobs: the monitor");
  });
});

describe("slugify", () => {
  it("mirrors agno's strict component-id mint", () => {
    expect(slugify("Active Jobs Monitor")).toBe("active-jobs-monitor");
    expect(slugify("  QSYS/Auditor v2!! ")).toBe("qsys-auditor-v2");
    expect(slugify("---")).toBe("component");
  });
});
