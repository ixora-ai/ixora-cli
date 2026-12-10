import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ixora/v3 through the commands, against mocked server answers (ixora
// PLAN.md section 4):
//   * apply resolves each ${NAME} and sends `secrets`; it settles IBM i pins
//     (`pins`) before any skill push; diff sends neither and probes nothing
//   * no secret value ever reaches stdout or stderr
//   * sources / sources check / call / prebuilt / get with sources
//   * the new error ids print bare with a hint, with their exit codes

const requestFn = vi.fn();
const agentsGetFn = vi.fn();

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    agents = { get: agentsGetFn };
  }
  class StubError extends Error {}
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
const { describeError } = await import("../../src/lib/agentos-errors.js");
const { APIError } = await import("@ibm/agentos-sdk");

const BASE = ["--url", "http://test:28000"];
const SECRET = "s3cr3t-value-9";
const FP = "ab".repeat(32);

const PG_MANIFEST = `apiVersion: ixora/v3
kind: Agent
id: sales
name: Sales
sources:
  shop:
    type: postgres
    host: pg
    port: 5432
    database: shop
    user: ro
    password: \${SHOP_PASSWORD}
tools:
  top:
    type: postgres-sql
    source: shop
    description: Top.
    statement: SELECT 1
prebuilt: [shop]
`;

const IBMI_MANIFEST = `apiVersion: ixora/v3
kind: Agent
id: sales
name: Sales
sources:
  prod:
    type: ibmi
    host: ibmi.example.com
    user: SVC
    password: \${PROD_PASSWORD}
`;

type Call = { method: string; path: string; body?: Record<string, unknown> };

function applied(patch: Record<string, unknown> = {}) {
  return {
    agent_id: "sales",
    action: "created",
    version: 1,
    previous_version: null,
    source: { ref: null, commit: null, dirty: false },
    previous_source: null,
    changes: [],
    warnings: [],
    unbound: [],
    bind_command: null,
    default_connection: null,
    defaulted: [],
    findings: [],
    checks: [],
    suggested_requires: {},
    references: [],
    skills: [],
    toolkits: [],
    sources: [{ name: "shop", type: "postgres", engine: "toolbox", status: "created", connection: null, tools: ["top", "execute_sql"] }],
    ...patch,
  };
}

