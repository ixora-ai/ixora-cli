import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The catalog of built-in agents (ixora PLAN.md 3.3, 4.6, 7.3):
//   * `agents catalog` lists GET /catalog (ID, NAME, SOURCES, APPLIED); with
//     an id it prints the agent's manifest; -o json prints each body unchanged
//   * `agents apply --catalog <id>` builds the bundle from GET /catalog/{id}:
//     the manifest and only the files it references, with no git source, and
//     sends it through POST /manifests:apply like any apply
//   * a manifest and --catalog together, or neither, is refused before any request
//   * agent_id_reserved, connection_required and agent_needs_conversion print
//     the server's message with the contract's hints

const requestFn = vi.fn();

vi.mock("@inquirer/prompts", () => ({
  confirm: vi.fn(),
  password: vi.fn(),
  input: vi.fn(),
  select: vi.fn(),
  checkbox: vi.fn(),
}));

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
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

const AGENT_YAML = `# The generalist IBM i agent.
apiVersion: ixora/v3
kind: Agent
id: ibmi-agent
name: IBM i Assistant
description: Answers questions about one IBM i.
instructions: { file: ./instructions.md }
sources:
  system:
    type: ibmi
    connection: system
prebuilt:
  - source: system
    toolsets: [sql, discovery, cl]
skills: [ibmi]
`;

const CATALOG = {
  agents: [
    {
      id: "ibmi-agent",
      name: "IBM i Assistant",
      description: "Answers questions about one IBM i.",
      sources: [{ name: "system", type: "ibmi" }],
      applied: false,
    },
    {
      id: "ibmi-knowledge-agent",
      name: "IBM i Knowledge",
      description: "Answers from the documentation.",
      sources: [],
      applied: true,
    },
  ],
};

const ENTRY = {
  id: "ibmi-agent",
  files: { "agent.yaml": AGENT_YAML, "instructions.md": "You answer questions about one IBM i.\n" },
};

function applied() {
  return {
    agent_id: "ibmi-agent",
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
        name: "system",
        type: "ibmi",
        engine: "ibmi",
        status: "created",
        connection: { id: "c-1", name: "prod_ro", scope: "instance", owner: "admin", agent_owned: false },
        access: "read_only",
        enforced_by: "statement_gate",
        tools: ["validate_and_run_sql"],
      },
    ],
    lends: [],
  };
}

type Call = { method: string; path: string; body?: Record<string, unknown> };

function routeRequests(routes: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  requestFn.mockImplementation(async (method: string, path: string, options?: { body?: unknown }) => {
    const body = options?.body as Record<string, unknown> | undefined;
    calls.push({ method, path, body });
    const key = `${method} ${path}`;
    if (key in routes) {
      const answer = routes[key];
      if (answer instanceof Error) throw answer;
      return answer;
    }
    if (key === "GET /catalog") return CATALOG;
    if (key === "GET /catalog/ibmi-agent") return ENTRY;
    if (path === "/manifests:apply" || path === "/manifests:diff") return applied();
    throw new Error(`unexpected request ${key}`);
  });
  return calls;
}

async function run(...args: string[]): Promise<void> {
  const program = createProgram();
  const fmt = args.includes("-o") ? [] : ["-o", "table"];
  await program.parseAsync(["node", "ixora", "agents", ...args, ...fmt, ...BASE]);
}

