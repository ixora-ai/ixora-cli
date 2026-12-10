import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// `ixora status`: the server (GET /health, /info), who you are (GET /auth/me),
// each agent with who it runs as for you (GET /agents:runtime, one request),
// the instance's default approval mode (GET /approval-mode) and each agent's,
// and what needs attention. A section the caller may not read (403) is left out.

const requestFn = vi.fn();
const agentsListFn = vi.fn();
const teamsListFn = vi.fn();
const workflowsListFn = vi.fn();

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    agents = { list: agentsListFn };
    teams = { list: teamsListFn };
    workflows = { list: workflowsListFn };
  }
  class APIError extends Error {
    status: number;
    constructor(status: number, message = "") {
      super(message);
      this.status = status;
    }
  }
  class StubError extends Error {}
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

const SVC = "svc@acmedev";

/** An agent whose one source `system` runs on `connection`; with none it is not runnable. */
function runtime(id: string, connection: string | null, source = "manifest") {
  return {
    id,
    source,
    sources: connection
      ? [{ name: "system", type: "ibmi", connection: { id: "c1", name: connection, scope: "instance", owner: "admin" } }]
      : [],
    runnable: connection !== null,
    model: { id: "anthropic:claude-sonnet-4-6", rule: "default" },
    approval: { mode: "confirm", rule: "default" },
    schedules: [],
  };
}

function serve(
  me: Record<string, unknown>,
  runtimes: Record<string, unknown>,
  approval: Record<string, unknown> | null = { mode: "confirm", source: "builtin" },
  embedder: Record<string, unknown> | null = { model: "ollama:nomic-embed-text", dimensions: 768 },
): void {
  requestFn.mockImplementation(async (_method: string, path: string) => {
    if (path === "/auth/me") return me;
    if (path === "/approval-mode") {
      if (!approval) throw new APIError(403, "Forbidden");
      return approval;
    }
    if (path === "/models/embedder") {
      if (!embedder) throw new APIError(405, "Method Not Allowed");
      return embedder;
    }
    if (path === "/connections") return [];
    if (path === "/model-providers") throw new APIError(403, "Forbidden");
    if (path === "/agents:runtime") return Object.values(runtimes);
    throw new Error(`unexpected ${path}`);
  });
}

async function runStatus(format = "table"): Promise<string> {
  const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    await createProgram().parseAsync(["node", "ixora", "status", "-o", format, "--url", "http://test"]);
    return stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
  } finally {
    stdoutSpy.mockRestore();
  }
}

