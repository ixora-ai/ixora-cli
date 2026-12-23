import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `ixora mcp add` mints a role-bound service account through
// POST /auth/service-accounts and prints the client's configuration, with the
// token inline, on stdout; everything else goes to stderr. These tests cover
// each client's output byte for byte, where the server key comes from, the
// default account name, the role rules (picker, privileged confirmation, no
// admin tokens), the mint refusals, and `-o json`.

const requestFn = vi.fn();
const checkboxFn = vi.fn();
const confirmFn = vi.fn();
const inputFn = vi.fn();
const selectFn = vi.fn();
const fetchFn = vi.fn();

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
  }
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

vi.mock("@inquirer/prompts", () => ({
  checkbox: checkboxFn,
  confirm: confirmFn,
  password: vi.fn(),
  input: inputFn,
  select: selectFn,
}));

const { APIError } = await import("@ibm/agentos-sdk");
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");
const { CLI_NAME } = await import("../../src/lib/constants.js");

const BASE = ["--url", "http://test"];
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

const TOKEN = "agno_pat_5vNq3XkR9tLm2WcY7bP0dJ4hF8sA1gE6uZ3iO5nK7qT";

const role = (overrides: Record<string, unknown>) => ({
  name: "ops",
  description: null,
  builtin: false,
  locked: false,
  default: false,
  privileged: false,
  scopes: ["agents:read", "agents:run"],
  users: null,
  service_accounts: null,
  grantable: true,
  ...overrides,
});

const ADMIN = role({
  name: "admin",
  description: "Administers the instance: every scope.",
  builtin: true,
  locked: true,
  privileged: true,
  scopes: ["agent_os:admin"],
});
const MEMBER = role({
  name: "member",
  description: "Builds and runs agents on their own connections.",
  builtin: true,
  default: true,
  privileged: true,
  scopes: ["agents:delete", "agents:read", "agents:run", "agents:write"],
});
const OPS = role({});
/** A role the caller cannot give out. */
const AUDITOR = role({ name: "auditor", scopes: ["sessions:read"], grantable: false });

function created(name: string, roleName: string, overrides: Record<string, unknown> = {}) {
  return {
    id: "3f0c2b1e-8a4d-4c7e-9b1f-2d6e0a7c5b90",
    name,
    principal: `sa:${name}`,
    user_id: "devuser",
    token_prefix: "agno_pat_5vNq3Xk",
    scopes: [{ raw: "agents:read" }, { raw: "agents:run" }],
    created_at: 1790172600,
    expires_at: 1792764600,
    last_used_at: null,
    revoked_at: null,
    created_by: "devuser",
    role: roleName,
    clamped: false,
    token: TOKEN,
    ...overrides,
  };
}

const refusal = (status: number, errorId: string, detail: string) =>
  new APIError(status, detail, undefined, undefined, { errorId });

/** A select answer: the choice whose label starts with `label`. */
const choose =
  (label: string) =>
  async ({ choices }: { choices: Array<{ name: string; value: unknown }> }) =>
    choices.find((c) => strip(c.name).split(" ")[0] === label)?.value;
/** The labels a select call offered, and whether each was enabled. */
const offered = (call = 0) =>
  (selectFn.mock.calls[call]?.[0].choices as Array<{ name: string; disabled?: unknown }>).map((c) => ({
    name: strip(c.name),
    disabled: c.disabled || false,
  }));

const TRAILER = (name: string, roleName: string) =>
  `The account runs as sa:${name}, role ${roleName}; an agent it runs uses the agent's own connections. Rotate: \`${CLI_NAME} sa rotate ${name}\`. Revoke: \`${CLI_NAME} sa revoke ${name}\`.\n`;

