import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `agents init/apply/diff/delete` on manifest v2:
//   * apply <dir|file> sends one bundle — the manifest (references normalized),
//     the files it references, the git source — to POST /manifests:apply
//   * --dry-run and `diff` send the same bundle to POST /manifests:diff
//   * skills {path} are pushed before apply, never by diff
//   * the J1/J4 report on stdout, naming the instance (host:port of --url);
//     warnings on stderr; -o json prints the response
//   * client-side errors before any request; a 409 (expected version) is a user error
//   * init <dir> writes a starter folder named after the agent id, never over a file

const requestFn = vi.fn();
const agentsGetFn = vi.fn();

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    agents = { get: agentsGetFn };
  }
  class StubError extends Error {}
  // The real SDK's signature: (status, message, requestId, headers, {errorId}).
  class APIError extends Error {
    status: number;
    errorId?: string;
    constructor(
      status: number,
      message = "",
      _requestId?: string,
      _headers?: Record<string, string>,
      options?: { errorId?: string },
    ) {
      super(message);
      this.status = status;
      this.errorId = options?.errorId;
    }
  }
  return {
    AgentOSClient,
    APIError,
    AuthenticationError: StubError,
    BadRequestError: StubError,
    InternalServerError: StubError,
    NotFoundError: StubError,
    RateLimitError: StubError,
    RemoteServerUnavailableError: StubError,
    UnprocessableEntityError: StubError,
  };
});

const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");
const { APIError } = await import("@ibm/agentos-sdk");

const BASE = ["--url", "http://test:28000"];
const MANIFEST = "kind: Agent\nid: order-holds\nname: Order Holds\n";

type Call = { method: string; path: string; body?: Record<string, unknown> };

function applied(patch: Record<string, unknown> = {}) {
  return {
    agent_id: "order-holds",
    action: "created",
    version: 1,
    previous_version: null,
    source: { ref: null, commit: null, dirty: false },
    previous_source: null,
    changes: [],
    warnings: [],
    unbound: ["inspect", "release"],
    bind_command: "ixora agents bind order-holds inspect=<connection> release=<connection>",
    default_connection: null,
    defaulted: [],
    findings: [],
    checks: [],
    suggested_requires: {},
    references: [],
    skills: [],
    toolkits: [],
    ...patch,
  };
}

/** Route the mocked SDK request() by method + path. */
function routeRequests(opts: {
  response?: Record<string, unknown>;
  error?: Error;
  bindings?: unknown[];
} = {}) {
  const calls: Call[] = [];
  requestFn.mockImplementation(async (method: string, path: string, options?: { body?: unknown }) => {
    const body = options?.body as Record<string, unknown> | undefined;
    calls.push({ method, path, body });
    if (path === "/manifests:apply" || path === "/manifests:diff") {
      if (opts.error) throw opts.error;
      return opts.response ?? applied();
    }
    if (path === "/skills") {
      return { name: "ops-runbook", version: 4, scope: "personal", owner: "alice", action: "created", referenced_by: [] };
    }
    if (method === "GET" && path.endsWith("/bindings")) return opts.bindings ?? [];
    if (method === "DELETE") return undefined;
    throw new Error(`unexpected request ${method} ${path}`);
  });
  return calls;
}

let tmpDir: string;

function write(rel: string, contents: string): string {
  const p = join(tmpDir, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, contents);
  return p;
}

/** Drive `ixora agents …` with `-o table` (tests run without a TTY) unless the test passes `-o`. */
async function run(...args: string[]): Promise<void> {
  const program = createProgram();
  const fmt = args.includes("-o") ? [] : ["-o", "table"];
  await program.parseAsync(["node", "ixora", "agents", ...args, ...fmt, ...BASE]);
}

