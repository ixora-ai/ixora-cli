import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `ixora agents skills push|list|get|delete` and the manifest `skills: [{path}]`
// auto-push that runs before `agents create|apply|update` compile.

const requestFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    agents = { get: vi.fn() };
  }
  class StubError extends Error {}
  class APIError extends Error {
    status: number;
    constructor(status: number, message = "") {
      super(message);
      this.status = status;
    }
  }
  class NotFoundError extends APIError {
    constructor(message = "") {
      super(404, message);
    }
  }
  return {
    AgentOSClient,
    APIError,
    AuthenticationError: StubError,
    BadRequestError: StubError,
    InternalServerError: StubError,
    NotFoundError,
    RateLimitError: StubError,
    RemoteServerUnavailableError: StubError,
    UnprocessableEntityError: StubError,
  };
});

const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");
const { APIError } = await import("@worksofadam/agentos-sdk");

const BASE = ["--url", "http://test"];
const SKILL_MD = "---\nname: ops-runbook\ndescription: Ops triage.\n---\n# Runbook\n";

const RECORD = {
  id: "r1",
  name: "ops-runbook",
  version: 1,
  user_id: null,
  builtin: false,
  description: "Ops triage.",
  frontmatter: { name: "ops-runbook", description: "Ops triage." },
  scripts: [],
  references: ["jobs.md"],
  content_hash: "h",
  created_at: "2026-09-17T00:00:00Z",
  referenced_by: [] as Array<{ component_id: string; name: string | null; version: number }>,
};

let tmpDir: string;

function skillFolder(name = "ops-runbook"): string {
  const folder = join(tmpDir, name);
  mkdirSync(join(folder, "references"), { recursive: true });
  writeFileSync(join(folder, "SKILL.md"), SKILL_MD);
  writeFileSync(join(folder, "references", "jobs.md"), "# Jobs\n");
  return folder;
}

async function run(...args: string[]): Promise<void> {
  const program = createProgram();
  const fmt = args.includes("-o") ? [] : ["-o", "table"];
  await program.parseAsync(["node", "ixora", "agents", ...args, ...fmt, ...BASE]);
}