describe("mcp add", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let ttyDesc: PropertyDescriptor | undefined;
  let errTtyDesc: PropertyDescriptor | undefined;

  const stdout = () => strip(outSpy.mock.calls.map((c) => String(c[0])).join(""));
  const stderr = () => strip(errSpy.mock.calls.map((c) => String(c[0])).join(""));
  const requests = (method: string) => requestFn.mock.calls.filter((c) => c[0] === method);
  const mintBody = () => requests("POST")[0]?.[2]?.body;

  async function run(...args: string[]): Promise<void> {
    const program = createProgram();
    program.exitOverride();
    try {
      await program.parseAsync(["node", "ixora", ...args, ...BASE]);
    } catch (err) {
      if (!(err instanceof Error && err.message === "__exit__")) throw err;
    }
  }

  /** A terminal on stdin and on stderr, where prompts draw; no identity line on exit. */
  function setTTY(value: boolean): void {
    Object.defineProperty(process.stdin, "isTTY", { value, configurable: true });
    Object.defineProperty(process.stderr, "isTTY", { value, configurable: true });
    if (value) process.env.IXORA_NO_IDENTITY = "1";
  }

  /** Answer requests by method and path, from `routes` keyed `METHOD /path`; an Error is thrown. */
  function serve(routes: Record<string, unknown>): void {
    requestFn.mockImplementation(async (method: string, path: string) => {
      const key = `${method} ${path}`;
      if (!(key in routes)) throw new Error(`unrouted ${key}`);
      const answer = routes[key];
      if (answer instanceof Error) throw answer;
      return answer;
    });
  }

  /** The routes a plain `mcp add --role ops` uses. */
  const mintOps = (name = "mcp-claude-code-devuser") => ({
    "GET /auth/roles/ops": OPS,
    "GET /auth/me": { name: "devuser", scopes: [] },
    "POST /auth/service-accounts": created(name, "ops"),
  });

  /** The server card answers with `title`, or fails. */
  function card(title: unknown): void {
    fetchFn.mockResolvedValue({ ok: true, json: async () => ({ title }) });
  }
  /** The reads of the server card: the CLI's background `/info` version check shares the stubbed fetch. */
  const cardReads = () => fetchFn.mock.calls.filter((c) => String(c[0]).endsWith("/mcp/server-card"));

  beforeEach(() => {
    vi.clearAllMocks();
    requestFn.mockReset();
    fetchFn.mockReset();
    card("ixora");
    vi.stubGlobal("fetch", fetchFn);
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    ttyDesc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    errTtyDesc = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
    setTTY(false);
    outSpy = vi.spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    errSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    if (ttyDesc) Object.defineProperty(process.stdin, "isTTY", ttyDesc);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
    if (errTtyDesc) Object.defineProperty(process.stderr, "isTTY", errTtyDesc);
    else delete (process.stderr as { isTTY?: boolean }).isTTY;
    delete process.env.IXORA_NO_IDENTITY;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  describe("client formats", () => {
    const URL = "http://test/mcp";

    it("claude-code prints the claude mcp add command", async () => {
      serve(mintOps());

      await run("mcp", "add", "claude-code", "--role", "ops");

      expect(stdout()).toBe(
        `claude mcp add --transport http ixora ${URL} --header "Authorization: Bearer ${TOKEN}"\n`,
      );
    });

    it("bob prints the mcpServers entry of a .bob/mcp.json file", async () => {
      serve(mintOps("mcp-bob-devuser"));

      await run("mcp", "add", "bob", "--role", "ops");

      expect(stdout()).toBe(
        [
          "{",
          '  "mcpServers": {',
          '    "ixora": {',
          '      "type": "http",',
          `      "url": "${URL}",`,
          '      "headers": {',
          `        "Authorization": "Bearer ${TOKEN}"`,
          "      }",
          "    }",
          "  }",
          "}",
          "",
        ].join("\n"),
      );
    });

    it("langflow prints the mcpServers entry without a type", async () => {
      serve(mintOps("mcp-langflow-devuser"));

      await run("mcp", "add", "langflow", "--role", "ops");

      expect(stdout()).toBe(
        [
          "{",
          '  "mcpServers": {',
          '    "ixora": {',
          `      "url": "${URL}",`,
          '      "headers": {',
          `        "Authorization": "Bearer ${TOKEN}"`,
          "      }",
          "    }",
          "  }",
          "}",
          "",
        ].join("\n"),
      );
    });

    it("generic prints the URL, transport and header", async () => {
      serve(mintOps("mcp-generic-devuser"));

      await run("mcp", "add", "generic", "--role", "ops");

      expect(stdout()).toBe(
        [`URL: ${URL}`, "Transport: streamable HTTP", `Header: Authorization: Bearer ${TOKEN}`, ""].join("\n"),
      );
    });

    it("an unknown client is refused before any request", async () => {
      await run("mcp", "add", "cursor", "--role", "ops");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toMatch(/^Error: command-argument value 'cursor' is invalid for argument 'client'/m);
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it("the token is on stdout only", async () => {
      serve(mintOps());

      await run("mcp", "add", "claude-code", "--role", "ops");

      expect(stdout()).toContain(TOKEN);
      expect(stderr()).not.toContain(TOKEN);
    });

    it("quotes a server key or URL a shell would split, in the claude-code command only", async () => {
      serve(mintOps());
      await run("mcp", "add", "claude-code", "--role", "ops", "--server", "My Ixora");
      expect(stdout()).toContain("claude mcp add --transport http 'My Ixora' http://test/mcp --header");

      outSpy.mockClear();
      serve(mintOps("mcp-bob-devuser"));
      await run("mcp", "add", "bob", "--role", "ops", "--server", "My Ixora");
      expect(Object.keys(JSON.parse(stdout()).mcpServers)).toEqual(["My Ixora"]);
    });
  });

  describe("stderr", () => {
    it("says what was minted, where the config goes and that the token is shown once, then how to rotate and revoke", async () => {
      serve(mintOps());

      await run("mcp", "add", "claude-code", "--role", "ops");

      expect(stderr()).toBe(
        [
          "Success: Created service account mcp-claude-code-devuser (role ops, 2 scopes), expires 2026-10-23 14:10 UTC.",
          "The configuration below holds its token, shown once.",
          "Run the command to add the server to Claude Code.",
          TRAILER("mcp-claude-code-devuser", "ops"),
        ].join("\n"),
      );
    });

    it("bob says to merge the server into .bob/mcp.json, not replace it", async () => {
      serve(mintOps("mcp-bob-devuser"));

      await run("mcp", "add", "bob", "--role", "ops");

      expect(stderr()).toContain(
        "Merge this server into .bob/mcp.json under mcpServers. Do not replace the file: other servers live there.\n",
      );
    });

    it("langflow warns about its 30 s tool timeout", async () => {
      serve(mintOps("mcp-langflow-devuser"));

      await run("mcp", "add", "langflow", "--role", "ops");

      expect(stderr()).toContain(
        "Langflow times a tool call out after 30 s: leave background on in run_agent and run_team, and read a longer run with get_run.\n",
      );
    });

    it("a never-expiring account says so", async () => {
      serve({ ...mintOps(), "POST /auth/service-accounts": created("mcp-claude-code-devuser", "ops", { expires_at: null }) });

      await run("mcp", "add", "claude-code", "--role", "ops", "--never-expires");

      expect(stderr()).toContain("(role ops, 2 scopes), never expires.");
    });
  });

  describe("server key and URL", () => {
    it("uses the title of the server card, read without a credential", async () => {
      card("ixora-acme");
      serve(mintOps());

      await run("mcp", "add", "claude-code", "--role", "ops");

      expect(cardReads()).toHaveLength(1);
      expect(cardReads()[0]?.[0]).toBe("http://test/mcp/server-card");
      expect(cardReads()[0]?.[1]).not.toHaveProperty("headers");
      expect(stdout()).toContain("claude mcp add --transport http ixora-acme http://test/mcp");
    });

    it("--server overrides it and skips the card", async () => {
      serve(mintOps());

      await run("mcp", "add", "claude-code", "--role", "ops", "--server", "plant-floor");

      expect(cardReads()).toHaveLength(0);
      expect(stdout()).toContain("claude mcp add --transport http plant-floor http://test/mcp");
    });

    it.each([
      ["the card cannot be reached", () => fetchFn.mockRejectedValue(new TypeError("fetch failed"))],
      ["the card is not served", () => fetchFn.mockResolvedValue({ ok: false, json: async () => ({}) })],
      ["the card has no title", () => card(undefined)],
      ["the card's title is blank", () => card("  ")],
      ["the card is not JSON", () => fetchFn.mockResolvedValue({ ok: true, json: async () => Promise.reject(new SyntaxError("x")) })],
    ])("falls back to ixora when %s", async (_why, arrange) => {
      arrange();
      serve(mintOps());

      await run("mcp", "add", "claude-code", "--role", "ops");

      expect(stdout()).toContain("claude mcp add --transport http ixora http://test/mcp");
      expect(process.exitCode).toBe(0);
    });

    it("builds the URL from the instance base URL without a doubled slash", async () => {
      serve(mintOps());
      const program = createProgram();
      program.exitOverride();

      await program.parseAsync(["node", "ixora", "mcp", "add", "generic", "--role", "ops", "--url", "http://test/"]);

      expect(stdout()).toContain("URL: http://test/mcp\n");
      expect(cardReads()[0]?.[0]).toBe("http://test/mcp/server-card");
    });

    it("reads the card before it mints, so a printed token cannot be lost to a slow card", async () => {
      const order: string[] = [];
      fetchFn.mockImplementation(async (url: string) => {
        if (url.endsWith("/mcp/server-card")) order.push("card");
        return { ok: true, json: async () => ({ title: "ixora" }) };
      });
      requestFn.mockImplementation(async (method: string, path: string) => {
        if (method === "POST") order.push("mint");
        return { "GET /auth/roles/ops": OPS, "GET /auth/me": { name: "devuser" }, "POST /auth/service-accounts": created("x", "ops") }[
          `${method} ${path}`
        ];
      });

      await run("mcp", "add", "claude-code", "--role", "ops");

      expect(order).toEqual(["card", "mint"]);
    });
  });

  describe("the account", () => {
    it("is named mcp-<client>-<user>, from the signed-in user", async () => {
      serve(mintOps());

      await run("mcp", "add", "claude-code", "--role", "ops");

      expect(mintBody()).toEqual({ name: "mcp-claude-code-devuser", role: "ops" });
    });

    it("replaces . in the user name with - and cuts the name to 63 characters", async () => {
      const longUser = `first.${"x".repeat(80)}`;
      serve({
        ...mintOps(),
        "GET /auth/me": { name: longUser, scopes: [] },
      });

      await run("mcp", "add", "langflow", "--role", "ops");

      const name = (mintBody() as { name: string }).name;
      expect(name).toHaveLength(63);
      expect(name.startsWith("mcp-langflow-first-xxx")).toBe(true);
      expect(name).toMatch(/^[a-z0-9][a-z0-9_-]{0,62}$/);

      requestFn.mockClear();
      serve({ ...mintOps(), "GET /auth/me": { name: "dev.user", scopes: [] } });
      await run("mcp", "add", "bob", "--role", "ops");
      expect((mintBody() as { name: string }).name).toBe("mcp-bob-dev-user");
    });

    it("--name is used as given and /auth/me is not read", async () => {
      serve(mintOps("plant-floor"));

      await run("mcp", "add", "generic", "--role", "ops", "--name", "plant-floor");

      expect(mintBody()).toEqual({ name: "plant-floor", role: "ops" });
      expect(requestFn.mock.calls.map((c) => `${c[0]} ${c[1]}`)).not.toContain("GET /auth/me");
    });

    it("a --name that is not a slug is refused before any request", async () => {
      await run("mcp", "add", "generic", "--role", "ops", "--name", "Plant Floor");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toMatch(/^Error: .*--name <account>/m);
    });

    it("--expires-in-days and --never-expires go in the body, and conflict", async () => {
      serve(mintOps());
      await run("mcp", "add", "claude-code", "--role", "ops", "--expires-in-days", "30");
      expect(mintBody()).toEqual({ name: "mcp-claude-code-devuser", role: "ops", expires_in_days: 30 });

      requestFn.mockClear();
      serve(mintOps());
      await run("mcp", "add", "claude-code", "--role", "ops", "--never-expires");
      expect(mintBody()).toEqual({ name: "mcp-claude-code-devuser", role: "ops", never_expires: true });

      requestFn.mockClear();
      await run("mcp", "add", "claude-code", "--role", "ops", "--never-expires", "--expires-in-days", "30");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toMatch(/cannot be used with/);
    });
  });

  describe("role", () => {
    it("without --role off a terminal says to pass one, before any request", async () => {
      await run("mcp", "add", "claude-code");

      expect(requestFn).not.toHaveBeenCalled();
      expect(cardReads()).toHaveLength(0);
      expect(stderr()).toBe(`Error: Pass --role <role>. List roles with \`${CLI_NAME} roles list\`.\n`);
      expect(process.exitCode).toBe(1);
    });

    it("in a terminal picks among the grantable roles, default first, with scope counts and a privileged mark", async () => {
      setTTY(true);
      selectFn.mockImplementation(choose("ops"));
      serve({ ...mintOps(), "GET /auth/roles": [OPS, AUDITOR, ADMIN, MEMBER] });

      await run("mcp", "add", "claude-code", "-o", "table");

      expect(offered()).toEqual([
        { name: "member  4 scopes, privileged", disabled: false },
        { name: "ops  2 scopes", disabled: false },
        { name: "admin  1 scope, privileged", disabled: "admin token" },
      ]);
      expect(selectFn.mock.calls[0]?.[0].default.name).toBe("member");
      expect(mintBody()).toEqual({ name: "mcp-claude-code-devuser", role: "ops" });
      expect(requests("GET").map((c) => c[1])).not.toContain("/auth/roles/ops");
    });

    it("in a terminal with only the admin role grantable says nothing can be picked", async () => {
      setTTY(true);
      serve({ "GET /auth/roles": [ADMIN] });

      await run("mcp", "add", "claude-code", "-o", "table");

      expect(selectFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("No role on test is within yours.");
      expect(requests("POST")).toHaveLength(0);
    });

    it("never mints an admin token", async () => {
      serve({ "GET /auth/roles/admin": ADMIN });

      await run("mcp", "add", "claude-code", "--role", "admin");

      expect(requests("POST")).toHaveLength(0);
      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(cardReads()).toHaveLength(0);
      expect(stderr()).toBe(
        `Error: \`${CLI_NAME} mcp add\` does not mint admin tokens: the client config would hold a standing admin credential. Pick another role, or mint one yourself with \`${CLI_NAME} sa create\`.\n`,
      );
      expect(process.exitCode).toBe(1);
      expect(stdout()).toBe("");
    });

    it("refuses any role that holds the admin scope, whatever its name", async () => {
      serve({ "GET /auth/roles/root": role({ name: "root", scopes: ["agents:run", "agent_os:admin"] }) });

      await run("mcp", "add", "claude-code", "--role", "root");

      expect(requests("POST")).toHaveLength(0);
      expect(stderr()).toContain("does not mint admin tokens");
    });

    it("an unknown role prints the server's refusal and mints nothing", async () => {
      serve({ "GET /auth/roles/nope": refusal(404, "role_not_found", "No role 'nope'. List roles with `ixora roles list`.") });

      await run("mcp", "add", "claude-code", "--role", "nope");

      expect(stderr()).toBe("Error: No role 'nope'. List roles with `ixora roles list`. (404 role_not_found)\n");
      expect(requests("POST")).toHaveLength(0);
    });
  });

  describe("privileged roles", () => {
    const mintMember = (extra: Record<string, unknown> = {}) => ({
      "GET /auth/roles/member": MEMBER,
      "GET /auth/me": { name: "devuser", scopes: [] },
      "POST /auth/service-accounts": created("mcp-claude-code-devuser", "member"),
      ...extra,
    });

    it("in a terminal asks before granting write or delete scopes; yes sends allow_privileged", async () => {
      setTTY(true);
      confirmFn.mockResolvedValue(true);
      serve(mintMember());

      await run("mcp", "add", "claude-code", "--role", "member", "-o", "table");

      expect(confirmFn.mock.calls[0]?.[0].message).toBe(
        "Role member grants write or delete scopes (2). Grant them to mcp-claude-code-devuser?",
      );
      expect(mintBody()).toEqual({ name: "mcp-claude-code-devuser", role: "member", allow_privileged: true });
    });

    it("no leaves nothing minted and prints nothing on stdout", async () => {
      setTTY(true);
      confirmFn.mockResolvedValue(false);
      serve(mintMember());

      await run("mcp", "add", "claude-code", "--role", "member", "-o", "table");

      expect(requests("POST")).toHaveLength(0);
      expect(stdout()).toBe("");
      expect(stderr()).toBe("Nothing changed.\n");
      expect(process.exitCode).toBe(0);
    });

    it("--allow-privileged skips the question", async () => {
      setTTY(true);
      serve(mintMember());

      await run("mcp", "add", "claude-code", "--role", "member", "--allow-privileged", "-o", "table");

      expect(confirmFn).not.toHaveBeenCalled();
      expect(mintBody()).toEqual({ name: "mcp-claude-code-devuser", role: "member", allow_privileged: true });
    });

    it("off a terminal sends the request and prints the server's refusal with the flag that allows it", async () => {
      const detail =
        "Role 'member' grants privileged scope(s): agents:delete, agents:write. Pass allow_privileged (`--allow-privileged`).";
      serve(mintMember({ "POST /auth/service-accounts": refusal(400, "privileged_scopes", detail) }));

      await run("mcp", "add", "claude-code", "--role", "member");

      expect(confirmFn).not.toHaveBeenCalled();
      expect(mintBody()).toEqual({ name: "mcp-claude-code-devuser", role: "member" });
      expect(stderr()).toBe(`Error: ${detail} (400 privileged_scopes)\n  Re-run with --allow-privileged.\n`);
      expect(process.exitCode).toBe(1);
      expect(stdout()).toBe("");
    });

    it("a role without privileged scopes is never asked about", async () => {
      setTTY(true);
      serve(mintOps());

      await run("mcp", "add", "claude-code", "--role", "ops", "-o", "table");

      expect(confirmFn).not.toHaveBeenCalled();
    });
  });

  describe("mint refusals", () => {
    it("service_account_exists points to sa rotate or --name", async () => {
      serve({ ...mintOps(), "POST /auth/service-accounts": refusal(409, "service_account_exists", "An active service account named 'x' exists.") });

      await run("mcp", "add", "claude-code", "--role", "ops");

      expect(stderr()).toBe(
        `Error: mcp-claude-code-devuser exists. Rotate its token with \`${CLI_NAME} sa rotate mcp-claude-code-devuser\` (the old token stops working), or pass --name.\n`,
      );
      expect(process.exitCode).toBe(1);
      expect(stdout()).toBe("");
    });

    it("service_account_name_taken points to --name", async () => {
      serve({ ...mintOps(), "POST /auth/service-accounts": refusal(409, "service_account_name_taken", "The name belongs to another user.") });

      await run("mcp", "add", "claude-code", "--role", "ops", "--name", "shared-bot");

      expect(stderr()).toBe("Error: shared-bot belongs to another user. Pass --name <account>.\n");
      expect(process.exitCode).toBe(1);
    });

    it.each([
      [403, "role_exceeds_owner", "Role 'ops' grants scopes devuser's role does not: agents:run."],
      [403, "people_only", "Only people mint service accounts."],
      [403, "service_account_lifetime", "A member's service account expires within 90 days."],
    ])("prints the %i %s refusal with its status and id", async (status, errorId, detail) => {
      serve({ ...mintOps(), "POST /auth/service-accounts": refusal(status, errorId, detail) });

      await run("mcp", "add", "claude-code", "--role", "ops");

      expect(stderr()).toBe(`Error: ${detail} (${status} ${errorId})\n`);
      expect(process.exitCode).toBe(1);
      expect(stdout()).toBe("");
    });
  });

  describe("-o json", () => {
    it("prints one object with the account, the token and the config text, and nothing on stderr", async () => {
      serve(mintOps("mcp-bob-devuser"));

      await run("mcp", "add", "bob", "--role", "ops", "-o", "json");

      const { token, ...account } = created("mcp-bob-devuser", "ops");
      const printed = JSON.parse(stdout());
      expect(printed).toEqual({
        client: "bob",
        server: "ixora",
        url: "http://test/mcp",
        service_account: account,
        token,
        config: JSON.stringify(
          { mcpServers: { ixora: { type: "http", url: "http://test/mcp", headers: { Authorization: `Bearer ${TOKEN}` } } } },
          null,
          2,
        ),
      });
      expect(printed.service_account).not.toHaveProperty("token");
      expect(stderr()).toBe("");
    });

    it("--json works the same", async () => {
      serve(mintOps());

      await run("mcp", "add", "generic", "--role", "ops", "--json");

      expect(Object.keys(JSON.parse(stdout()))).toEqual(["client", "server", "url", "service_account", "token", "config"]);
    });

    it("a pipe alone keeps the configuration as text, so `mcp add … | pbcopy` copies it", async () => {
      serve(mintOps());

      await run("mcp", "add", "claude-code", "--role", "ops");

      expect(stdout().startsWith("claude mcp add ")).toBe(true);
    });
  });
});