describe("agents apply/diff (manifest v2)", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    requestFn.mockReset();
    agentsGetFn.mockReset();
    tmpDir = mkdtempSync(join(tmpdir(), "ixora-apply-"));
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

  it("apply <dir> sends agent.yaml, the files it references, and the source", async () => {
    const calls = routeRequests();
    write("instructions.md", "Report holds.\n");
    write("tools/holds.yaml", "tools:\n  list_holds:\n    profile: inspect\n    statement: SELECT 1\n");
    write("README.md", "not part of the bundle\n");
    write(
      "agent.yaml",
      `${MANIFEST}instructions: { file: ./instructions.md }\ntools:\n  ibmi_files: [./tools/holds.yaml]\n`,
    );
    await run("apply", tmpDir);

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /manifests:apply"]);
    expect(calls[0]?.body).toEqual({
      manifest: {
        kind: "Agent",
        id: "order-holds",
        name: "Order Holds",
        instructions: { file: "instructions.md" },
        tools: { ibmi_files: ["tools/holds.yaml"] },
      },
      files: {
        "instructions.md": "Report holds.\n",
        "tools/holds.yaml": "tools:\n  list_holds:\n    profile: inspect\n    statement: SELECT 1\n",
      },
      source: { ref: null, commit: null, dirty: false },
    });
    expect(stdout()).toBe(
      [
        "Applied order-holds version 1 on test:28000",
        "Not runnable: 2 profiles unbound",
        "  ixora agents bind order-holds inspect=<connection> release=<connection>",
        "  or set your default: ixora connections default <name>",
        "",
      ].join("\n"),
    );
    expect(process.exitCode).toBe(0);
  });

  it("apply with a default connection: unbound slots run as the applier, findings name the default", async () => {
    const calls = routeRequests({
      response: applied({
        default_connection: "devuser@acmedev",
        defaulted: ["inspect", "release"],
        findings: [
          {
            slot: "release",
            kind: "special",
            target: "*JOBCTL",
            required: "",
            status: "missing",
            fix: null,
          },
        ],
      }),
      bindings: [
        { slot: "inspect", description: null, requires: {}, connection: null, effective: null },
        { slot: "release", description: null, requires: {}, connection: null, effective: null },
      ],
    });
    await run("apply", write("order-holds.yaml", MANIFEST));

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /manifests:apply",
      "GET /agents/order-holds/bindings",
    ]);
    expect(stdout()).toBe(
      [
        "Applied order-holds version 1 on test:28000",
        "  devuser@acmedev lacks *JOBCTL.",
        "  runs as you  inspect, release → your default devuser@acmedev",
        "  for other users and schedules: ixora agents bind order-holds inspect=<connection> release=<connection>",
        "",
      ].join("\n"),
    );
  });

  it("apply --expect-version sends the version it expects to replace", async () => {
    const calls = routeRequests();
    await run("apply", write("order-holds.yaml", MANIFEST), "--expect-version", "3");
    expect(calls[0]?.body?.expected_version).toBe(3);
  });

  it("a 409 from the server (another apply landed first) is a user error", async () => {
    routeRequests({
      error: new APIError(
        409,
        "order-holds is at version 4, not 3. Run `ixora agents diff` and apply again.",
        undefined,
        undefined,
        { errorId: "version_conflict" },
      ),
    });
    await run("apply", write("order-holds.yaml", MANIFEST), "--expect-version", "3");
    expect(stderr()).toContain("Error: order-holds is at version 4, not 3.");
    expect(stdout()).toBe("");
    expect(process.exitCode).toBe(1);
  });

  it("a manifest the server refuses prints its reason as is", async () => {
    routeRequests({
      error: new APIError(
        400,
        "tools/holds.yaml: tool list_holds names profile 'inspct', which the manifest does not declare",
        undefined,
        undefined,
        { errorId: "manifest_invalid" },
      ),
    });
    await run("apply", write("order-holds.yaml", MANIFEST));
    expect(stderr()).toBe(
      "Error: tools/holds.yaml: tool list_holds names profile 'inspct', which the manifest does not declare\n",
    );
    expect(process.exitCode).toBe(1);
  });

  it("names the connection that lacks an authority, prints the fix, and surfaces warnings", async () => {
    const calls = routeRequests({
      response: applied({
        action: "updated",
        version: 4,
        previous_version: 3,
        changes: [{ class: "authority", summary: "+ ORDLIB/ORDDTL *USE for inspect" }],
        warnings: ["model hint 'x:y' is not in this instance's catalog; using the instance default"],
        unbound: [],
        bind_command: null,
        findings: [
          {
            slot: "inspect",
            kind: "object",
            target: "ORDLIB/ORDDTL",
            required: "*USE",
            status: "missing",
            fix: "GRTOBJAUT OBJ(ORDLIB/ORDDTL) OBJTYPE(*FILE) USER(OHINSPECT) AUT(*USE)",
          },
        ],
      }),
      bindings: [
        {
          slot: "inspect",
          description: null,
          requires: {},
          connection: {
            name: "ohinspect@acmeprod",
            host: "h",
            user: "OHINSPECT",
            system_name: "ACMEPROD",
            special_authorities: [],
          },
        },
      ],
    });
    await run("apply", write("order-holds.yaml", MANIFEST));

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /manifests:apply",
      "GET /agents/order-holds/bindings",
    ]);
    expect(stdout()).toContain(
      [
        "Applied order-holds version 4 on test:28000",
        "  authority  + ORDLIB/ORDDTL *USE for inspect",
        "  ohinspect@acmeprod lacks ORDLIB/ORDDTL *USE. Run:",
        "    GRTOBJAUT OBJ(ORDLIB/ORDDTL) OBJTYPE(*FILE) USER(OHINSPECT) AUT(*USE)",
      ].join("\n"),
    );
    expect(stderr()).toContain("Warning: model hint 'x:y' is not in this instance's catalog");
  });

  it("diff names each skill's and toolkit's resolved scope, and where the toolkits send data", async () => {
    routeRequests({
      response: applied({
        unbound: [],
        bind_command: null,
        skills: [{ name: "ibmi", version: 1, scope: "builtin", owner: null }],
        toolkits: [{ name: "github", scope: "personal", owner: "alice", host: "api.githubcopilot.com" }],
      }),
    });
    write("agent.yaml", MANIFEST);
    await run("diff", tmpDir);
    expect(stderr()).toBe("");

    expect(stdout()).toBe(
      [
        "order-holds on test:28000: new agent → files outside git",
        "  skill      ibmi (builtin) v1",
        "  toolkit    github (personal: alice) sends data to api.githubcopilot.com, outside this instance",
        "",
      ].join("\n"),
    );
  });

  it("-o json prints the server's response verbatim", async () => {
    routeRequests();
    await run("apply", write("order-holds.yaml", MANIFEST), "-o", "json");
    expect(JSON.parse(stdout())).toEqual(applied());
  });

  it.each([
    ["apply", "--dry-run"],
    ["diff"],
  ])("%s %s posts the same bundle to /manifests:diff and heads the report with the target", async (verb, flag) => {
    const calls = routeRequests({
      response: applied({
        action: "updated",
        version: null,
        previous_version: 3,
        source: { ref: "main", commit: "3f9c2e1", dirty: true },
        previous_source: { ref: "main", commit: "9a1b2c3", dirty: false },
        changes: [{ class: "content", summary: "instructions ~2 lines" }],
        unbound: [],
        bind_command: null,
      }),
    });
    const file = write("order-holds.yaml", MANIFEST);
    await run(...[verb, file, flag].filter((a): a is string => a !== undefined));

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /manifests:diff"]);
    expect(stdout()).toBe(
      [
        "order-holds on test:28000: version 3 (main@9a1b2c3) → main@3f9c2e1, dirty",
        "  content    instructions ~2 lines",
        "",
      ].join("\n"),
    );
  });

  it("apply pushes skills {path} to personal scope first and sends {name, scope, version}; diff only names them", async () => {
    write("skills/ops/SKILL.md", "---\nname: ops-runbook\ndescription: d\n---\n# Ops\n");
    const file = write("agent.yaml", `${MANIFEST}skills: [ibmi, { path: ./skills/ops }]\n`);

    let calls = routeRequests();
    await run("apply", file);
    expect(calls.map((c) => c.path)).toEqual(["/skills", "/manifests:apply"]);
    // No scope in the push body: the server's default, the applier's personal scope.
    expect(calls[0]?.body).not.toHaveProperty("scope");
    expect((calls[1]?.body?.manifest as { skills: unknown }).skills).toEqual([
      "ibmi",
      { name: "ops-runbook", scope: "personal", version: 4 },
    ]);
    expect(stderr()).toContain("Pushed skill 'ops-runbook' version 4 (personal)");

    calls = routeRequests();
    await run("diff", file);
    expect(calls.map((c) => c.path)).toEqual(["/manifests:diff"]);
    expect((calls[0]?.body?.manifest as { skills: unknown }).skills).toEqual([
      "ibmi",
      { name: "ops-runbook", scope: "personal" },
    ]);
    expect(stderr()).toContain("diff does not push local skills; it compares 'ops-runbook' as last pushed.");
  });

  it.each([
    ["an unknown key", `${MANIFEST}stage: published\n`, "Unknown field(s) in manifest: stage"],
    ["a missing id", "kind: Agent\nname: A\n", "Missing required field(s) in manifest: id"],
    ["an escaping reference", `${MANIFEST}instructions: { file: ../x.md }\n`, "must be a relative path inside the manifest's folder"],
    ["a missing tool file", `${MANIFEST}tools: { ibmi_files: [tools/none.yaml] }\n`, "tools.ibmi_files not found"],
    ["a skill folder without SKILL.md", `${MANIFEST}skills: [{ path: skills/none }]\n`, "SKILL.md of skills path skills/none not found"],
  ])("rejects %s before any request", async (_what, manifest, fragment) => {
    const calls = routeRequests();
    await run("apply", write("agent.yaml", manifest));
    expect(calls).toHaveLength(0);
    expect(stderr()).toContain(fragment);
    expect(process.exitCode).toBe(1);
  });

  it("errors on a folder without agent.yaml", async () => {
    const calls = routeRequests();
    await run("apply", tmpDir);
    expect(calls).toHaveLength(0);
    expect(stderr()).toContain("No agent.yaml in");
    expect(process.exitCode).toBe(1);
  });

  it("init <dir> writes a starter folder whose id is the folder name, without a request", async () => {
    const dir = join(tmpDir, "agents", "jobs-monitor");
    await run("init", dir);
    expect(readFileSync(join(dir, "agent.yaml"), "utf8")).toContain("id: jobs-monitor\nname: Jobs Monitor\n");
    expect(existsSync(join(dir, "instructions.md"))).toBe(true);
    expect(existsSync(join(dir, "tools", "system.yaml"))).toBe(true);
    expect(stdout()).toBe(
      [
        `Created ${dir}/agent.yaml, ${dir}/instructions.md, ${dir}/tools/system.yaml`,
        `Next: ixora explore -c <conn> tool system_status ${dir}`,
        "",
      ].join("\n"),
    );
    expect(requestFn).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });

  it("init --name sets the display name; -o json names the files", async () => {
    const dir = join(tmpDir, "holds");
    await run("init", dir, "--name", "Order Holds", "-o", "json");
    expect(readFileSync(join(dir, "agent.yaml"), "utf8")).toContain("id: holds\nname: Order Holds\n");
    expect(JSON.parse(stdout())).toEqual({
      agent_id: "holds",
      files: [join(dir, "agent.yaml"), join(dir, "instructions.md"), join(dir, "tools", "system.yaml")],
    });
  });

  it("init refuses a folder name that is not an agent id", async () => {
    const dir = join(tmpDir, "Order_Holds");
    await run("init", dir);
    expect(stderr()).toContain("Folder name 'Order_Holds' is not an agent id; use 'order-holds'");
    expect(existsSync(dir)).toBe(false);
    expect(process.exitCode).toBe(1);
  });

  it("init reports a folder it cannot create as a user error", async () => {
    write("taken", "a file, not a folder\n");
    await run("init", join(tmpDir, "taken", "order-holds"));
    expect(stderr()).toContain(`Error: Could not create ${join(tmpDir, "taken", "order-holds")}:`);
    expect(process.exitCode).toBe(1);
  });

  it("init stops at an existing file before writing anything", async () => {
    const dir = join(tmpDir, "order-holds");
    write("order-holds/tools/system.yaml", "tools: {}\n");
    await run("init", dir);
    expect(stderr()).toContain(`${join(dir, "tools", "system.yaml")} already exists; nothing was written.`);
    expect(existsSync(join(dir, "agent.yaml"))).toBe(false);
    expect(existsSync(join(dir, "instructions.md"))).toBe(false);
    expect(readFileSync(join(dir, "tools", "system.yaml"), "utf8")).toBe("tools: {}\n");
    expect(process.exitCode).toBe(1);
  });

  it("delete skips DELETE when agents.get reports NotFound", async () => {
    agentsGetFn.mockRejectedValue(new APIError(404, "not found"));
    await run("delete", "ghost");
    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr()).toMatch(/ghost/);
    expect(process.exitCode).toBe(1);
  });

  it("delete of a team or workflow id points at components delete", async () => {
    agentsGetFn.mockRejectedValue(new APIError(404, "Agent not found"));
    await run("delete", "ops-team");
    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr()).toContain("`agents delete` archives agents only");
    expect(stderr()).toContain("ixora components delete ops-team");
    expect(process.exitCode).toBe(1);
  });

  it("delete maps the route's own 404 (agent_not_found) the same way", async () => {
    agentsGetFn.mockResolvedValue({ id: "ops-team" });
    requestFn.mockRejectedValue(
      new APIError(404, "Agent ops-team not found", undefined, undefined, { errorId: "agent_not_found" }),
    );
    await run("delete", "ops-team");
    expect(stderr()).toContain("ixora components delete ops-team");
    expect(process.exitCode).toBe(1);
  });

  it("delete issues DELETE /agents/{id} when the agent exists", async () => {
    agentsGetFn.mockResolvedValue({ id: "order-holds" });
    routeRequests();
    await run("delete", "order-holds");
    const deletes = requestFn.mock.calls.filter(([method]) => method === "DELETE");
    expect(deletes.map(([, path]) => path)).toEqual(["/agents/order-holds"]);
    expect(stdout() + stderr()).not.toContain("sources");
    expect(process.exitCode).toBe(0);
  });

  it("delete of an ixora/v3 agent says a restore needs an apply with the secrets", async () => {
    agentsGetFn.mockResolvedValue({ id: "sales" });
    requestFn.mockImplementation(async (method: string, path: string) =>
      method === "GET" && path === "/agents/sales/sources" ? [{ name: "shop" }] : undefined,
    );
    await run("delete", "sales");
    expect(stdout() + stderr()).toContain("its sources, secrets and managed connections removed");
    expect(stdout() + stderr()).toContain("ixora agents apply <dir>");
    expect(process.exitCode).toBe(0);
  });
});
