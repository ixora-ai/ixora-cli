import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Agent commands that read the runtime view:
//   * get: agent detail + GET /agents/{id}/runtime (J5 layout; JSON merges it):
//     Runnable, and a table of the sources with the connection each runs on;
//     the Owner row and `owner` from GET /components/{id} (none on any error)
//   * inspect: GET /agents/{id}/inspect (no agent_id in a TTY picks one), the
//     common sections unless --all; the Override row from GET /agents/{id}/runtime;
//     --changed keeps the settings not at agno's default (JSON too)
//   * versions: GET /agents/{id}/versions, SOURCE as <ref>@<commit>; rollback: POST …/versions/{v}/current
//   * rollback names the instance (host:port of --url)
//   * list: RUNS AS names each source's connection, from GET /agents:runtime

const requestFn = vi.fn();
const agentsGetFn = vi.fn();
const agentsListFn = vi.fn();
const componentsGetFn = vi.fn();
const selectFn = vi.fn();
const confirmFn = vi.fn();

vi.mock("@inquirer/prompts", async () => {
  const actual = await vi.importActual<typeof import("@inquirer/prompts")>("@inquirer/prompts");
  return { ...actual, select: selectFn, confirm: confirmFn };
});

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    agents = { get: agentsGetFn, list: agentsListFn };
    components = { get: componentsGetFn };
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
/** A server refusal: `{"detail": message, "error_id": errorId}`. */
const refusal = (status: number, message: string, errorId: string) =>
  new APIError(status, message, undefined, undefined, { errorId });

const BASE = ["--url", "http://test"];
/** A terminal on stdin and on stderr, where prompts draw; no identity line on exit. */
function setTTY(isTTY: boolean): void {
  for (const stream of [process.stdin, process.stderr]) {
    Object.defineProperty(stream, "isTTY", { value: isTTY ? true : undefined, configurable: true });
  }
  if (isTTY) process.env.IXORA_NO_IDENTITY = "1";
  else delete process.env.IXORA_NO_IDENTITY;
}
/** A source of the runtime view, on the connection `name`. */
function source(name: string, connection: string, scope: "personal" | "instance" = "instance", owner = "admin") {
  return {
    name,
    type: "postgres",
    engine: "toolbox",
    access: "read_only",
    connection: { id: `id-${connection}`, name: connection, scope, owner, agent_owned: false },
    document: null,
    secrets: null,
    state: "running",
    processes: 1,
    tools: [{ name: "top_customers" }],
    error: null,
  };
}

async function run(...args: string[]): Promise<void> {
  const program = createProgram();
  const fmt = args.includes("-o") ? [] : ["-o", "table"];
  await program.parseAsync(["node", "ixora", "agents", ...args, ...fmt, ...BASE]);
}

