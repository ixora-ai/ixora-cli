import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("@worksofadam/agentos-sdk", () => {
  class APIError extends Error {
    status: number;
    constructor(status: number, message = "") {
      super(message);
      this.status = status;
    }
  }
  return { APIError, AgentOSClient: class {} };
});

const { APIError } = await import("@worksofadam/agentos-sdk");
const { pushManifestSkillPaths, pushSkill, readSkillFolder } = await import(
  "../../src/lib/agent-skills.js"
);
const { resolveManifestFiles } = await import("../../src/lib/agent-manifest.js");

const SKILL_MD = "---\nname: ops-runbook\ndescription: Ops.\n---\n# Runbook\n";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ixora-skills-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function skillFolder(name = "ops-runbook"): string {
  const folder = join(dir, name);
  mkdirSync(join(folder, "references"), { recursive: true });
  mkdirSync(join(folder, "scripts", "nested"), { recursive: true });
  writeFileSync(join(folder, "SKILL.md"), SKILL_MD);
  writeFileSync(join(folder, "references", "jobs.md"), "# Jobs\n");
  writeFileSync(join(folder, "scripts", "nested", "run.sh"), "echo hi\n");
  writeFileSync(join(folder, "README.md"), "ignored\n");
  return folder;
}

describe("readSkillFolder", () => {
  it("reads SKILL.md plus references/ and scripts/ into the upload shape", () => {
    const bundle = readSkillFolder(skillFolder());
    expect(bundle.name).toBe("ops-runbook");
    expect(Object.keys(bundle.files).sort()).toEqual([
      "SKILL.md",
      "references/jobs.md",
      "scripts/nested/run.sh",
    ]);
    expect(bundle.files["SKILL.md"]).toBe(SKILL_MD);
  });

  it("rejects a missing folder, a file, and a folder without SKILL.md", () => {
    expect(() => readSkillFolder(join(dir, "nope"))).toThrow(/Skill folder not found/);
    writeFileSync(join(dir, "file.txt"), "x");
    expect(() => readSkillFolder(join(dir, "file.txt"))).toThrow(/not a folder/);
    mkdirSync(join(dir, "empty"));
    expect(() => readSkillFolder(join(dir, "empty"))).toThrow(/has no SKILL.md/);
  });
});

describe("pushSkill", () => {
  it("POSTs the bundle and maps 400/409 to manifest errors", async () => {
    const folder = skillFolder();
    const request = vi.fn().mockResolvedValue({ name: "ops-runbook", version: 2, action: "created" });
    const client = { request } as never;
    const result = await pushSkill(client, folder);
    expect(result.version).toBe(2);
    const [method, path, options] = request.mock.calls[0];
    expect([method, path]).toEqual(["POST", "/skills"]);
    const body = options.body as { name: string; files: Record<string, string> };
    expect(body.name).toBe("ops-runbook");
    expect(Object.keys(body.files)).toContain("references/jobs.md");

    request.mockRejectedValueOnce(new APIError(400, "SKILL.md must start with YAML frontmatter"));
    await expect(pushSkill(client, folder)).rejects.toThrow(/rejected: SKILL.md must start/);
    request.mockRejectedValueOnce(new APIError(409, "Skill name 'ibmi' is reserved"));
    await expect(pushSkill(client, folder)).rejects.toThrow(/reserved/);
    request.mockRejectedValueOnce(new APIError(500, "boom"));
    await expect(pushSkill(client, folder)).rejects.toThrow(APIError);
  });
});

describe("pushManifestSkillPaths", () => {
  it("pushes {path} entries and rewrites them to {name, version}; names pass through", async () => {
    skillFolder();
    const request = vi.fn().mockResolvedValue({ name: "ops-runbook", version: 3, action: "unchanged" });
    const client = { request } as never;
    const spec = resolveManifestFiles(
      { name: "A", skills: ["ibmi", { path: "./ops-runbook" }, { name: "x", version: 1 }] },
      dir,
    );
    // resolveManifestFiles made the path absolute without pushing.
    expect((spec.skills?.[1] as { path: string }).path).toBe(join(dir, "ops-runbook"));

    const { spec: pushed, pushed: results } = await pushManifestSkillPaths(client, spec, dir);
    expect(pushed.skills).toEqual([
      "ibmi",
      { name: "ops-runbook", version: 3 },
      { name: "x", version: 1 },
    ]);
    expect(results.map((r) => r.action)).toEqual(["unchanged"]);
    expect(spec.skills?.[1]).toHaveProperty("path"); // input not mutated
  });

  it("is a no-op without path entries", async () => {
    const request = vi.fn();
    const out = await pushManifestSkillPaths({ request } as never, { name: "A", skills: ["ibmi"] }, dir);
    expect(request).not.toHaveBeenCalled();
    expect(out.pushed).toEqual([]);
  });
});
