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
const componentsGetFn = vi.fn();
const agentsRunFn = vi.fn();
const confirmFn = vi.fn();

vi.mock("@inquirer/prompts", () => ({
  confirm: confirmFn,
  password: vi.fn(),
  input: vi.fn(),
  select: vi.fn(),
  checkbox: vi.fn(),
}));

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    agents = { get: agentsGetFn, run: agentsRunFn };
    components = { get: componentsGetFn };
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

const OWN_SHOP = { id: "c-own", name: "sales.shop", scope: "personal", owner: "devuser", agent_owned: true };
const SHOP_RO = { id: "c-ro", name: "shop_ro", scope: "instance", owner: "admin", agent_owned: false };
const SHOP_RW = { id: "c-rw", name: "shop_rw", scope: "personal", owner: "devuser", agent_owned: false };

const NAMED_MANIFEST = `apiVersion: ixora/v3
kind: Agent
id: sales
name: Sales
sources:
  shop:
    type: postgres
    connection: shop_ro
  shop_rw:
    type: postgres
    connection: shop_rw
  support:
    type: mysql
    host: mysql
    database: support
    user: ro
    password: \${SUPPORT_PASSWORD}
`;

const LEND = {
  source: "shop_rw",
  connection: "shop_rw",
  connection_id: "c-rw",
  type: "postgres",
  runners: "every member with agents:sales:run",
};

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
    findings: [],
    checks: [],
    suggested_requires: {},
    references: [],
    skills: [],
    toolkits: [],
    sources: [
      {
        name: "shop",
        type: "postgres",
        engine: "toolbox",
        status: "created",
        connection: OWN_SHOP,
        access: "read_only",
        enforced_by: "grants",
        tools: ["top", "execute_sql"],
      },
    ],
    lends: [],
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
    // No stored row by default: get shows no Owner row.
    componentsGetFn.mockReset().mockRejectedValue(new APIError(404, "Component not found"));
    confirmFn.mockReset();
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
    expect(stdout()).toMatch(/SOURCE\s+TYPE\s+CONNECTION\s+SCOPE\s+ACCESS\s+ENFORCED BY\s+STATUS/);
    expect(stdout()).toMatch(/shop\s+postgres\s+sales\.shop\s+agent\s+read_only\s+grants\s+created/);
    expect(stdout()).toContain("Give sales.shop only the grants this agent's tools need.");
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
    expect(stderr()).toContain("--yes and --trust are ignored: diff and --dry-run lend nothing and check no certificate.");
    expect(process.exitCode).toBe(0);
  });

  it("a diff of an ibmi source prints no bind or default-connection advice", async () => {
    routeRequests({
      "POST /manifests:diff": applied({
        sources: [
          {
            name: "prod",
            type: "ibmi",
            engine: "ibmi",
            status: "new",
            connection: null,
            access: "read_only",
            enforced_by: "statement_gate",
            tools: [],
          },
        ],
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
          connection: { ...OWN_SHOP, name: "sales.prod" },
          document: { type: "ibmi", host: "ibmi.example.com", port: 8076, password: "${PROD_PASSWORD}" },
        },
      ],
    });
    write("agent.yaml", IBMI_MANIFEST);
    await run("apply", tmpDir, "--trust", `prod=sha256:${FP}`);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /agents/sales/sources", "POST /manifests:apply"]);
    expect(calls[1]?.body?.pins).toEqual({ prod: `sha256:${FP}` });
    expect(stdout()).not.toContain("CN=ibmi");
  });

  it("apply skips the probe when the agent-owned connection already points at the same host and port", async () => {
    process.env.PROD_PASSWORD = SECRET;
    const calls = routeRequests({
      "GET /agents/sales/sources": [
        {
          name: "prod",
          type: "ibmi",
          engine: "ibmi",
          connection: { ...OWN_SHOP, name: "sales.prod" },
          document: { type: "ibmi", host: "ibmi.example.com", port: 8076, password: "${PROD_PASSWORD}" },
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
    for (const errorId of ["secret_invalid", "source_host_refused", "sources_changed", "sqlite_admin_only", "source_admin_only"]) {
      expect(describeError(new APIError(400, `refused: ${errorId}`, undefined, undefined, { errorId }))).toEqual({
        message: `refused: ${errorId}`,
        exitCode: 1,
      });
    }
    // The one that carries the fixed hint text of the contract (PLAN.md 7.4).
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
      access: "read_only",
      connection: SHOP_RO,
      document: null,
      secrets: null,
      state: "running",
      processes: 1,
      tools: [{ name: "top" }, { name: "execute_sql" }],
      error: null,
    },
    {
      name: "shop_rw",
      type: "postgres",
      engine: "toolbox",
      access: "read_write",
      connection: SHOP_RW,
      document: { type: "postgres", host: "pg", password: "${PASSWORD}" },
      secrets: ["PASSWORD"],
      state: "stopped",
      processes: 0,
      tools: [],
      error: null,
    },
  ];

  it("sources <agent> prints a table; sources check routes to the check and exits 1 on a failed source", async () => {
    const calls = routeRequests({
      "GET /agents/sales/sources": SOURCES,
      "POST /agents/sales/sources:check": [
        { ...SOURCES[0], ok: true, detail: null },
        { ...SOURCES[1], ok: false, detail: "password authentication failed" },
      ],
    });
    await run("sources", "sales");
    expect(stdout()).toMatch(/SOURCE\s+TYPE\s+CONNECTION\s+SCOPE\s+ACCESS\s+STATE\s+TOOLS/);
    expect(stdout()).toMatch(/shop\s+postgres\s+shop_ro\s+instance\s+read_only\s+running\s+top \+1/);
    expect(stdout()).toMatch(/shop_rw\s+postgres\s+shop_rw\s+personal: devuser\s+read_write\s+stopped/);
    expect(process.exitCode).toBe(0);
    await run("sources", "check", "sales");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /agents/sales/sources",
      "POST /agents/sales/sources:check",
    ]);
    expect(stdout()).toMatch(/OK\s+DETAIL/);
    expect(stdout()).toMatch(/shop_rw\s+postgres\s+shop_rw\s+personal: devuser\s+read_write\s+stopped\s+-?\s*failed\s+password authentication failed/);
    expect(process.exitCode).toBe(1);
  });

  it("sources shows a draining source, and the process count while an old process drains beside a new one", async () => {
    routeRequests({
      "GET /agents/sales/sources": [
        { ...SOURCES[0], state: "draining", processes: 1 },
        { ...SOURCES[1], state: "running", processes: 2 },
      ],
    });
    await run("sources", "sales");
    expect(stdout()).toMatch(/shop\s+postgres\s+shop_ro\s+instance\s+read_only\s+draining\s+top \+1/);
    expect(stdout()).toMatch(/shop_rw\s+postgres\s+shop_rw\s+personal: devuser\s+read_write\s+running \(2 processes\)/);
    expect(process.exitCode).toBe(0);
  });

  it("apply of named sources asks no secret for them; --connection remaps a source and is sent as connections", async () => {
    process.env.SUPPORT_PASSWORD = SECRET;
    const calls = routeRequests();
    write("agent.yaml", NAMED_MANIFEST);
    await run("apply", tmpDir, "--connection", "shop_rw=my_shop");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /manifests:apply"]);
    expect(calls[0]?.body?.secrets).toEqual({ SUPPORT_PASSWORD: SECRET });
    expect(calls[0]?.body?.connections).toEqual({ shop_rw: "my_shop" });
    expect(calls[0]?.body).not.toHaveProperty("confirm_lend");
    delete process.env.SUPPORT_PASSWORD;

    // A remapped inline source needs no value either.
    const remapped = routeRequests();
    await run("apply", tmpDir, "--connection", "support=my_support");
    expect(remapped[0]?.body).not.toHaveProperty("secrets");
    expect(remapped[0]?.body?.connections).toEqual({ support: "my_support" });
    expect(process.exitCode).toBe(0);
  });

  it("apply refuses a --connection key the manifest has no source for before it asks for any secret or sends anything", async () => {
    delete process.env.SUPPORT_PASSWORD;
    const calls = routeRequests();
    write("agent.yaml", NAMED_MANIFEST);
    await run("apply", tmpDir, "--connection", "shopp=my_shop");
    expect(calls).toEqual([]);
    expect(stderr()).toContain("The manifest has no source shopp. Its sources: shop, shop_rw, support.");
    expect(stderr()).not.toContain("SUPPORT_PASSWORD");
    expect(process.exitCode).toBe(1);
  });

  const lendRefusal = () =>
    new APIError(
      409,
      "Applying sales makes your personal connection shop_rw usable by everyone who may run the agent.",
      undefined,
      undefined,
      { errorId: "lend_confirmation_required" },
    );

  it("a lend without --yes and without a terminal prints the lend and the hint, and exits 1", async () => {
    process.env.SUPPORT_PASSWORD = SECRET;
    const calls = routeRequests({
      "POST /manifests:apply": lendRefusal(),
      "POST /manifests:diff": applied({ lends: [LEND] }),
    });
    write("agent.yaml", NAMED_MANIFEST);
    await run("apply", tmpDir, "-o", "json");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /manifests:apply", "POST /manifests:diff"]);
    // The diff that lists the lends sends no secret.
    expect(calls[1]?.body).not.toHaveProperty("secrets");
    expect(stderr()).toContain(
      "sales would lend your connection shop_rw (source shop_rw, postgres) to every member with agents:sales:run.",
    );
    expect(stderr()).toContain("usable by everyone who may run the agent.\n  Pass --yes to confirm");
    expect(stdout()).toBe("");
    expect(stdout() + stderr()).not.toContain(SECRET);
    expect(process.exitCode).toBe(1);
  });

  it("--yes confirms the lend: the same bundle goes again with confirm_lend, and the report names the lend", async () => {
    process.env.SUPPORT_PASSWORD = SECRET;
    let applies = 0;
    const calls = routeRequests({
      "POST /manifests:apply": () => {
        applies += 1;
        if (applies === 1) throw lendRefusal();
        return applied({
          sources: [
            { name: "shop", type: "postgres", engine: "toolbox", status: "created", connection: SHOP_RO, access: "read_only", enforced_by: "grants", tools: ["top"] },
            { name: "shop_rw", type: "postgres", engine: "toolbox", status: "created", connection: SHOP_RW, access: "read_write", enforced_by: "grants", tools: [] },
          ],
          lends: [LEND],
          warnings: ["tools.top: a warning"],
        });
      },
      "POST /manifests:diff": applied({ lends: [LEND] }),
    });
    write("agent.yaml", NAMED_MANIFEST);
    await run("apply", tmpDir, "--yes");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /manifests:apply",
      "POST /manifests:diff",
      "POST /manifests:apply",
    ]);
    const { confirm_lend, ...second } = calls[2]?.body ?? {};
    expect(confirm_lend).toEqual(["c-rw"]);
    expect(second).toEqual(calls[0]?.body);
    expect(stdout()).toMatch(/shop_rw\s+postgres\s+shop_rw\s+personal: devuser\s+read_write\s+grants\s+created/);
    expect(stdout()).toContain("Lent your connection shop_rw (source shop_rw) to every member with agents:sales:run.");
    expect(stdout()).toContain("Give shop_ro only the grants this agent's tools need.");
    expect(stderr()).toContain("tools.top: a warning");
    expect(stdout() + stderr()).not.toContain(SECRET);
    expect(process.exitCode).toBe(0);
  });

  it("in a terminal the CLI asks 'Lend it?': yes sends the apply again with confirm_lend", async () => {
    process.env.SUPPORT_PASSWORD = SECRET;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    confirmFn.mockResolvedValueOnce(true);
    let applies = 0;
    const calls = routeRequests({
      "POST /manifests:apply": () => {
        applies += 1;
        if (applies === 1) throw lendRefusal();
        return applied({ lends: [LEND] });
      },
      "POST /manifests:diff": applied({ lends: [LEND] }),
    });
    write("agent.yaml", NAMED_MANIFEST);
    await run("apply", tmpDir);
    expect(confirmFn).toHaveBeenCalledTimes(1);
    expect(confirmFn.mock.calls[0]?.[0]).toMatchObject({ message: "Lend it?", default: false });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /manifests:apply",
      "POST /manifests:diff",
      "POST /manifests:apply",
    ]);
    expect(calls[2]?.body?.confirm_lend).toEqual(["c-rw"]);
    expect(process.exitCode).toBe(0);
  });

  it("in a terminal, no to 'Lend it?' sends nothing more and exits 1", async () => {
    process.env.SUPPORT_PASSWORD = SECRET;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    confirmFn.mockResolvedValueOnce(false);
    const calls = routeRequests({
      "POST /manifests:apply": lendRefusal(),
      "POST /manifests:diff": applied({ lends: [LEND] }),
    });
    write("agent.yaml", NAMED_MANIFEST);
    await run("apply", tmpDir);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /manifests:apply", "POST /manifests:diff"]);
    expect(stderr()).toContain("Nothing changed.");
    expect(process.exitCode).toBe(1);
  });

  it("in a terminal, no to 'Lend it?' after a local skill was pushed says the agent did not change", async () => {
    process.env.SUPPORT_PASSWORD = SECRET;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    confirmFn.mockResolvedValueOnce(false);
    const calls = routeRequests({
      "POST /skills": {
        id: "r1",
        name: "ops-runbook",
        version: 2,
        scope: "personal",
        owner: "devuser",
        description: "Ops triage.",
        action: "created",
        referenced_by: [],
      },
      "POST /manifests:apply": lendRefusal(),
      "POST /manifests:diff": applied({ lends: [LEND] }),
    });
    write("ops-runbook/SKILL.md", "---\nname: ops-runbook\ndescription: Ops triage.\n---\n# Ops\n");
    write("agent.yaml", `${NAMED_MANIFEST}skills: [{path: ./ops-runbook}]\n`);
    await run("apply", tmpDir);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /skills",
      "POST /manifests:apply",
      "POST /manifests:diff",
    ]);
    expect(stderr()).toContain("The agent did not change.");
    expect(stderr()).not.toContain("Nothing changed.");
    expect(process.exitCode).toBe(1);
  });

  it("diff sends --connection as connections, lists a lend as would-be and exits 0", async () => {
    const calls = routeRequests({ "POST /manifests:diff": applied({ lends: [LEND] }) });
    write("agent.yaml", NAMED_MANIFEST);
    await run("diff", tmpDir, "--connection", "shop=my_shop");
    expect(calls[0]?.body?.connections).toEqual({ shop: "my_shop" });
    expect(calls[0]?.body).not.toHaveProperty("secrets");
    expect(stdout()).toContain("Would lend your connection shop_rw to everyone who may run sales.");
    expect(process.exitCode).toBe(0);
  });

  it("rollback confirms a lend with --yes, naming the caller's own connection by id", async () => {
    let posts = 0;
    const calls = routeRequests({
      "POST /agents/sales/versions/1/current": () => {
        posts += 1;
        if (posts === 1) throw lendRefusal();
        return { agent_id: "sales", version: 1, previous_version: 2, source: { ref: null, commit: null, dirty: false } };
      },
      "GET /connections?scope=personal": [
        { id: "c-rw", name: "shop_rw", agent: null },
        { id: "c-other", name: "other", agent: null },
        { id: "c-own", name: "shop_rw", agent: { id: "x", source: "s" } },
      ],
    });
    await run("rollback", "sales", "1", "--yes");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /agents/sales/versions/1/current",
      "GET /connections?scope=personal",
      "POST /agents/sales/versions/1/current",
    ]);
    expect(calls[2]?.body).toEqual({ confirm_lend: ["c-rw"] });
    expect(stderr()).toContain("sales would lend your connection shop_rw to everyone who may run the agent.");
    expect(stdout() + stderr()).toContain("Agent 'sales' now runs version 1");
    expect(process.exitCode).toBe(0);
  });

  it("rollback of a lend without --yes and without a terminal exits 1 with the hint", async () => {
    routeRequests({
      "POST /agents/sales/versions/1/current": lendRefusal(),
      "GET /connections?scope=personal": [{ id: "c-rw", name: "shop_rw", agent: null }],
    });
    await expect(run("rollback", "sales", "1")).rejects.toThrow("__exit__");
    expect(stderr()).toContain("usable by everyone who may run the agent.\n  Pass --yes to confirm");
    expect(process.exitCode).toBe(1);
  });

  it("agents run of an agent applied before its sources were stored prints the refusal and the apply hint", async () => {
    agentsGetFn.mockResolvedValue({ id: "sales", name: "Sales" });
    agentsRunFn.mockRejectedValueOnce(
      new APIError(
        409,
        "Agent sales was applied before its sources were stored with the version. Apply its manifest again.",
        undefined,
        undefined,
        { errorId: "agent_needs_apply" },
      ),
    );
    routeRequests();
    await expect(run("run", "sales", "hi")).rejects.toThrow("__exit__");
    expect(stderr()).toContain(
      "Apply its manifest again.\n  Apply the agent's manifest again: ixora agents apply <manifest>",
    );
    expect(process.exitCode).toBe(1);
  });

  it("the named-source refusals print bare with the contract's hints", () => {
    const hints: Record<string, string> = {
      source_connection_not_found:
        "List the connections you may name: ixora connections list. Or map the source: ixora agents apply <manifest> --connection <source>=<name>",
      source_type_mismatch: "The source's type must be the connection's type: ixora connections get <name>",
      source_access_widened: "A manifest can only narrow access. Remove access: read_write, or use a read_write connection",
      lend_confirmation_required: "Pass --yes to confirm",
      agent_needs_apply: "Apply the agent's manifest again: ixora agents apply <manifest>",
      connection_in_use:
        "Point the agents at another connection first: ixora agents apply <manifest> --connection <source>=<name>",
    };
    for (const [errorId, hint] of Object.entries(hints)) {
      expect(describeError(new APIError(400, "refused", undefined, undefined, { errorId }))).toEqual({
        message: `refused\n  ${hint}`,
        exitCode: 1,
      });
    }
    expect(describeError(new APIError(400, "no source x", undefined, undefined, { errorId: "remap_unknown_source" }))).toEqual({
      message: "no source x",
      exitCode: 1,
    });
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

  it("call of an IBM i tool prints the rows the server returns with its source", async () => {
    const calls = routeRequests({
      "POST /agents/order-holds/tools/system_status:call": {
        tool: "system_status",
        source: "system",
        rows: [{ TOTAL_JOBS_IN_SYSTEM: 4211, SYSTEM_ASP_USED: 61.2 }],
      },
    });
    await run("call", "order-holds", "system_status");
    expect(calls[0]?.body).toEqual({ params: {} });
    expect(stdout()).toMatch(/TOTAL_JOBS_IN_SYSTEM\s+SYSTEM_ASP_USED/);
    expect(stdout()).toMatch(/4211\s+61\.2/);
    expect(process.exitCode).toBe(0);
  });

  it("call of an IBM i tool that pauses for approval prints the refusal and how to run it", async () => {
    routeRequests({
      "POST /agents/order-holds/tools/run_cl:call": new APIError(
        409,
        "Tool run_cl pauses for approval in a run; a call does not pause.",
        undefined,
        undefined,
        { errorId: "tool_needs_approval" },
      ),
    });
    await run("call", "order-holds", "run_cl", "-p", "command=DSPLIB QGPL");
    expect(stderr()).toBe(
      "Error: Tool run_cl pauses for approval in a run; a call does not pause.\n" +
        "  This tool pauses for approval. Run it through the agent: ixora agents run <agent> '<message>'\n",
    );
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
    expect(stdout()).toContain("attaches only the toolsets it names");
    expect(stdout()).toContain("the reserved sql, discovery and cl give the built-in IBM i tools");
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
        runnable: true,
        model: { id: null, rule: "default" },
        approval: { mode: "confirm", rule: "default" },
        schedules: [],
        sources: [{ ...SOURCES[0], state: "stopped" }],
      },
    });
    await run("get", "sales");
    expect(stdout()).toMatch(/SOURCE\s+TYPE\s+CONNECTION\s+SCOPE\s+ACCESS\s+STATE/);
    expect(stdout()).toMatch(/shop\s+postgres\s+shop_ro\s+instance\s+read_only\s+stopped/);
    expect(stdout()).not.toMatch(/PROFILE|Schedulable/);
  });

  it("init --source-type writes a v3 starter of that type", async () => {
    await run("init", join(tmpDir, "order-desk"), "--source-type", "postgres");
    const v3 = readFileSync(join(tmpDir, "order-desk", "agent.yaml"), "utf8");
    expect(v3).toContain("apiVersion: ixora/v3");
    expect(v3).toContain("password: ${ORDER_DESK_PASSWORD}");
    expect(stdout()).toContain(`Next: edit the source in ${join(tmpDir, "order-desk", "agent.yaml")}`);
    await run("init", join(tmpDir, "plain"), "--source-type", "ibmi");
    const plain = readFileSync(join(tmpDir, "plain", "agent.yaml"), "utf8");
    expect(plain).toContain("apiVersion: ixora/v3");
    expect(plain).toMatch(/sources:\n {2}main:\n {4}type: ibmi\n/);
  });

  it("explore tool runs a Toolbox tool of a v3 manifest on the -c connection", async () => {
    write("agent.yaml", PG_MANIFEST);
    const calls = routeRequests({
      "POST /connections/x/explore": {
        ok: true,
        command: "top",
        data: [{ "?column?": 1 }],
        meta: { rows: 1, ran_as: "ro@pg/shop", connection: "x", via: "explore" },
      },
    });
    const program = createProgram();
    await program.parseAsync(["node", "ixora", "explore", "-c", "x", "tool", "top", tmpDir, "-o", "table", ...BASE]);
    expect(calls[0]?.body).toEqual({
      op: "tool",
      tool: "top",
      parameters: {},
      definition: { type: "postgres-sql", description: "Top.", statement: "SELECT 1" },
      source_type: "postgres",
    });
    expect(stderr()).toContain("ro@pg/shop via x · 1 rows");
    expect(process.exitCode).toBe(0);
  });
});
