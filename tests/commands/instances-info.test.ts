import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `ixora instances info [id]`: the instance to show (the ID, --instance, a
// choice in a terminal, else an error), health first (unreachable skips the
// rest and exits 2), then every other section, each failing on its own into a
// short note. Admins see users; members see "admin only".

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/constants.js")>(
    "../../src/lib/constants.js",
  );
  const tmpDir = mkdtempSync(join(tmpdir(), "ixora-instances-info-"));
  return {
    ...actual,
    IXORA_DIR: tmpDir,
    ENV_FILE: join(tmpDir, ".env"),
    COMPOSE_FILE: join(tmpDir, "docker-compose.yml"),
    SYSTEMS_CONFIG: join(tmpDir, "ixora-systems.yaml"),
  };
});

const requestFn = vi.fn();
const agentsList = vi.fn();
const teamsList = vi.fn();
const workflowsList = vi.fn();
const schedulesList = vi.fn();
const selectFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    agents = { list: agentsList };
    teams = { list: teamsList };
    workflows = { list: workflowsList };
    schedules = { list: schedulesList };
  }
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
  class StubError extends Error {}
  return {
    AgentOSClient,
    APIError,
    NotFoundError: StubError,
    AuthenticationError: StubError,
    BadRequestError: StubError,
    ConflictError: StubError,
    InternalServerError: StubError,
    RateLimitError: StubError,
    RemoteServerUnavailableError: StubError,
    UnprocessableEntityError: StubError,
  };
});

vi.mock("@inquirer/prompts", async () => {
  const actual =
    await vi.importActual<typeof import("@inquirer/prompts")>("@inquirer/prompts");
  return { ...actual, select: selectFn };
});

const { APIError } = await import("@worksofadam/agentos-sdk");
const { SYSTEMS_CONFIG, ENV_FILE, CLI_NAME } = await import("../../src/lib/constants.js");
const { createProgram } = await import("../../src/cli.js");

const SYSTEMS = `systems:
  - id: dev
    name: 'Dev'
    kind: external
    url: 'https://dev.acme.example.com'
  - id: prod
    name: 'Prod'
    kind: external
    url: 'https://prod.acme.example.com'
`;
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

const ADMIN_ME = {
  user_id: "admin",
  name: "admin",
  kind: "user",
  role: "admin",
  scopes: ["agent_os:admin"],
  service_account: null,
  sign_in_key: null,
  default_connection: "alice@acme",
};
const MEMBER_ME = { ...ADMIN_ME, user_id: "alice", name: "alice", role: "member", scopes: [] };

/** Answers for each GET path; an Error is thrown instead of returned. */
function serve(overrides: Record<string, unknown> = {}): void {
  const routes: Record<string, unknown> = {
    "/auth/me": ADMIN_ME,
    "/models": [
      {
        model: "anthropic:claude-sonnet-4-6",
        provider: "anthropic",
        id: "claude-sonnet-4-6",
        source: "environment",
        provider_source: "environment",
        added_by: null,
        added_at: null,
        default: true,
      },
    ],
    "/models/default": { model: "anthropic:claude-sonnet-4-6", source: "environment" },
    "/model-providers": [
      { id: null, name: "anthropic", kind: "anthropic", source: "environment", active: true },
    ],
    "/auth/users": [
      { name: "admin", role: "admin", status: "active", service_accounts: 0 },
      { name: "alice", role: "member", status: "invited", service_accounts: 0 },
    ],
    "/connections": [
      {
        name: "alice@acme",
        host: "acme.example.com",
        port: 8076,
        user: "ALICE",
        is_default: true,
        options: { access: "read call" },
      },
    ],
    "/toolkits": [{ name: "web", scope: "builtin" }],
    "/auth/service-accounts?include_revoked=false": [
      { id: "1", name: "ci", revoked_at: null, expires_at: null, role: "member", clamped: false },
      { id: "2", name: "old", revoked_at: null, expires_at: 1, role: null, clamped: false },
    ],
    ...overrides,
  };
  requestFn.mockImplementation(async (_method: string, path: string) => {
    const answer = routes[path];
    if (answer instanceof Error) throw answer;
    if (answer === undefined) throw new APIError(404, "Not Found");
    return answer;
  });
  agentsList.mockResolvedValue([
    {
      id: "ibmi-agent",
      name: "IBM i Agent",
      description: "AGENT DESCRIPTION",
      model: { name: "Claude", model: "claude-sonnet-4-6", provider: "Anthropic" },
    },
  ]);
  teamsList.mockResolvedValue([
    { id: "ibmi-team", description: "TEAM DESCRIPTION", model: { model: "claude-sonnet-4-6" } },
  ]);
  workflowsList.mockResolvedValue([]);
  schedulesList.mockResolvedValue({ data: [], meta: { total_count: 3 } });
}

