import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `ixora agents skills push|list|get|delete` with their scope flags, and the
// manifest `skills: [{path}]` auto-push (to the applier's personal scope) that
// runs before `agents apply` sends the bundle.

const requestFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    agents = { get: vi.fn() };
  }
  class StubError extends Error {}
  class APIError extends Error {
    status: number;
    errorId?: string;
    constructor(status: number, message = "", errorId?: string) {
      super(message);
      this.status = status;
      this.errorId = errorId;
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
  scope: "personal",
  owner: "alice",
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

  it("push uploads the folder contents to the default (personal) scope and reports the version and scope", async () => {
    requestFn.mockResolvedValue({ ...RECORD, action: "created" });
    await run("skills", "push", skillFolder());
    const [method, path, options] = requestFn.mock.calls[0] ?? [];
    expect([method, path]).toEqual(["POST", "/skills"]);
    const body = (options as { body: { name: string; files: Record<string, string> } }).body;
    expect(body.name).toBe("ops-runbook");
    expect(body).not.toHaveProperty("scope");
    expect(Object.keys(body.files).sort()).toEqual(["SKILL.md", "references/jobs.md"]);
    expect(stderr()).toContain("Pushed skill 'ops-runbook' version 1 (personal)");
    expect(process.exitCode).toBe(0);
  });

  it("push --scope instance sends the scope in the body", async () => {
    requestFn.mockResolvedValue({ ...RECORD, scope: "instance", owner: null, action: "created" });
    await run("skills", "push", skillFolder(), "--scope", "instance");
    const body = (requestFn.mock.calls[0]?.[2] as { body: { scope?: string } }).body;
    expect(body.scope).toBe("instance");
    expect(stderr()).toContain("Pushed skill 'ops-runbook' version 1 (instance)");
  });

  it("push --scope refuses builtin before any request, and relays admin_required bare", async () => {
    const program = createProgram();
    program.exitOverride();
    program.commands.forEach((c) => c.exitOverride());
    await expect(
      program.parseAsync(["node", "ixora", "agents", "skills", "push", skillFolder(), "--scope", "builtin", ...BASE]),
    ).rejects.toThrow();
    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr()).toContain("Allowed choices are personal, instance.");

    stderrSpy.mockClear();
    requestFn.mockRejectedValueOnce(
      new APIError(403, "Only an admin may push an instance skill.", "admin_required"),
    );
    await expect(run("skills", "push", skillFolder(), "--scope", "instance")).rejects.toThrow("__exit__");
    expect(stderr()).toBe("Error: Only an admin may push an instance skill.\n");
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

  it("push surfaces a server validation list as a user error", async () => {
    requestFn.mockRejectedValueOnce(new APIError(400, "SKILL.md frontmatter missing name"));
    await run("skills", "push", skillFolder());
    expect(stderr()).toContain("rejected: SKILL.md frontmatter missing name");
    expect(process.exitCode).toBe(1);
  });

  it("push relays a secret refusal with each file and line", async () => {
    requestFn.mockRejectedValueOnce(
      new APIError(
        400,
        "references/jobs.md:12 (GitHub token); SKILL.md:3 (AWS access key)",
        "skill_secret_detected",
      ),
    );
    const folder = skillFolder();
    await run("skills", "push", folder);
    expect(stderr()).toContain(
      `Skill ${folder} rejected: references/jobs.md:12 (GitHub token); SKILL.md:3 (AWS access key)`,
    );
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
    expect(out.payload).not.toHaveProperty("scope");

    stdoutSpy.mockClear();
    await run("skills", "push", skillFolder(), "--dry-run", "--scope", "instance");
    expect(JSON.parse(stdout()).payload.scope).toBe("instance");
  });

  const LISTED = [
    RECORD,
    { ...RECORD, id: "b1", name: "ibmi", scope: "builtin", owner: null },
    { ...RECORD, id: "i1", name: "shop-rules", scope: "instance", owner: null },
  ];

  it("list -o json passes the served records through", async () => {
    requestFn.mockResolvedValue(LISTED);
    await run("skills", "list", "-o", "json");
    expect(requestFn.mock.calls[0]?.slice(0, 2)).toEqual(["GET", "/skills"]);
    expect(JSON.parse(stdout())).toEqual({ data: LISTED });
  });

  it("list table has SCOPE and OWNER columns, OWNER blank outside personal", async () => {
    requestFn.mockResolvedValue(LISTED);
    await run("skills", "list");
    const lines = stdout().split("\n");
    expect(lines[0]).toMatch(/NAME\s+VERSION\s+SCOPE\s+OWNER\s+DESCRIPTION/);
    expect(lines.find((l) => l.includes("ops-runbook"))).toMatch(/ops-runbook\s+1\s+personal\s+alice\s+Ops/);
    expect(lines.find((l) => l.includes("ibmi"))).toMatch(/ibmi\s+1\s+builtin\s+Ops/);
    expect(lines.find((l) => l.includes("shop-rules"))).toMatch(/shop-rules\s+1\s+instance\s+Ops/);
  });

  it("list passes --scope and --owner as query parameters", async () => {
    requestFn.mockResolvedValue([]);
    await run("skills", "list", "--scope", "instance");
    expect(requestFn.mock.calls[0]?.[1]).toBe("/skills?scope=instance");

    await run("skills", "list", "--owner", "bob");
    expect(requestFn.mock.calls[1]?.[1]).toBe("/skills?scope=personal&owner=bob");
  });

  it("list has no --all: every member already sees every skill", async () => {
    await expect(run("skills", "list", "--all")).rejects.toThrow();
    expect(requestFn).not.toHaveBeenCalled();
  });

  it("get shows the scope, the owner only for a personal skill, and the served record in JSON", async () => {
    requestFn.mockResolvedValue({ ...RECORD, versions: [1] });
    await run("skills", "get", "ops-runbook");
    expect(stdout()).toMatch(/Scope:\s+personal\n/);
    expect(stdout()).toMatch(/Owner:\s+alice\n/);

    stdoutSpy.mockClear();
    requestFn.mockResolvedValue({ ...RECORD, scope: "builtin", owner: null, versions: [1] });
    await run("skills", "get", "ibmi");
    expect(stdout()).toMatch(/Scope:\s+builtin\n/);
    expect(stdout()).not.toContain("Owner");

    stdoutSpy.mockClear();
    requestFn.mockResolvedValue({ ...RECORD, versions: [1] });
    await run("skills", "get", "ops-runbook", "-o", "json");
    expect(JSON.parse(stdout())).toMatchObject({ scope: "personal", owner: "alice" });
  });

  it("get passes --scope, and --owner as scope=personal&owner", async () => {
    requestFn.mockResolvedValue({ ...RECORD, versions: [1] });
    await run("skills", "get", "ibmi", "--scope", "builtin");
    expect(requestFn.mock.calls[0]?.[1]).toBe("/skills/ibmi?scope=builtin");

    await run("skills", "get", "ops-runbook", "--owner", "bob", "--version", "1");
    expect(requestFn.mock.calls[1]?.[1]).toBe("/skills/ops-runbook?scope=personal&owner=bob&version=1");
  });

  it("get refuses --owner with a scope other than personal, before any request", async () => {
    await expect(run("skills", "get", "ibmi", "--owner", "bob", "--scope", "instance")).rejects.toThrow(
      "__exit__",
    );
    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr()).toContain("Error: --owner names a personal item; drop --scope instance.");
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

  it("delete passes --scope and --owner, and --dry-run names the skill it resolves", async () => {
    requestFn.mockResolvedValue(undefined);
    await run("skills", "delete", "shop-rules", "--scope", "instance");
    expect(requestFn.mock.calls[0]?.slice(0, 2)).toEqual(["DELETE", "/skills/shop-rules?scope=instance"]);

    await run("skills", "delete", "ops-runbook", "--owner", "bob");
    expect(requestFn.mock.calls[1]?.slice(0, 2)).toEqual([
      "DELETE",
      "/skills/ops-runbook?scope=personal&owner=bob",
    ]);

    requestFn.mockReset();
    stdoutSpy.mockClear();
    requestFn.mockResolvedValue({ ...RECORD, versions: [1] });
    await run("skills", "delete", "ops-runbook", "--dry-run");
    expect(requestFn.mock.calls.map((c) => c.slice(0, 2))).toEqual([["GET", "/skills/ops-runbook"]]);
    expect(JSON.parse(stdout())).toEqual({
      dry_run: true,
      action: "agents.skills.delete",
      target: "ops-runbook",
      payload: { scope: "personal", owner: "alice" },
    });
  });

  it("delete relays the builtin 409 and the admin_required 403 bare", async () => {
    requestFn.mockRejectedValueOnce(
      new APIError(409, "Skill 'ibmi' is builtin and cannot be deleted.", "skill_builtin"),
    );
    await run("skills", "delete", "ibmi");
    expect(stderr()).toBe("Error: Skill 'ibmi' is builtin and cannot be deleted.\n");
    expect(process.exitCode).toBe(1);

    stderrSpy.mockClear();
    requestFn.mockRejectedValueOnce(
      new APIError(
        403,
        "Skill 'shop-rules' (instance) — only an admin can delete it.",
        "admin_required",
      ),
    );
    await expect(run("skills", "delete", "shop-rules")).rejects.toThrow("__exit__");
    expect(stderr()).toBe("Error: Skill 'shop-rules' (instance) — only an admin can delete it.\n");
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

  it("apply with skills: [{path}] pushes the folder to personal scope first and applies {name, scope, version}", async () => {
    skillFolder();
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
      if (path === "/manifests:apply") {
        return {
          agent_id: "a",
          action: "updated",
          version: 2,
          previous_version: 1,
          label: null,
          changes: [{ class: "content", summary: "skills ops-runbook 3 → 4" }],
          warnings: [],
          unbound: [],
          bind_command: null,
          default_connection: null,
          defaulted: [],
          findings: [],
          checks: [],
          skills: [{ name: "ops-runbook", version: 4, scope: "personal", owner: "alice" }],
          toolkits: [],
        };
      }
      throw new Error(`unexpected ${method} ${path}`);
    });
    const manifest = join(tmpDir, "agent.yaml");
    writeFileSync(manifest, "kind: Agent\nid: a\nname: A\nskills: [ibmi, {path: ./ops-runbook}]\n");
    await run("apply", manifest);

    expect(calls.map((c) => c.path)).toEqual(["/skills", "/manifests:apply"]);
    expect((calls[0]?.body as { name: string }).name).toBe("ops-runbook");
    expect(calls[0]?.body).not.toHaveProperty("scope");
    expect((calls[1]?.body?.manifest as { skills: unknown }).skills).toEqual([
      "ibmi",
      { name: "ops-runbook", scope: "personal", version: 4 },
    ]);
    expect(stderr()).toContain("Pushed skill 'ops-runbook' version 4 (personal)");
    expect(stderr()).toContain("still pin an older version of 'ops-runbook':\n- other-agent (v3)");
    expect(stderr()).not.toContain("- a (v3)");
    expect(stdout()).toContain("content    skills ops-runbook 3 → 4");
    expect(stdout()).toContain("  skill      ops-runbook (personal: alice) v4");
  });
});