describe("status", () => {
  beforeEach(() => {
    resetClient();
    clearAgentOSContext();
    process.env.IXORA_NO_IDENTITY = "1";
    // The test server's /health and /info; anything else (the table
    // renderer loads its wasm with fetch) goes to the real fetch.
    const realFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === "http://test/health") {
          return new Response(JSON.stringify({ status: "ok", instantiated_at: new Date().toISOString() }));
        }
        if (url === "http://test/info") return new Response(JSON.stringify({ os_version: "1.2.3" }));
        return realFetch(input, init);
      }),
    );
    teamsListFn.mockResolvedValue([{ id: "ops-team" }]);
    workflowsListFn.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.IXORA_NO_IDENTITY;
    requestFn.mockReset();
  });

  it("shows the server, who you are, and each agent's connection, model and state", async () => {
    serve(
      { name: "devuser", kind: "user", role: "member" },
      { "ibmi-agent": runtime("ibmi-agent", SVC), "docs-agent": { ...runtime("docs-agent", null), runnable: true } },
    );
    const out = await runStatus();

    expect(out).toContain("1.2.3 · ok");
    expect(out).toMatch(/You\s+devuser \(member\)\n/);
    expect(out).not.toContain("default connection");
    expect(out).toMatch(/ibmi-agent\s+svc@acmedev\s+anthropic:claude-sonnet-4-6\s+confirm\s+ready/);
    expect(out).toContain("APPROVALS");
    expect(out).toContain("instance default confirm (nothing set; an agent's own setting wins)");
    expect(out).toMatch(/docs-agent\s+-\s+anthropic/);
    expect(out).toContain("ops-team");
    expect(out).toContain("Embedder ollama:nomic-embed-text (768 dimensions)");
    expect(out).toContain("Nothing needs attention.");
  });

  it("leaves out the embedder line on an older instance (405 on GET /models/embedder)", async () => {
    serve(
      { name: "devuser", kind: "user", role: "member" },
      { "ibmi-agent": runtime("ibmi-agent", SVC) },
      undefined,
      null,
    );
    const out = await runStatus();

    expect(out).not.toContain("Embedder");
    expect(out).toContain("ibmi-agent");
  });

  it("names what needs attention with the command that fixes it", async () => {
    serve(
      { name: "devuser", kind: "user", role: "member" },
      {
        "order-holds": runtime("order-holds", null),
        "order-desk": runtime("order-desk", null),
        "jobs": runtime("jobs", null, "code"),
        "helper": runtime("helper", null, "stored"),
      },
    );
    const out = await runStatus();

    expect(out).toContain("NEEDS ATTENTION (3)");
    expect(out).toContain(
      "order-holds, order-desk  not runnable: its manifest needs an apply, or a source's connection is gone or its owner disabled",
    );
    expect(out).toContain("→ ixora agents apply <manifest> --connection <source>=<name>");
    expect(out).toContain("jobs  not runnable: the built-in agent ibmi-agent is not applied");
    expect(out).toContain("→ an admin applies it from the Ixora repository: ixora agents apply examples/ibmi-agents/ibmi-agent --connection system=<connection>");
    expect(out).toContain("helper  not runnable: it uses IBM i tools without a sources: block");
    expect(out).not.toMatch(/agents bind|connections default/);
  });

  it("reports an instance that is not answering as that, not as the first read that failed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
    }));
    requestFn.mockRejectedValue(new TypeError("fetch failed"));
    teamsListFn.mockRejectedValue(new TypeError("fetch failed"));
    workflowsListFn.mockRejectedValue(new TypeError("fetch failed"));
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
    try {
      await expect(runStatus()).rejects.toThrow("__exit__");
      expect(exitSpy).toHaveBeenCalledWith(2);
      expect(stderrSpy.mock.calls.map((c) => String(c[0])).join("")).toContain("is not answering: connect ECONNREFUSED");
    } finally {
      stderrSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  it("emits the summary as JSON, without the 403'd providers", async () => {
    serve(
      { name: "devuser", kind: "user", role: "member", scopes: ["x"] },
      { "ibmi-agent": runtime("ibmi-agent", SVC), "docs-agent": runtime("docs-agent", SVC) },
    );
    const json = JSON.parse(await runStatus("json"));

    expect(json.server).toMatchObject({ status: "ok", version: "1.2.3" });
    expect(json.you).toEqual({ name: "devuser", kind: "user", role: "member" });
    expect(json.agents[0]).toMatchObject({ id: "ibmi-agent", runs_as: "svc@acmedev", runnable: true });
    expect(json.teams).toEqual(["ops-team"]);
    expect(json.attention).toEqual([]);
    expect(json.approval_default).toEqual({ mode: "confirm", source: "builtin" });
    expect(json.embedder).toEqual({ model: "ollama:nomic-embed-text", dimensions: 768 });
    expect(json.agents[0].approval).toBe("confirm");
  });

  it("shows each agent's approval mode and the instance default", async () => {
    serve(
      { name: "admin", kind: "user", role: "admin" },
      {
        "ibmi-agent": { ...runtime("ibmi-agent", SVC), approval: { mode: "bypass", rule: "override" } },
        "docs-agent": runtime("docs-agent", SVC),
      },
      { mode: "confirm", source: "api" },
    );
    const out = await runStatus();

    expect(out).toContain("instance default confirm (set by an admin; an agent's own setting wins)");
    expect(out).toMatch(/ibmi-agent\s+.*\s+bypass\s+ready/);
    expect(out).toMatch(/docs-agent\s+.*\s+confirm\s+ready/);
  });

  it("leaves out the default approval line when your role may not read it", async () => {
    serve(
      { name: "devuser", kind: "user", role: "member" },
      { "ibmi-agent": runtime("ibmi-agent", SVC) },
      null,
    );
    const out = await runStatus();

    expect(out).not.toContain("instance default");
    expect(out).toContain("ibmi-agent");
  });
});