const fetchFn = vi.fn();

function serveHealth(): void {
  fetchFn.mockImplementation(async (url: string) => {
    if (url.endsWith("/health")) {
      return new Response(JSON.stringify({ status: "ok", instantiated_at: "2026-09-25T10:00:00Z" }));
    }
    if (url.endsWith("/info")) {
      return new Response(
        JSON.stringify({
          os_id: "x",
          os_version: "1.0.0",
          agno_version: "3.0.11",
          auth_mode: "jwt",
          mcp: { enabled: true, path: "/mcp" },
        }),
      );
    }
    return new Response("", { status: 404 });
  });
}

describe("instances info", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  const stdout = () => strip(outSpy.mock.calls.map((c) => String(c[0])).join(""));
  const errors = () => strip(errSpy.mock.calls.map((c) => String(c[0])).join("\n"));
  const json = () => JSON.parse(stdout()) as Record<string, unknown>;

  function setTTY(isTTY: boolean): void {
    for (const stream of [process.stdin, process.stderr]) {
      Object.defineProperty(stream, "isTTY", { value: isTTY ? true : undefined, configurable: true });
    }
  }

  async function run(...args: string[]): Promise<void> {
    try {
      await createProgram().parseAsync(["node", "ixora", ...args]);
    } catch (err) {
      if (!(err instanceof Error && err.message === "__exit__")) throw err;
    }
  }

  beforeEach(() => {
    vi.clearAllMocks();
    writeFileSync(SYSTEMS_CONFIG, SYSTEMS);
    writeFileSync(ENV_FILE, "");
    vi.stubGlobal("fetch", fetchFn);
    serve();
    serveHealth();
    outSpy = vi.spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setTTY(false);
  });

  describe("choosing the instance", () => {
    it.each([
      ["without a terminal", false, "table"],
      ["with -o json in a terminal", true, "json"],
    ])("requires the ID %s", async (_label, tty, output) => {
      setTTY(tty);

      await run("instances", "info", "-o", output);

      expect(selectFn).not.toHaveBeenCalled();
      expect(fetchFn).not.toHaveBeenCalled();
      expect(errors()).toBe(
        `Error: Give an instance ID, or run in a terminal to be asked (${CLI_NAME} instances list)`,
      );
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it("chooses among the configured instances in a terminal", async () => {
      setTTY(true);
      selectFn.mockResolvedValueOnce("prod");

      await run("instances", "info", "-o", "table");

      const [prompt] = selectFn.mock.calls[0] ?? [];
      expect(prompt.message).toBe("Instance");
      expect(prompt.choices.map((c: { value: string }) => c.value)).toEqual(["dev", "prod"]);
      expect(fetchFn).toHaveBeenCalledWith("https://prod.acme.example.com/health", expect.anything());
      expect(stdout()).toMatch(/ID\s+prod/);
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it("uses --instance without asking", async () => {
      setTTY(true);

      await run("-i", "dev", "instances", "info", "-o", "json");

      expect(selectFn).not.toHaveBeenCalled();
      expect((json().instance as { id: string }).id).toBe("dev");
    });

    it("rejects an unknown ID", async () => {
      await run("instances", "info", "nope", "-o", "json");

      expect(errors()).toBe("Error: Instance 'nope' not found. Configured: dev, prod");
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });

  it("-o json is one object with every section", async () => {
    await run("instances", "info", "dev", "-o", "json");

    const info = json();
    expect(Object.keys(info)).toEqual([
      "instance",
      "health",
      "cli_version",
      "server",
      "signed_in_as",
      "models",
      "providers",
      "users",
      "agents",
      "teams",
      "workflows",
      "connections",
      "toolkits",
      "schedules",
      "service_accounts",
    ]);
    expect(info.instance).toEqual({
      id: "dev",
      name: "Dev",
      kind: "external",
      url: "https://dev.acme.example.com",
      mcp_url: "https://dev.acme.example.com/mcp",
      ui_url: null,
    });
    expect(info.health).toMatchObject({ ok: true, reachable: true, status: "ok" });
    expect(info.server).toMatchObject({ os_version: "1.0.0", auth_mode: "jwt" });
    expect(info.signed_in_as).toMatchObject({ user_id: "admin", role: "admin", default_connection: "alice@acme" });
    expect(info.models).toMatchObject({ default: "anthropic:claude-sonnet-4-6", default_source: "environment" });
    expect(info.agents).toEqual([{ id: "ibmi-agent", model: "claude-sonnet-4-6" }]);
    expect(info.teams).toEqual([{ id: "ibmi-team", model: "claude-sonnet-4-6" }]);
    expect(info.workflows).toEqual([]);
    expect(info.connections).toEqual([
      { name: "alice@acme", host: "acme.example.com", port: 8076, user: "ALICE", default: true },
    ]);
    expect(info.toolkits).toEqual({ count: 1, by_scope: { builtin: 1 } });
    expect(info.schedules).toEqual({ count: 3 });
    expect(info.service_accounts).toEqual({ active: 1 });
    expect(stdout()).not.toContain("DESCRIPTION");
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("an admin sees the users; the table leaves out descriptions", async () => {
    await run("instances", "info", "dev", "-o", "table");

    const out = stdout();
    expect(out).toMatch(/USERS \(2\)/);
    expect(out).toMatch(/alice\s+member\s+invited/);
    expect(out).toMatch(/ibmi-agent\s+claude-sonnet-4-6/);
    expect(out).toContain("https://dev.acme.example.com/mcp");
    expect(out).toContain("agno_pat_");
    expect(out).not.toContain("DESCRIPTION");
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("a user who holds no role shows - in the users table and null in JSON", async () => {
    serve({ "/auth/users": [{ name: "devuser", role: null, status: "active", service_accounts: 0 }] });

    await run("instances", "info", "dev", "-o", "table");
    expect(stdout()).toMatch(/devuser\s+-\s+active/);

    outSpy.mockClear();
    await run("instances", "info", "dev", "-o", "json");
    expect(json().users).toEqual([{ name: "devuser", role: null, status: "active" }]);
  });

  it("a member gets an 'admin only' note for users and providers, not an error", async () => {
    const forbidden = () => new APIError(403, "Insufficient permissions");
    serve({ "/auth/me": MEMBER_ME, "/auth/users": forbidden(), "/model-providers": forbidden() });

    await run("instances", "info", "dev", "-o", "table");

    expect(stdout()).toMatch(/USERS\n\s+admin only/);
    expect(stdout()).toMatch(/PROVIDERS\n\s+admin only/);
    expect(stdout()).toMatch(/alice\s+\(member\)/);
    expect(exitSpy).not.toHaveBeenCalled();

    outSpy.mockClear();
    await run("instances", "info", "dev", "-o", "json");
    expect(json().users).toEqual({ error: "admin only" });
    expect(json().providers).toEqual({ error: "admin only" });
  });

  it("a failing section becomes a note; the rest still show", async () => {
    serve({
      "/toolkits": new APIError(404, "Not Found"),
      "/models": new APIError(0, "Request timed out after 15000ms"),
    });
    schedulesList.mockRejectedValue(new APIError(403, "Insufficient permissions"));

    await run("instances", "info", "dev", "-o", "json");

    const info = json();
    expect(info.toolkits).toEqual({ error: "not available on this server" });
    expect(info.models).toEqual({ error: "no answer within 15 s" });
    expect(info.schedules).toEqual({ error: "not permitted" });
    expect(info.agents).toEqual([{ id: "ibmi-agent", model: "claude-sonnet-4-6" }]);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("an unreachable instance shows the cause, skips the rest, and exits 2", async () => {
    const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:38000"), {
      code: "ECONNREFUSED",
    });
    fetchFn.mockRejectedValue(new TypeError("fetch failed", { cause }));

    await run("instances", "info", "dev", "-o", "table");

    expect(stdout()).toContain("unreachable  connect ECONNREFUSED 127.0.0.1:38000");
    expect(stdout()).not.toContain("SIGNED IN AS");
    expect(requestFn).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(2);

    outSpy.mockClear();
    await run("instances", "info", "dev", "-o", "json");
    const info = json();
    expect(info.health).toMatchObject({ ok: false, reachable: false, error: "connect ECONNREFUSED 127.0.0.1:38000" });
    expect(info.users).toEqual({ error: "skipped: instance unreachable" });
  });

  it("a stopped stack instance says how to start it and exits 2", async () => {
    writeFileSync(SYSTEMS_CONFIG, `systems:\n  - id: local\n    name: 'Local'\n    kind: stack\n`);

    await run("instances", "info", "local", "-o", "json");

    const info = json();
    expect(info.instance).toMatchObject({ id: "local", kind: "stack", url: expect.stringMatching(/^http:\/\/localhost:\d+$/) });
    expect(info.health).toMatchObject({
      reachable: false,
      error: `Instance 'local' is not running. Start it with: ${CLI_NAME} stack start local`,
    });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(2);
  });
});