describe("agents skills", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    requestFn.mockReset();
    tmpDir = mkdtempSync(join(tmpdir(), "ixora-skills-cmd-"));
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const stderr = () => stderrSpy.mock.calls.map((c) => String(c[0])).join("");
  const stdout = () => stdoutSpy.mock.calls.map((c) => String(c[0])).join("");

  it("push uploads the folder contents and reports the version", async () => {
    requestFn.mockResolvedValue({ ...RECORD, action: "created" });
    await run("skills", "push", skillFolder());
    const [method, path, options] = requestFn.mock.calls[0] ?? [];
    expect([method, path]).toEqual(["POST", "/skills"]);
    const body = (options as { body: { name: string; files: Record<string, string> } }).body;
    expect(body.name).toBe("ops-runbook");
    expect(Object.keys(body.files).sort()).toEqual(["SKILL.md", "references/jobs.md"]);
    expect(stderr()).toContain("Pushed skill 'ops-runbook' version 1");
    expect(process.exitCode).toBe(0);
  });

  it("push warns which agents still pin an older version", async () => {
    requestFn.mockResolvedValue({
      ...RECORD,
      version: 2,
      action: "created",
      referenced_by: [
        { component_id: "jobs-monitor", name: "Jobs Monitor", version: 1 },
        { component_id: "fresh", name: "Fresh", version: 2 },
      ],
    });
    await run("skills", "push", skillFolder());
    expect(stderr()).toContain("Pushed skill 'ops-runbook' version 2");
    expect(stderr()).toContain(
      "1 agent(s) still pin an older version of 'ops-runbook':\n- jobs-monitor (v1)\nRe-apply their manifests to move them to version 2.",
    );
    expect(stderr()).not.toContain("fresh");
    expect(process.exitCode).toBe(0);
  });

  it("push -o json prints the record and 'unchanged' when the hash matches", async () => {
    requestFn.mockResolvedValue({ ...RECORD, version: 2, action: "unchanged" });
    await run("skills", "push", skillFolder(), "-o", "json");
    const out = JSON.parse(stdout());
    expect(out.action).toBe("unchanged");
    expect(out.version).toBe(2);
  });

  it("push surfaces a server validation list and a reserved name as user errors", async () => {
    requestFn.mockRejectedValueOnce(new APIError(400, "SKILL.md frontmatter missing name"));
    await run("skills", "push", skillFolder());
    expect(stderr()).toContain("rejected: SKILL.md frontmatter missing name");
    expect(process.exitCode).toBe(1);

    process.exitCode = 0;
    requestFn.mockRejectedValueOnce(new APIError(409, "Skill name 'ibmi' is reserved for a builtin skill."));
    await run("skills", "push", skillFolder());
    expect(stderr()).toContain("reserved for a builtin skill");
    expect(process.exitCode).toBe(1);
  });

  it("push rejects a folder without SKILL.md before any request", async () => {
    mkdirSync(join(tmpDir, "empty"));
    await run("skills", "push", join(tmpDir, "empty"));
    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr()).toContain("has no SKILL.md");
    expect(process.exitCode).toBe(1);
  });

  it("push --dry-run lists the files it would send without a request", async () => {
    await run("skills", "push", skillFolder(), "--dry-run");
    expect(requestFn).not.toHaveBeenCalled();
    const out = JSON.parse(stdout());
    expect(out.action).toBe("agents.skills.push");
    expect(out.payload.files).toEqual(["SKILL.md", "references/jobs.md"]);
  });

  it("list prints one row per skill with the owner tier", async () => {
    requestFn.mockResolvedValue([
      RECORD,
      { ...RECORD, id: "b1", name: "ibmi", builtin: true },
      { ...RECORD, id: "a1", name: "mine", user_id: "alice" },
    ]);
    await run("skills", "list", "-o", "json");
    expect(requestFn.mock.calls[0]?.slice(0, 2)).toEqual(["GET", "/skills"]);
    const out = JSON.parse(stdout());
    expect(out.data.map((r: { name: string; owner: string }) => [r.name, r.owner])).toEqual([
      ["ops-runbook", "shared"],
      ["ibmi", "builtin"],
      ["mine", "alice"],
    ]);
  });

  it("get passes version/files through the query string", async () => {
    requestFn.mockResolvedValue({ ...RECORD, versions: [1, 2], files: { "SKILL.md": SKILL_MD } });
    await run("skills", "get", "ops-runbook", "--version", "2", "--files");
    expect(requestFn.mock.calls[0]?.[1]).toBe("/skills/ops-runbook?version=2&files=true");
    expect(JSON.parse(stdout()).files["SKILL.md"]).toBe(SKILL_MD);
  });

  it("get on a missing skill errors with the list hint", async () => {
    const { NotFoundError } = await import("@worksofadam/agentos-sdk");
    requestFn.mockRejectedValue(new NotFoundError("Skill 'nope' not found"));
    // The shared handler exits the process on a not-found; the test harness
    // turns process.exit into a thrown "__exit__".
    await expect(run("skills", "get", "nope")).rejects.toThrow("__exit__");
    expect(stderr()).toMatch(/nope/);
    expect(stderr()).toContain("ixora agents skills list");
  });

  it("delete issues DELETE and surfaces the referenced-by 409 verbatim", async () => {
    requestFn.mockResolvedValue(undefined);
    await run("skills", "delete", "ops-runbook");
    expect(requestFn.mock.calls[0]?.slice(0, 2)).toEqual(["DELETE", "/skills/ops-runbook"]);
    expect(stderr()).toContain("Skill 'ops-runbook' deleted.");

    requestFn.mockRejectedValue(
      new APIError(409, "Skill 'ops-runbook' is referenced by the current config of: jobs-agent."),
    );
    await run("skills", "delete", "ops-runbook");
    expect(stderr()).toContain("referenced by the current config of: jobs-agent");
    expect(process.exitCode).toBe(1);
  });

  it("create with skills: [{path}] pushes the folder first and compiles with {name, version}", async () => {
    const folder = skillFolder();
    const calls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
    requestFn.mockImplementation(async (method: string, path: string, options?: { body?: unknown }) => {
      const body = options?.body as Record<string, unknown> | undefined;
      calls.push({ method, path, body });
      if (path === "/skills") {
        return {
          ...RECORD,
          version: 4,
          action: "created",
          referenced_by: [
            { component_id: "a", name: "A", version: 3 },
            { component_id: "other-agent", name: "Other", version: 3 },
          ],
        };
      }
      if (path === "/components:compile") {
        return {
          component: {
            component_id: null,
            component_type: "agent",
            name: "A",
            description: "",
            metadata: {},
            config: {},
            stage: "published",
          },
          warnings: [],
          resolved: {
            model: "m",
            toolsets: [],
            ibmi_tools: 0,
            skills: [{ id: "r4", name: "ops-runbook", version: 4 }],
          },
        };
      }
      if (path === "/components") return { component_id: "a", current_version: 1 };
      throw new Error(`unexpected ${method} ${path}`);
    });
    const manifest = join(tmpDir, "a.agent.yaml");
    writeFileSync(manifest, `name: A\nskills: [ibmi, {path: ./${"ops-runbook"}}]\n`);
    await run("create", "-f", manifest);

    expect(calls.map((c) => c.path)).toEqual(["/skills", "/components:compile", "/components"]);
    expect((calls[0]?.body as { name: string }).name).toBe("ops-runbook");
    expect((calls[1]?.body?.manifest as { skills: unknown }).skills).toEqual([
      "ibmi",
      { name: "ops-runbook", version: 4 },
    ]);
    expect(stderr()).toContain("Pushed skill 'ops-runbook' version 4");
    expect(stderr()).toContain("still pin an older version of 'ops-runbook':\n- other-agent (v3)");
    expect(stderr()).not.toContain("- a (v3)");
    expect(stderr()).toContain("skills: ops-runbook@4");
    void folder;
  });
});
