import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MANIFEST_KEYS,
  ManifestError,
  parseManifestYaml,
  readIbmiToolsFile,
  resolveManifestFiles,
  scaffoldManifest,
  slugify,
  validateManifest,
} from "../../src/lib/agent-manifest.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ixora-manifest-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("validateManifest", () => {
  it("accepts a full v1 manifest and derives keys from the vendored schema", () => {
    expect(MANIFEST_KEYS.has("tools")).toBe(true);
    expect(MANIFEST_KEYS.has("ibmiTools")).toBe(false);
    expect(() =>
      validateManifest({
        apiVersion: "ixora/v1",
        kind: "Agent",
        id: "a",
        name: "A",
        model: "anthropic:claude-sonnet-4-6",
        instructions: { file: "./i.md" },
        tools: { toolsets: ["daily_health"], ibmi: { t: { source: "default" } }, ibmi_files: [] },
        skills: ["ibmi", { name: "ops", version: 2 }, { path: "./s" }],
        knowledge: "User Documents",
        learning: true,
        stage: "draft",
        options: { markdown: true },
        metadata: { owner: "me" },
      }),
    ).not.toThrow();
  });

  it.each([
    [{ name: "A", instructionz: "x" }, /Unknown field\(s\) in manifest: instructionz/],
    [{ name: "A", ibmiTools: [] }, /Unknown field\(s\) in manifest: ibmiTools/],
    [{ name: "A", apiVersion: "ixora/v2" }, /Unsupported apiVersion/],
    [{ name: "A", kind: "Team" }, /Unsupported kind/],
    [{ name: "A", stage: "live" }, /Invalid stage/],
    [{ name: "A", model: "claude-sonnet-4-6" }, /Invalid model/],
    [{ name: "A", tools: { toolsetz: [] } }, /Unknown field\(s\) in tools: toolsetz/],
    [{ name: "A", tools: { ibmi: [] } }, /tools\.ibmi. must be a mapping/],
    [{ name: "A", instructions: { path: "x" } }, /instructions. must be a string/],
    [{ name: "A", skills: "ibmi" }, /skills. must be a list/],
    [{ name: "A", skills: [{ name: "a", path: "b" }] }, /exactly one of name or path/],
    [{ name: "A", skills: [{ nam: "a" }] }, /Unknown field\(s\) in skills entry/],
    [{ name: "A", knowledge: "  " }, /Invalid knowledge/],
    [{ model: "anthropic:x" }, /Provide a manifest/],
  ])("rejects %j", (spec, pattern) => {
    expect(() =>
      validateManifest(spec as never, { requireIdOrName: true }),
    ).toThrow(pattern);
  });

  it("does not require id/name for a sparse update", () => {
    expect(() => validateManifest({ model: "anthropic:x" })).not.toThrow();
  });
});

describe("parseManifestYaml", () => {
  it("parses a mapping, treats empty input as {}, rejects lists and bad YAML", () => {
    expect(parseManifestYaml("name: A\n", "f")).toEqual({ name: "A" });
    expect(parseManifestYaml("", "f")).toEqual({});
    expect(() => parseManifestYaml("- a\n", "f")).toThrow(ManifestError);
    expect(() => parseManifestYaml("name: [\n", "f")).toThrow(/Invalid YAML/);
  });
});

describe("resolveManifestFiles", () => {
  it("inlines instructions files and merges ibmi_files into tools.ibmi", () => {
    writeFileSync(join(dir, "i.md"), "Be terse.\n");
    mkdirSync(join(dir, "tools"));
    writeFileSync(
      join(dir, "tools", "jobs.yaml"),
      "sources: {default: {host: x}}\ntools:\n  jobs:\n    source: default\n    description: d\n    statement: SELECT 1\n",
    );
    writeFileSync(join(dir, "tools", "bare.yaml"), "bare:\n  source: default\n  description: d\n");
    const resolved = resolveManifestFiles(
      {
        name: "A",
        instructions: { file: "./i.md" },
        tools: {
          toolsets: ["daily_health"],
          ibmi: { inline: { source: "default", description: "d" } },
          ibmi_files: ["./tools/jobs.yaml", "tools/bare.yaml"],
        },
      },
      dir,
    );
    expect(resolved.instructions).toBe("Be terse.\n");
    expect(Object.keys(resolved.tools?.ibmi ?? {})).toEqual(["inline", "jobs", "bare"]);
    expect(resolved.tools?.ibmi_files).toBeUndefined();
    expect(resolved.tools?.toolsets).toEqual(["daily_health"]);
  });

  it("rejects a duplicate tool name and a missing file; makes skill paths absolute", () => {
    writeFileSync(join(dir, "t.yaml"), "tools:\n  dup:\n    source: default\n");
    expect(() =>
      resolveManifestFiles(
        { name: "A", tools: { ibmi: { dup: {} }, ibmi_files: ["t.yaml"] } },
        dir,
      ),
    ).toThrow(/defined twice/);
    expect(() =>
      resolveManifestFiles({ name: "A", instructions: { file: "nope.md" } }, dir),
    ).toThrow(/instructions path not found/);
    const withPath = resolveManifestFiles({ name: "A", skills: [{ path: "./s" }] }, dir);
    expect(withPath.skills).toEqual([{ path: join(dir, "s") }]);
  });

  it("readIbmiToolsFile rejects non-mapping files", () => {
    writeFileSync(join(dir, "list.yaml"), "- a\n");
    expect(() => readIbmiToolsFile(join(dir, "list.yaml"))).toThrow(/must be a YAML mapping/);
    writeFileSync(join(dir, "bad.yaml"), "tools: [1]\n");
    expect(() => readIbmiToolsFile(join(dir, "bad.yaml"))).toThrow(/'tools' must be a mapping/);
  });
});

describe("slugify", () => {
  it("mirrors agno's strict component-id mint", () => {
    expect(slugify("Active Jobs Monitor")).toBe("active-jobs-monitor");
    expect(slugify("  QSYS/Auditor v2!! ")).toBe("qsys-auditor-v2");
    expect(slugify("---")).toBe("component");
    expect(slugify("Ünïcode Ok")).toBe("ünïcode-ok");
  });
});

describe("scaffoldManifest", () => {
  it("emits a valid v1 manifest with the schema header", () => {
    const text = scaffoldManifest({ name: "Jobs Monitor" });
    expect(text.startsWith("# yaml-language-server: $schema=")).toBe(true);
    const spec = parseManifestYaml(text, "scaffold");
    expect(spec.id).toBe("jobs-monitor");
    expect(spec.apiVersion).toBe("ixora/v1");
    expect(() => validateManifest(spec, { requireIdOrName: true })).not.toThrow();
  });
});