function routeRequests(routes: Record<string, unknown | ((body?: Record<string, unknown>) => unknown)> = {}) {
  const calls: Call[] = [];
  requestFn.mockImplementation(async (method: string, path: string, options?: { body?: unknown }) => {
    const body = options?.body as Record<string, unknown> | undefined;
    calls.push({ method, path, body });
    const key = `${method} ${path}`;
    if (key in routes) {
      const answer = routes[key];
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? (answer as (b?: Record<string, unknown>) => unknown)(body) : answer;
    }
    if (path === "/manifests:apply" || path === "/manifests:diff") return applied();
    throw new Error(`unexpected request ${key}`);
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

async function run(...args: string[]): Promise<void> {
  const program = createProgram();
  const fmt = args.includes("-o") ? [] : ["-o", "table"];
  await program.parseAsync(["node", "ixora", "agents", ...args, ...fmt, ...BASE]);
}

describe("agents with ixora/v3 sources", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  const saved = { SHOP_PASSWORD: process.env.SHOP_PASSWORD, PROD_PASSWORD: process.env.PROD_PASSWORD };

  beforeEach(() => {
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    requestFn.mockReset();
    agentsGetFn.mockReset();
    delete process.env.SHOP_PASSWORD;
    delete process.env.PROD_PASSWORD;
    tmpDir = mkdtempSync(join(tmpdir(), "ixora-v3-"));
    // No terminal: nothing can prompt, so a missing value is an error.
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const stderr = () => stderrSpy.mock.calls.map((c) => String(c[0])).join("");
  const stdout = () => stdoutSpy.mock.calls.map((c) => String(c[0])).join("");

  it("apply sends each ${NAME} value from the environment and never prints it", async () => {
    process.env.SHOP_PASSWORD = SECRET;
    const calls = routeRequests();
    write("agent.yaml", PG_MANIFEST);
    await run("apply", tmpDir);

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /manifests:apply"]);
    expect(calls[0]?.body?.secrets).toEqual({ SHOP_PASSWORD: SECRET });
    expect(calls[0]?.body).not.toHaveProperty("pins");
    // The manifest goes as written: the reference, never the value.
    expect((calls[0]?.body?.manifest as Record<string, Record<string, Record<string, unknown>>>).sources?.shop?.password).toBe(
      "${SHOP_PASSWORD}",
    );
    expect(stdout()).toContain("  source     shop (postgres via Toolbox) created, 2 tools");
    expect(stdout() + stderr()).not.toContain(SECRET);
    expect(process.exitCode).toBe(0);
  });

  it("apply -o json also keeps the value out of the output", async () => {
    process.env.SHOP_PASSWORD = SECRET;
    routeRequests();
    write("agent.yaml", PG_MANIFEST);
    await run("apply", tmpDir, "-o", "json");
    expect(stdout()).toContain('"agent_id": "sales"');
    expect(stdout() + stderr()).not.toContain(SECRET);
  });

  it("apply without a value and without a terminal sends nothing and exits 1", async () => {
    const calls = routeRequests();
    write("skills/notes/SKILL.md", "---\nname: notes\n---\nNotes.\n");
    write("agent.yaml", `${PG_MANIFEST}skills: [{ path: skills/notes }]\n`);
    await run("apply", tmpDir);
    expect(calls).toEqual([]);
    expect(stderr()).toContain("Error: No value for this reference");
    expect(stderr()).toContain("SHOP_PASSWORD (source shop)");
    expect(process.exitCode).toBe(1);
  });

  it("diff accepts --yes and --trust, ignores them, and probes nothing", async () => {
    const calls = routeRequests();
    write("agent.yaml", IBMI_MANIFEST);
    await run("diff", tmpDir, "--yes", "--trust", `prod=sha256:${FP}`);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /manifests:diff"]);
    expect(calls[0]?.body).not.toHaveProperty("pins");
    expect(stderr()).toContain("--yes and --trust are ignored: diff and --dry-run check no certificate.");
    expect(process.exitCode).toBe(0);
  });

  it("a diff does not advise binding an ibmi source's slot", async () => {
    routeRequests({
      "POST /manifests:diff": applied({
        unbound: ["prod"],
        bind_command: "ixora agents bind sales prod=<connection>",
        sources: [{ name: "prod", type: "ibmi", engine: "ibmi", status: "created", connection: "sales.prod", tools: [] }],
      }),
    });
    write("agent.yaml", IBMI_MANIFEST);
    await run("diff", tmpDir);
    expect(stdout()).not.toContain("ixora agents bind");
    expect(stdout()).not.toContain("connections default");
  });

  it("diff and apply --dry-run send no secrets, need none, and probe nothing", async () => {
    const calls = routeRequests();
    write("agent.yaml", IBMI_MANIFEST);
    await run("diff", tmpDir);
    await run("apply", tmpDir, "--dry-run");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /manifests:diff", "POST /manifests:diff"]);
    for (const call of calls) {
      expect(call.body).not.toHaveProperty("secrets");
      expect(call.body).not.toHaveProperty("pins");
    }
    expect(process.exitCode).toBe(0);
  });

  it("apply of a new ibmi source probes the certificate and sends the pin it trusted with --trust", async () => {
    process.env.PROD_PASSWORD = SECRET;
    const calls = routeRequests({
      "POST /connections/probe": {
        fingerprint: `sha256:${FP}`,
        subject: "CN=ibmi",
        issuer: "CN=ibmi",
        not_after: "2099-01-01T00:00:00Z",
        self_signed: true,
      },
    });
    write("agent.yaml", IBMI_MANIFEST);
    await run("apply", tmpDir, "--trust", `prod=sha256:${FP}`);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /agents/sales/sources",
      "POST /connections/probe",
      "POST /manifests:apply",
    ]);
    expect(calls[1]?.body).toEqual({ host: "ibmi.example.com", port: 8076 });
    expect(calls[2]?.body?.pins).toEqual({ prod: `sha256:${FP}` });
    expect(calls[2]?.body?.secrets).toEqual({ PROD_PASSWORD: SECRET });
  });

  it("apply --trust on an unchanged ibmi source sends the pin without probing", async () => {
    process.env.PROD_PASSWORD = SECRET;
    const calls = routeRequests({
      "GET /agents/sales/sources": [
        {
          name: "prod",
          type: "ibmi",
          engine: "ibmi",
          connection: "sales.prod",
          config: { host: "ibmi.example.com", port: 8076 },
          endpoint: { host: "ibmi.example.com", port: 8076 },
        },
      ],
    });
    write("agent.yaml", IBMI_MANIFEST);
    await run("apply", tmpDir, "--trust", `prod=sha256:${FP}`);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /agents/sales/sources", "POST /manifests:apply"]);
    expect(calls[1]?.body?.pins).toEqual({ prod: `sha256:${FP}` });
    expect(stdout()).not.toContain("CN=ibmi");
  });

  it("apply skips the probe when the managed connection already points at the same host and port", async () => {
    process.env.PROD_PASSWORD = SECRET;
    const calls = routeRequests({
      "GET /agents/sales/sources": [
        {
          name: "prod",
          type: "ibmi",
          engine: "ibmi",
          connection: "sales.prod",
          config: { host: "ibmi.example.com", port: 8076 },
          endpoint: { host: "ibmi.example.com", port: 8076 },
        },
      ],
    });
    write("agent.yaml", IBMI_MANIFEST);
    await run("apply", tmpDir);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /agents/sales/sources", "POST /manifests:apply"]);
    expect(calls[1]?.body).not.toHaveProperty("pins");
  });

  it("the new error ids print bare with a hint", async () => {
    process.env.SHOP_PASSWORD = SECRET;
    routeRequests({
      "POST /manifests:apply": new APIError(400, "No value for SHOP_PASSWORD.", undefined, undefined, {
        errorId: "secret_missing",
      }),
    });
    write("agent.yaml", PG_MANIFEST);
    await run("apply", tmpDir);
    expect(stderr()).toContain("Error: No value for SHOP_PASSWORD.\n  Export each name");
    expect(stderr()).not.toContain("Invalid request");
    expect(process.exitCode).toBe(1);

    // Outside an agent command (a team run) the message names the agent, and
    // no hint with a placeholder is added.
    const unavailable = describeError(
      new APIError(502, "Toolbox for agent 'sales' did not start.", undefined, undefined, { errorId: "toolbox_unavailable" }),
      { resource: "Team", identifier: "t1" },
    );
    expect(unavailable).toEqual({ message: "Toolbox for agent 'sales' did not start.", exitCode: 2 });
    // With the agent known, the hint names it.
    expect(
      describeError(
        new APIError(502, "down", undefined, undefined, { errorId: "toolbox_unavailable" }),
        { resource: "Agent", identifier: "sales" },
      ).message,
    ).toBe("down\n  Check the agent's sources: ixora agents sources check sales");
    for (const errorId of ["secret_invalid", "source_host_refused", "sources_changed"]) {
      expect(describeError(new APIError(400, `refused: ${errorId}`, undefined, undefined, { errorId }))).toEqual({
        message: `refused: ${errorId}`,
        exitCode: 1,
      });
    }
    // The two that carry the fixed hint text of the contract (PLAN.md 7.4).
    expect(describeError(new APIError(403, "refused", undefined, undefined, { errorId: "sqlite_admin_only" }))).toEqual({
      message: "refused\n  Only an admin adds, explores or builds on a SQLite connection",
      exitCode: 1,
    });
    expect(describeError(new APIError(409, "refused", undefined, undefined, { errorId: "connection_managed" }))).toEqual({
      message:
        "refused\n  This connection belongs to an agent. Change it with ixora agents apply, or remove it with ixora agents delete",
      exitCode: 1,
    });
    expect(
      describeError(new APIError(422, "password authentication failed", undefined, undefined, { errorId: "toolbox_rejected" })),
    ).toEqual({ message: "password authentication failed", exitCode: 1 });
  });

  const SOURCES = [
    {
      name: "shop",
      type: "postgres",
      engine: "toolbox",
      connection: null,
      config: { host: "pg" },
      secrets: ["SHOP_PASSWORD"],
      state: "running",
      tools: [{ name: "top" }, { name: "execute_sql" }],
    },
    {
      name: "prod",
      type: "ibmi",
      engine: "ibmi",
      connection: "sales.prod",
      config: { host: "ibmi" },
      secrets: ["PROD_PASSWORD"],
      state: "bound",
      tools: [],
    },
  ];

  it("sources <agent> prints a table; sources check routes to the check and exits 1 on a failed source", async () => {
    const calls = routeRequests({
      "GET /agents/sales/sources": SOURCES,
      "POST /agents/sales/sources:check": [
        { ...SOURCES[0], ok: true, detail: null },
        { ...SOURCES[1], ok: false, detail: "Sign-on failed: password incorrect" },
      ],
    });
    await run("sources", "sales");
    expect(stdout()).toMatch(/SOURCE\s+TYPE\s+ENGINE\s+CONNECTION\s+STATE\s+SECRETS\s+TOOLS/);
    expect(stdout()).toMatch(/shop\s+postgres\s+toolbox\s+-\s+running\s+SHOP_PASSWORD\s+top \+1/);
    expect(process.exitCode).toBe(0);
    await run("sources", "check", "sales");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /agents/sales/sources",
      "POST /agents/sales/sources:check",
    ]);
    expect(stdout()).toMatch(/prod\s+ibmi\s+ibmi\s+failed\s+Sign-on failed/);
    expect(process.exitCode).toBe(1);
  });

  it("call posts typed params and prints the rows", async () => {
    const calls = routeRequests({
      "POST /agents/sales/tools/top:call": { rows: [{ id: 1, name: "Ann" }, { id: 2, name: "Bo", tags: ["x"] }] },
    });
    await run("call", "sales", "top", "-p", "limit=2", "-p", "city=Oslo", "--params", '{"zip": "01234"}');
    expect(calls[0]?.body).toEqual({ params: { zip: "01234", limit: 2, city: "Oslo" } });
    expect(stdout()).toMatch(/ID\s+NAME\s+TAGS/);
    expect(stdout()).toMatch(/2\s+Bo\s+\["x"\]/);
  });

  it("call -o json prints {rows}; a tool error is a user error", async () => {
    routeRequests({ "POST /agents/sales/tools/top:call": { rows: [] } });
    await run("call", "sales", "top", "-o", "json");
    expect(JSON.parse(stdout())).toEqual({ rows: [] });
    routeRequests({
      "POST /agents/sales/tools/top:call": new APIError(422, "syntax error at or near SELEC", undefined, undefined, {
        errorId: "tool_error",
      }),
    });
    await run("call", "sales", "top");
    expect(stderr()).toContain("Error: syntax error at or near SELEC");
    expect(process.exitCode).toBe(1);
  });

  it("call of a tool the agent does not run names the tool, not the agent", async () => {
    routeRequests({
      "POST /agents/sales/tools/execute_sql:call": new APIError(
        404,
        "sales runs no Toolbox tool named 'execute_sql'",
        undefined,
        undefined,
        { errorId: "tool_not_found" },
      ),
    });
    await run("call", "sales", "execute_sql");
    expect(stderr()).toContain("Error: sales runs no Toolbox tool named 'execute_sql'");
    expect(stderr()).not.toContain("Agent 'sales' not found");
    expect(process.exitCode).toBe(1);
  });

  it("prebuilt lists every type; prebuilt <type> lists its tools by toolset", async () => {
    routeRequests({
      "GET /toolbox/prebuilt": [
        { type: "postgres", default: "data", toolsets: [{ name: "data", tools: ["execute_sql", "list_tables"] }, { name: "monitor", tools: ["list_locks"] }] },
      ],
      "GET /toolbox/prebuilt/postgres": {
        type: "postgres",
        default: "data",
        toolsets: [{ name: "data", tools: ["list_tables"] }],
        tools: [{ name: "list_tables", description: "Lists tables." }],
      },
    });
    await run("prebuilt", "-o", "wide");
    expect(stdout()).toMatch(/postgres\s+data\s+data \(2\), monitor \(1\)/);
    await run("prebuilt", "postgres");
    expect(stdout()).toContain("postgres: a bare `prebuilt: [<source>]` entry attaches the 'data' toolset");
    expect(stdout()).toMatch(/data\s+list_tables\s+Lists tables\./);
  });

  it("prebuilt ibmi points at the IBM i toolsets instead of a 404", async () => {
    const calls = routeRequests();
    await run("prebuilt", "ibmi");
    expect(calls).toEqual([]);
    expect(stdout()).toContain("ixora agents toolsets list");
    expect(process.exitCode).toBe(0);
  });

  it("prebuilt ibmi -o json prints a JSON object", async () => {
    routeRequests();
    await run("prebuilt", "ibmi", "-o", "json");
    expect(JSON.parse(stdout())).toEqual({ type: "ibmi", engine: "ibmi", see: "ixora agents toolsets list" });
    expect(process.exitCode).toBe(0);
  });

  it("get shows the sources table after the details", async () => {
    agentsGetFn.mockResolvedValue({ id: "sales", name: "Sales" });
    routeRequests({
      "GET /agents/sales/runtime": {
        id: "sales",
        name: "Sales",
        source: "manifest",
        version: 1,
        source_ref: null,
        source_commit: null,
        dirty: false,
        profiles: [],
        unbound: [],
        runnable: true,
        schedulable: true,
        can_bind: true,
        override_ignored: false,
        model: { id: null, rule: "default" },
        approval: { mode: "confirm", rule: "default" },
        schedules: [],
        sources: [{ name: "shop", type: "postgres", engine: "toolbox", connection: null, state: "stopped" }],
      },
    });
    await run("get", "sales");
    expect(stdout()).toMatch(/SOURCE\s+TYPE\s+ENGINE\s+CONNECTION\s+STATE/);
    expect(stdout()).toMatch(/shop\s+postgres\s+toolbox\s+-\s+stopped/);
  });

  it("init --source-type writes a v3 starter; plain init stays v2", async () => {
    await run("init", join(tmpDir, "order-desk"), "--source-type", "postgres");
    const v3 = readFileSync(join(tmpDir, "order-desk", "agent.yaml"), "utf8");
    expect(v3).toContain("apiVersion: ixora/v3");
    expect(v3).toContain("password: ${ORDER_DESK_PASSWORD}");
    expect(stdout()).toContain(`Next: edit the source in ${join(tmpDir, "order-desk", "agent.yaml")}`);
    await run("init", join(tmpDir, "plain"));
    expect(readFileSync(join(tmpDir, "plain", "agent.yaml"), "utf8")).toContain("apiVersion: ixora/v2");
  });

  it("explore tool points a v3 manifest at agents call", async () => {
    write("agent.yaml", PG_MANIFEST);
    const program = createProgram();
    await program.parseAsync(["node", "ixora", "explore", "-c", "x", "tool", "top", tmpDir, "-o", "table", ...BASE]);
    expect(stderr()).toContain("ixora agents call <agent_id> <tool>");
    expect(process.exitCode).toBe(1);
  });
});