describe("agents catalog and apply --catalog", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    requestFn.mockReset();
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const stderr = () => stderrSpy.mock.calls.map((c) => String(c[0])).join("");
  const stdout = () => stdoutSpy.mock.calls.map((c) => String(c[0])).join("");

  it("catalog lists the agents with their sources and whether each is applied", async () => {
    const calls = routeRequests();
    await run("catalog");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /catalog"]);
    const lines = stdout().split("\n");
    expect(lines[0]).toMatch(/^\s*ID\s+NAME\s+SOURCES\s+APPLIED$/);
    expect(stdout()).toMatch(/ibmi-agent\s+IBM i Assistant\s+system \(ibmi\)\s+no/);
    expect(stdout()).toMatch(/ibmi-knowledge-agent\s+IBM i Knowledge\s+\S*\s+yes/);
    expect(process.exitCode).toBe(0);
  });

  it("catalog -o json prints the route's body unchanged", async () => {
    routeRequests();
    await run("catalog", "-o", "json");
    expect(JSON.parse(stdout())).toEqual(CATALOG);
  });

  it("catalog <id> prints the agent's manifest text; -o json prints {id, files}", async () => {
    const calls = routeRequests();
    await run("catalog", "ibmi-agent");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /catalog/ibmi-agent"]);
    expect(stdout()).toBe(AGENT_YAML);

    stdoutSpy.mockClear();
    await run("catalog", "ibmi-agent", "-o", "json");
    expect(JSON.parse(stdout())).toEqual(ENTRY);
  });

  it("catalog <unknown> prints the server's message and exits 1", async () => {
    routeRequests({
      "GET /catalog/nope": new APIError(
        404,
        "The catalog has no agent 'nope'; `ixora agents catalog` lists the ones it has.",
        undefined,
        undefined,
        { errorId: "catalog_agent_not_found" },
      ),
    });
    await run("catalog", "nope");
    expect(stderr()).toContain("The catalog has no agent 'nope'; `ixora agents catalog` lists the ones it has.");
    expect(stderr()).not.toContain("Invalid request");
    expect(process.exitCode).toBe(1);
  });

  it("apply --catalog sends the catalog manifest and only the files it references, with no git source", async () => {
    const calls = routeRequests();
    await run("apply", "--catalog", "ibmi-agent", "--connection", "system=prod_ro");

    // A named source asks for no secret and probes no certificate.
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /catalog/ibmi-agent", "POST /manifests:apply"]);
    const body = calls[1]?.body as Record<string, unknown>;
    expect(body.manifest).toMatchObject({
      apiVersion: "ixora/v3",
      id: "ibmi-agent",
      instructions: { file: "instructions.md" },
      sources: { system: { type: "ibmi", connection: "system" } },
    });
    expect(body.files).toEqual({ "instructions.md": "You answer questions about one IBM i.\n" });
    expect(body.source).toEqual({ ref: null, commit: null, dirty: false });
    expect(body.connections).toEqual({ system: "prod_ro" });
    expect(body).not.toHaveProperty("secrets");
    expect(body).not.toHaveProperty("pins");
    expect(stdout()).toMatch(/system\s+ibmi\s+prod_ro\s+instance\s+read_only/);
    expect(process.exitCode).toBe(0);
  });

  it("apply --catalog --dry-run sends the same bundle to POST /manifests:diff", async () => {
    const calls = routeRequests();
    await run("apply", "--catalog", "ibmi-agent", "--dry-run");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /catalog/ibmi-agent", "POST /manifests:diff"]);
  });

  it("apply refuses a manifest with --catalog, and neither, before any request", async () => {
    const calls = routeRequests();
    await run("apply", "agents/x", "--catalog", "ibmi-agent");
    expect(stderr()).toContain("Name a manifest or --catalog <id>, not both.");
    expect(process.exitCode).toBe(1);

    process.exitCode = 0;
    stderrSpy.mockClear();
    await run("apply");
    expect(stderr()).toContain("Name a manifest, or a catalog agent with --catalog <id>.");
    expect(process.exitCode).toBe(1);
    expect(calls).toEqual([]);
  });

  it("apply --catalog refuses a catalog manifest that names a skill by path", async () => {
    const calls = routeRequests({
      "GET /catalog/ibmi-agent": {
        id: "ibmi-agent",
        files: { "agent.yaml": AGENT_YAML.replace("skills: [ibmi]", "skills: [{ path: ./skills/x }]") },
      },
    });
    await run("apply", "--catalog", "ibmi-agent");
    expect(stderr()).toContain("names a skill by path");
    expect(calls.map((c) => c.path)).toEqual(["/catalog/ibmi-agent"]);
    expect(process.exitCode).toBe(1);
  });

  it("a member's apply --catalog prints agent_id_reserved bare", async () => {
    routeRequests({
      "POST /manifests:apply": new APIError(
        403,
        "ibmi-agent is a catalog agent: only an admin applies it, with ixora agents apply --catalog ibmi-agent.",
        undefined,
        undefined,
        { errorId: "agent_id_reserved" },
      ),
    });
    await run("apply", "--catalog", "ibmi-agent");
    expect(stderr()).toContain(
      "Error: ibmi-agent is a catalog agent: only an admin applies it, with ixora agents apply --catalog ibmi-agent.\n",
    );
    expect(stderr()).not.toContain("Only an admin applies a catalog agent");
    expect(process.exitCode).toBe(1);
  });

  it("the built-in agent refusals print bare with the contract's hints", () => {
    const hints: Record<string, [number, string]> = {
      connection_required: [
        409,
        "An admin applies the built-in agent: ixora agents apply --catalog ibmi-agent --connection system=<connection>",
      ],
      agent_needs_conversion: [
        409,
        "Write the agent as an ixora/v3 manifest with a sources: block and apply it: ixora agents apply <manifest>",
      ],
    };
    for (const [errorId, [status, hint]] of Object.entries(hints)) {
      expect(describeError(new APIError(status, "refused", undefined, undefined, { errorId }))).toEqual({
        message: `refused\n  ${hint}`,
        exitCode: 1,
      });
    }
    // agent_id_reserved: the server's sentence names the command, so no hint.
    expect(describeError(new APIError(403, "refused", undefined, undefined, { errorId: "agent_id_reserved" }))).toEqual({
      message: "refused",
      exitCode: 1,
    });
  });
});