describe("agents get/inspect/versions/rollback/list", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    requestFn.mockReset();
    agentsGetFn.mockReset();
    agentsListFn.mockReset();
    // No stored row by default: no Owner row, `owner: null` in JSON.
    componentsGetFn.mockReset().mockRejectedValue(new APIError(404, "Component not found"));
    selectFn.mockReset();
    confirmFn.mockReset();
    setTTY(true);
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setTTY(false);
  });

  const stderr = () => stderrSpy.mock.calls.map((c) => String(c[0])).join("");
  const stdout = () => stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
  /** stdout lines, trimmed, runs of spaces as two, without the table's rule line. */
  const screen = () =>
    stdout()
      .split("\n")
      .filter((line) => !/^\s*─+\s*$/.test(line))
      .map((line) => line.trim().replace(/ {2,}/g, "  "));
  const tableRules = () => stdout().split("\n").filter((line) => /^\s*─+\s*$/.test(line)).length;

  // ------------------------------------------------------------------- get

  const RUNTIME = {
    id: "order-holds",
    name: "Order Holds",
    source: "manifest",
    version: 4,
    source_ref: "v1.1.0",
    source_commit: "3f9c2e1",
    dirty: false,
    runnable: true,
    allow_override: true,
    override_available: true,
    sources: [source("shop", "shop_ro"), source("orders", "shop_rw", "personal", "devuser")],
    model: { id: "anthropic:claude-sonnet-4-6", rule: "default" },
    approval: { mode: "confirm", rule: "default" },
    schedules: [{ id: "s1", name: "order-holds-daily", cron: "0 7 * * 1-5", enabled: true }],
  };

  it("get prints the runtime layout", async () => {
    agentsGetFn.mockResolvedValue({ id: "order-holds", name: "Order Holds", description: "Holds." });
    componentsGetFn.mockResolvedValue({ component_id: "order-holds", component_type: "agent", user_id: "alice" });
    requestFn.mockResolvedValue(RUNTIME);
    await run("get", "order-holds");
    expect(requestFn).toHaveBeenCalledWith("GET", "/agents/order-holds/runtime");
    expect(componentsGetFn).toHaveBeenCalledWith("order-holds");
    expect(stdout()).toMatch(/^Agent: {8}order-holds\nName: {9}Order Holds\n/);
    expect(screen()).toEqual([
      "Agent:  order-holds",
      "Name:  Order Holds",
      "Description:  Holds.",
      "Version:  version 4 (v1.1.0@3f9c2e1)",
      "Owner:  alice",
      "Model:  anthropic:claude-sonnet-4-6 (instance default)",
      "Approvals:  confirm (instance default)",
      "Schedules:  order-holds-daily  0 7 * * 1-5",
      "Runnable:  yes",
      "Override:  allowed (agents run --connection <source>=<name>)",
      "",
      "SOURCE  TYPE  CONNECTION  SCOPE  ACCESS  STATE",
      "shop  postgres  shop_ro  instance  read_only  running",
      "orders  postgres  shop_rw  personal: devuser  read_only  running",
      "",
    ]);
    expect(tableRules()).toBe(1);
    expect(stdout()).not.toMatch(/PROFILE|ENGINE|bind/);
  });

  it("get of a code agent that cannot run prints no sources table", async () => {
    agentsGetFn.mockResolvedValue({ id: "jobs", name: "Jobs" });
    requestFn.mockResolvedValue({
      ...RUNTIME,
      id: "jobs",
      name: "Jobs",
      source: "code",
      version: null,
      source_ref: null,
      source_commit: null,
      dirty: null,
      runnable: false,
      sources: [],
      schedules: [],
    });
    await run("get", "jobs");
    expect(screen()).toEqual([
      "Agent:  jobs",
      "Name:  Jobs",
      "Version:  code-defined",
      "Model:  anthropic:claude-sonnet-4-6 (instance default)",
      "Approvals:  confirm (instance default)",
      "Schedules:  (none)",
      "Runnable:  no",
      "",
    ]);
  });

  it("get marks an agent built in Studio", async () => {
    agentsGetFn.mockResolvedValue({ id: "helper", name: "Helper" });
    requestFn.mockResolvedValue({
      ...RUNTIME,
      id: "helper",
      name: "Helper",
      source: "stored",
      version: 3,
      source_ref: null,
      source_commit: null,
      dirty: null,
      sources: [],
      schedules: [],
    });
    await run("get", "helper");
    expect(screen()).toContain("Version:  version 3 (built in Studio)");
  });

  it("get -o json adds the owner and the runtime to the agent payload", async () => {
    agentsGetFn.mockResolvedValue({ id: "order-holds", name: "Order Holds" });
    componentsGetFn.mockResolvedValue({ component_id: "order-holds", component_type: "agent", user_id: "alice" });
    requestFn.mockResolvedValue(RUNTIME);
    await run("get", "order-holds", "-o", "json");
    expect(JSON.parse(stdout())).toEqual({ id: "order-holds", name: "Order Holds", owner: "alice", runtime: RUNTIME });
  });

  it("get leaves out the Owner row, and JSON has owner null, when the component read is refused", async () => {
    agentsGetFn.mockResolvedValue({ id: "order-holds", name: "Order Holds" });
    componentsGetFn.mockRejectedValue(refusal(403, "Insufficient permissions", "insufficient_scope"));
    requestFn.mockResolvedValue(RUNTIME);
    await run("get", "order-holds");
    expect(process.exitCode).toBe(0);
    expect(screen().some((line) => line.startsWith("Owner:"))).toBe(false);

    stdoutSpy.mockClear();
    await run("get", "order-holds", "-o", "json");
    expect(JSON.parse(stdout()).owner).toBeNull();
  });

  it("get of a code agent reads no owner, even where a stored row shares its id", async () => {
    agentsGetFn.mockResolvedValue({ id: "jobs", name: "Jobs" });
    componentsGetFn.mockResolvedValue({ component_id: "jobs", component_type: "agent", user_id: "alice" });
    requestFn.mockResolvedValue({ ...RUNTIME, id: "jobs", source: "code", sources: [], schedules: [] });
    await run("get", "jobs");
    expect(componentsGetFn).not.toHaveBeenCalled();
    expect(screen().some((line) => line.startsWith("Owner:"))).toBe(false);
  });

  // A plain-agno or workspace instance has no /runtime route: show the agent.
  it("get falls back to the plain agent detail when /runtime 404s", async () => {
    agentsGetFn.mockResolvedValue({
      id: "order-holds",
      name: "Order Holds",
      description: "Holds report",
      model: { name: "Claude", model: "claude-x", provider: "Anthropic" },
    });
    requestFn.mockRejectedValue(new APIError(404, "Not Found"));
    await run("get", "order-holds");
    expect(process.exitCode).toBe(0);
    expect(stderr()).not.toContain("not found");
    const out = stdout().replace(/\x1b\[[0-9;]*m/g, "");
    expect(out).toMatch(/^ID:\s+order-holds$/m);
    expect(out).toMatch(/^Model:\s+claude-x$/m);
  });

  it("get -o json without /runtime prints the agent alone", async () => {
    agentsGetFn.mockResolvedValue({ id: "order-holds", name: "Order Holds" });
    requestFn.mockRejectedValue(new APIError(404, "Not Found"));
    await run("get", "order-holds", "-o", "json");
    expect(JSON.parse(stdout())).toEqual({ id: "order-holds", name: "Order Holds" });
  });

  it("get still reports other /runtime failures", async () => {
    agentsGetFn.mockResolvedValue({ id: "order-holds", name: "Order Holds" });
    requestFn.mockRejectedValue(new APIError(500, "boom"));
    await expect(run("get", "order-holds")).rejects.toThrow("__exit__");
    expect(stdout()).toBe("");
  });

  // ------------------------------------------------------------------ inspect

  const setting = (
    name: string,
    section: string,
    value: unknown,
    source = "default",
    dflt: unknown = value,
  ) => ({ name, section, value, default: dflt, source });
  const INSPECT = {
    id: "order-holds",
    name: "Order Holds",
    source: "manifest",
    version: 4,
    agno_version: "3.1.0",
    settings: [
      setting(
        "model",
        "model",
        { id: "claude-sonnet-4-6", name: "Claude", provider: "Anthropic", max_tokens: 8192 },
        "override",
        null,
      ),
      setting("add_history_to_context", "history", true, "manifest", false),
      setting("num_history_runs", "history", 3),
      setting("instructions", "context", "Report held orders.\nOldest first.", "manifest", null),
      setting("tools", "tools", ["validate_and_run_sql", "run_tool"], "manifest", []),
      setting("telemetry", "other", true),
      setting("metadata", "other", { ixora: { manifest: "ixora/v2" } }, "manifest", null),
    ],
  };

  it("inspect prints the common sections, each named once, and how to see the rest", async () => {
    requestFn.mockImplementation((_method: string, path: string) =>
      Promise.resolve(path.endsWith("/runtime") ? { ...RUNTIME, allow_override: false, override_available: false } : INSPECT),
    );
    await run("inspect", "order-holds");
    expect(requestFn).toHaveBeenCalledWith("GET", "/agents/order-holds/inspect");
    expect(requestFn).toHaveBeenCalledWith("GET", "/agents/order-holds/runtime");
    expect(screen()).toEqual([
      "Agent:  order-holds",
      "Name:  Order Holds",
      "Version:  version 4 (manifest)",
      "agno:  3.1.0",
      "Override:  not allowed",
      "",
      "SECTION  SETTING  VALUE  SOURCE  DEFAULT",
      "model  model  claude-sonnet-4-6 (Anthropic) max_tokens=8192  override  -",
      "history  add_history_to_context  true  manifest  false",
      "num_history_runs  3  default",
      "context  instructions  Report held orders. … (2 lines)  manifest  -",
      "tools  tools  validate_and_run_sql, run_tool  manifest  []",
      "",
    ]);
    expect(stderr()).toContain("2 more settings with --all");
  });

  it("inspect on an instance without the runtime route prints no Override row", async () => {
    requestFn.mockImplementation((_method: string, path: string) =>
      path.endsWith("/runtime")
        ? Promise.reject(new APIError(404, "Not Found"))
        : Promise.resolve(INSPECT),
    );
    await run("inspect", "order-holds");
    expect(screen()).toContain("agno:  3.1.0");
    expect(stdout()).not.toContain("Override");
  });

  it("inspect --changed shows the settings not at agno's default from every section", async () => {
    requestFn.mockResolvedValue(INSPECT);
    await run("inspect", "order-holds", "--changed");
    const out = screen().join("\n");
    expect(out).not.toContain("num_history_runs");
    expect(out).not.toContain("telemetry");
    expect(out).toContain('other  metadata  {"ixora":{"manifest":"ixora/v2"}}  manifest');
    expect(stderr()).not.toContain("--all");
  });

  it("inspect --all adds the other section", async () => {
    requestFn.mockResolvedValue(INSPECT);
    await run("inspect", "order-holds", "--all");
    expect(screen()).toContain("other  telemetry  true  default");
  });

  it("inspect -o json prints the server's view, filtered by --changed", async () => {
    requestFn.mockResolvedValue(INSPECT);
    await run("inspect", "order-holds", "-o", "json");
    expect(JSON.parse(stdout())).toEqual(INSPECT);

    stdoutSpy.mockClear();
    await run("inspect", "order-holds", "--changed", "-o", "json");
    expect(JSON.parse(stdout()).settings.map((s: { name: string }) => s.name)).toEqual([
      "model",
      "add_history_to_context",
      "instructions",
      "tools",
      "metadata",
    ]);
  });

  it("inspect with no agent_id in a terminal chooses the agent", async () => {
    agentsListFn.mockResolvedValue([
      { id: "ibmi-agent", name: "IBM i Agent" },
      { id: "order-holds", name: "Order Holds" },
    ]);
    selectFn.mockResolvedValueOnce("order-holds");
    requestFn.mockResolvedValue(INSPECT);
    await run("inspect");
    expect(selectFn.mock.calls[0]?.[0]).toMatchObject({ message: "Agent" });
    expect(requestFn).toHaveBeenCalledWith("GET", "/agents/order-holds/inspect");
    expect(screen()[0]).toBe("Agent:  order-holds");
  });

  it("inspect with no agent_id outside a terminal asks for it", async () => {
    setTTY(false);
    await expect(run("inspect")).rejects.toThrow("__exit__");
    expect(stderr()).toContain("agent ID");
    expect(requestFn).not.toHaveBeenCalled();
  });

  it("inspect of an unknown agent prints the server's refusal", async () => {
    requestFn.mockRejectedValue(refusal(404, "Agent 'nope' not found", "agent_not_found"));
    await expect(run("inspect", "nope")).rejects.toThrow("__exit__");
    expect(stderr()).toContain("Agent 'nope' not found");
    expect(stdout()).toBe("");
  });

  // ------------------------------------------------------ versions / rollback

  const VERSIONS = [
    { version: 4, stage: "published", ref: "v1.1.0", commit: "3f9c2e1", dirty: false, created_at: "2026-09-22T14:03:11.402918Z", current: true },
    { version: 3, stage: "published", ref: "main", commit: "9a1b2c3", dirty: true, created_at: "2026-09-21T09:12:40Z", current: false },
    { version: 2, stage: "published", ref: null, commit: null, dirty: null, created_at: "2026-09-20T08:00:00Z", current: false },
  ];

  it("versions lists the history: stage, git source, and the current one marked", async () => {
    requestFn.mockResolvedValue(VERSIONS);
    await run("versions", "order-holds");
    expect(requestFn).toHaveBeenCalledWith("GET", "/agents/order-holds/versions");
    const out = stdout();
    expect(out).toMatch(/VERSION\s+STAGE\s+SOURCE\s+CREATED\s+CURRENT/);
    expect(out).toMatch(/4\s+published\s+v1\.1\.0@3f9c2e1\s+2026-09-22T14:03:11Z\s+\*/);
    expect(out).toMatch(/3\s+published\s+main@9a1b2c3, dirty\s/);
    expect(out).toMatch(/2\s+published\s+2026-09-20T08:00:00Z/);
  });

  it("versions -o wide adds each version's model preferences", async () => {
    requestFn.mockResolvedValue([
      { ...VERSIONS[0], model: "ollama:qwen3.5", reasoning_model: "ollama:gemma4", followup_model: null },
    ]);
    await run("versions", "order-holds", "-o", "wide");
    const out = stdout();
    expect(out).toMatch(/CURRENT\s+MODEL\s+REASONING\s+FOLLOWUP/);
    expect(out).toMatch(/\*\s+ollama:qwen3\.5\s+ollama:gemma4/);
  });

  it("versions -o json keeps the server's rows", async () => {
    requestFn.mockResolvedValue(VERSIONS);
    await run("versions", "order-holds", "-o", "json");
    expect(JSON.parse(stdout()).data).toEqual(VERSIONS);
  });

  it("rollback sets an earlier version current", async () => {
    requestFn.mockResolvedValue({
      agent_id: "order-holds",
      version: 3,
      previous_version: 4,
      source: { ref: "v1.0.0", commit: "9a1b2c3", dirty: false },
    });
    await run("rollback", "order-holds", "3");
    expect(requestFn).toHaveBeenCalledWith("POST", "/agents/order-holds/versions/3/current");
    expect(stderr()).toContain("Agent 'order-holds' now runs version 3 (v1.0.0@9a1b2c3) on test.");
    expect(process.exitCode).toBe(0);
  });

  it("rollback to a version that does not exist names the versions command", async () => {
    requestFn.mockRejectedValue(refusal(404, "Agent 'order-holds' has no version 9", "version_not_found"));
    await run("rollback", "order-holds", "9");
    expect(stderr()).toContain("Agent 'order-holds' has no version 9. Run `ixora agents versions order-holds`");
    expect(process.exitCode).toBe(1);
  });

  it("rollback rejects a non-numeric version before any request", async () => {
    await expect(run("rollback", "order-holds", "v3")).rejects.toThrow("__exit__");
    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr()).toContain("Must be an integer.");
  });

  // ------------------------------------------------------------------ list

  it("list shows who each agent runs as for you, its model, approval mode and state, from one GET /agents:runtime; the description under -o wide", async () => {
    requestFn.mockImplementation(async (_method: string, path: string) => {
      if (path === "/agents:runtime?page=1&limit=20") {
        return [
          {
            ...RUNTIME,
            id: "order-holds",
            description: "Finds held orders.",
            runnable: true,
            approval: { mode: "bypass", rule: "override" },
            schedules: [{ id: "s1", name: "Nightly", cron: "0 2 * * *", enabled: true }],
          },
        ];
      }
      throw new Error(`unexpected ${path}`);
    });
    await run("list");

    const lines = screen();
    expect(lines[0]).toBe("ID  RUNS AS  MODEL  APPROVALS  STATE");
    expect(lines).toContain(
      "order-holds  shop: shop_ro, orders: shop_rw  anthropic:claude-sonnet-4-6  bypass  ready · override · 1 schedule",
    );
    expect(stdout()).not.toContain("Finds held orders.");
    expect(requestFn).toHaveBeenCalledTimes(1);
    expect(agentsListFn).not.toHaveBeenCalled();

    stdoutSpy.mockClear();
    await run("list", "-o", "wide");
    expect(screen()[0]).toBe("ID  RUNS AS  MODEL  APPROVALS  STATE  DESCRIPTION");
    expect(stdout()).toContain("Finds held orders.");
  });

  it("list falls back to GET /agents with no runtime view where the instance has no /agents:runtime", async () => {
    requestFn.mockImplementation(async (_method: string, path: string) => {
      if (path !== "/agents?page=1&limit=20") throw new APIError(404, "Not found");
      return [{ id: "plain", name: "Plain", description: "No runtime view.", model: { model: "gpt-4o" } }];
    });
    await run("list");

    expect(screen()).toContain("plain  -  gpt-4o  -  -");
  });

  it("list -o json is the /agents payload, with no runtime reads", async () => {
    requestFn.mockResolvedValue({
      data: [{ id: "order-holds", name: "Order holds" }],
      meta: { page: 2, limit: 1, total_pages: 3, total_count: 3, search_time_ms: 0 },
    });
    await run("list", "--limit", "1", "--page", "2", "-o", "json");

    expect(JSON.parse(stdout())).toEqual({
      data: [{ id: "order-holds", name: "Order holds" }],
      meta: { page: 2, limit: 1, total_pages: 3, total_count: 3 },
    });
    expect(requestFn.mock.calls.map((call) => call[1])).toEqual(["/agents?page=2&limit=1"]);
  });
});
