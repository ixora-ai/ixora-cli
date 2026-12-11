import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `ixora service-accounts` (alias `sa`) drives ixora's /auth/service-accounts
// (mint, list, role) and agno's DELETE /service-accounts/{id} (revoke) through
// client.request: the create and role bodies, the role picker and its
// privileged confirmation in a terminal, the refusals (privileged_scopes with
// the flag that allows it), the list's ROLE and SCOPES columns, and rotate's
// checks before it revokes.

const requestFn = vi.fn();
const checkboxFn = vi.fn();
const confirmFn = vi.fn();
const inputFn = vi.fn();
const selectFn = vi.fn();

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

const role = (overrides: Record<string, unknown>) => ({
  name: "ops",
  description: null,
  builtin: false,
  locked: false,
  default: false,
  privileged: false,
  scopes: ["agents:read", "agents:run", "connections:read"],
  users: null,
  service_accounts: null,
  grantable: true,
  ...overrides,
});

/** What a member sees: admin (not grantable), member (the default; two privileged scopes), ops. */
const ADMIN = role({
  name: "admin",
  description: "Administers the instance: every scope.",
  builtin: true,
  locked: true,
  privileged: true,
  scopes: ["agent_os:admin"],
  grantable: false,
});
const MEMBER = role({
  name: "member",
  description: "Builds and runs agents on their own connections.",
  builtin: true,
  default: true,
  privileged: true,
  scopes: ["agents:delete", "agents:read", "agents:run", "agents:write", "sessions:read"],
});
const OPS = role({});
const ROLES = [ADMIN, MEMBER, OPS];

const CREATED = {
  id: "3f0c2b1e-8a4d-4c7e-9b1f-2d6e0a7c5b90",
  name: "ci-nightly",
  principal: "sa:ci-nightly",
  user_id: "devuser",
  token_prefix: "agno_pat_5vNq3Xk",
  scopes: [{ raw: "agents:read" }, { raw: "agents:run" }, { raw: "connections:read" }],
  created_at: 1790172600,
  expires_at: 1792764600,
  last_used_at: null,
  revoked_at: null,
  created_by: "devuser",
  role: "ops",
  clamped: false,
  token: "agno_pat_5vNq3XkR9tLm2WcY7bP0dJ4hF8sA1gE6uZ3iO5nK7qT",
};

function account(overrides: Record<string, unknown>): Record<string, unknown> {
  const { token: _token, ...row } = CREATED;
  return { ...row, ...overrides };
}

/** devuser's active ci-nightly, admin's never-expiring deploy-bot, and devuser's expired old-bot. */
const ACCOUNTS = [
  account({}),
  account({ id: "1a7f", name: "deploy-bot", principal: "sa:deploy-bot", user_id: "admin", expires_at: null }),
  account({ id: "9e2d", name: "old-bot", principal: "sa:old-bot", expires_at: 1700000000 }),
];

/** The instance's own scheduler account: no owner, marked system, holding the scheduler role. */
const SCHEDULER = account({
  id: "7b4e",
  name: "scheduler-worker",
  principal: "sa:scheduler-worker",
  user_id: null,
  expires_at: null,
  role: "scheduler",
  system: true,
});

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
    enabled: !c.disabled,
  }));

describe("service-accounts commands", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let ttyDesc: PropertyDescriptor | undefined;
  let errTtyDesc: PropertyDescriptor | undefined;

  const stdout = () => strip(outSpy.mock.calls.map((c) => String(c[0])).join(""));
  const stderr = () => strip(errSpy.mock.calls.map((c) => String(c[0])).join(""));
  const requests = (method: string) => requestFn.mock.calls.filter((c) => c[0] === method);
  const body = (method: string) => requests(method)[0]?.[2]?.body;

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

  beforeEach(() => {
    vi.clearAllMocks();
    requestFn.mockReset();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    // The fixture's dates are fixed, so pin the clock inside its 30-day life (expires 2026-10-23).
    vi.setSystemTime(new Date("2026-09-23T16:10:00Z"));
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
    vi.useRealTimers();
    if (ttyDesc) Object.defineProperty(process.stdin, "isTTY", ttyDesc);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
    if (errTtyDesc) Object.defineProperty(process.stderr, "isTTY", errTtyDesc);
    else delete (process.stderr as { isTTY?: boolean }).isTTY;
    delete process.env.IXORA_NO_IDENTITY;
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  describe("removed surface", () => {
    it("sa scopes is gone: roles scopes replaces it", async () => {
      await run("sa", "scopes");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toMatch(/^Error: unknown command 'scopes'/m);
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it.each([["--scope", "agents:run"], ["--yes"]])("sa create %s is an unknown option", async (...flag) => {
      await run("sa", "create", "ci-nightly", "--role", "ops", ...flag);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toMatch(new RegExp(`^Error: unknown option '${flag[0]}'`, "m"));
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });

  describe("create", () => {
    it("POSTs the name, role and lifetime, and prints the token once on stdout", async () => {
      serve({ "POST /auth/service-accounts": CREATED });

      await run("service-accounts", "create", "ci-nightly", "--role", "ops", "--expires-in-days", "30", "-o", "table");

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(body("POST")).toEqual({ name: "ci-nightly", role: "ops", expires_in_days: 30 });
      expect(stdout()).toBe(`  ${CREATED.token}\n`);
      expect(stderr()).toBe(
        [
          "Success: Created service account ci-nightly (principal sa:ci-nightly, owner devuser), expires 2026-10-23 14:10 UTC.",
          "Token (shown once; put it in your CI secret store now):",
          "Role: ops (3 scopes)",
          "Runs as sa:ci-nightly. IBM i tools use devuser's connections: the agent's bindings, or devuser's",
          "default connection for agents devuser applied.",
          "",
        ].join("\n"),
      );
    });

    it("--allow-privileged and --never-expires go in the body", async () => {
      serve({ "POST /auth/service-accounts": { ...CREATED, role: "member", expires_at: null } });

      await run("sa", "create", "ci-bind", "--role", "member", "--allow-privileged", "--never-expires", "-o", "json");

      expect(body("POST")).toEqual({ name: "ci-bind", role: "member", allow_privileged: true, never_expires: true });
      expect(JSON.parse(stdout())).toMatchObject({ role: "member", token: CREATED.token });
    });

    it("without --role off a terminal says to pass one, before any request", async () => {
      await run("sa", "create", "ci-nightly");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toBe(`Error: Pass --role <role>. List roles with \`${CLI_NAME} roles list\`.\n`);
      expect(process.exitCode).toBe(1);
    });

    it("prints the privileged_scopes refusal with the flag that allows it", async () => {
      const detail =
        "Role 'member' grants privileged scope(s): agents:delete, agents:write. Pass allow_privileged (`--allow-privileged`).";
      serve({ "POST /auth/service-accounts": refusal(400, "privileged_scopes", detail) });

      await run("sa", "create", "ci-bind", "--role", "member");

      expect(stderr()).toBe(`Error: ${detail} (400 privileged_scopes)\n  Re-run with --allow-privileged.\n`);
      expect(process.exitCode).toBe(1);
    });

    it.each([
      [403, "role_exceeds_owner", "Role 'ops' grants scopes devuser's role does not: connections:read."],
      [404, "role_not_found", "No role 'nope'. List roles with `ixora roles list`."],
      [409, "service_account_exists", "An active service account named 'ci-nightly' exists."],
      [409, "service_account_name_taken", "The name 'ci-nightly' belongs to another user's service account."],
      [403, "service_account_lifetime", "A member's service account expires within 90 days."],
      [403, "people_only", "Only people mint service accounts."],
    ])("prints the %i %s refusal with its status and id", async (status, errorId, detail) => {
      serve({ "POST /auth/service-accounts": refusal(status, errorId, detail) });

      await run("sa", "create", "ci-nightly", "--role", "ops");

      expect(stderr()).toBe(`Error: ${detail} (${status} ${errorId})\n`);
      expect(process.exitCode).toBe(1);
    });
  });

  describe("role", () => {
    it("PATCHes the role and says how many scopes the account now holds", async () => {
      serve({ "PATCH /auth/service-accounts/ci-nightly": account({}) });

      await run("sa", "role", "ci-nightly", "ops", "-o", "table");

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(body("PATCH")).toEqual({ role: "ops" });
      expect(stderr()).toBe("Success: ci-nightly now holds role ops: 3 scopes.\n");
    });

    it("--allow-privileged goes in the body; -o json prints the account", async () => {
      const view = account({ role: "member", scopes: MEMBER.scopes.map((raw) => ({ raw })) });
      serve({ "PATCH /auth/service-accounts/ci-nightly": view });

      await run("sa", "role", "ci-nightly", "member", "--allow-privileged", "-o", "json");

      expect(body("PATCH")).toEqual({ role: "member", allow_privileged: true });
      expect(JSON.parse(stdout())).toEqual(view);
    });

    it.each([
      [404, "service_account_not_found", "No active service account 'nope' of yours. Run `ixora sa list`."],
      [403, "role_exceeds_owner", "Role 'ops' grants scopes devuser's role does not: connections:read."],
    ])("prints the %i %s refusal with its status and id", async (status, errorId, detail) => {
      serve({ "PATCH /auth/service-accounts/nope": refusal(status, errorId, detail) });

      await run("sa", "role", "nope", "ops");

      expect(stderr()).toBe(`Error: ${detail} (${status} ${errorId})\n`);
      expect(process.exitCode).toBe(1);
    });

    it("prints the privileged_scopes refusal with the flag that allows it", async () => {
      const detail = "Role 'member' grants privileged scope(s): agents:delete. Pass allow_privileged (`--allow-privileged`).";
      serve({ "PATCH /auth/service-accounts/ci-nightly": refusal(400, "privileged_scopes", detail) });

      await run("sa", "role", "ci-nightly", "member");

      expect(stderr()).toBe(`Error: ${detail} (400 privileged_scopes)\n  Re-run with --allow-privileged.\n`);
    });

    it("prints the instance's refusal to re-role the system account", async () => {
      const detail = "scheduler-worker is the scheduler's own service account: it cannot be minted, given another role, rotated or revoked.";
      serve({ "PATCH /auth/service-accounts/scheduler-worker": refusal(403, "system_service_account", detail) });

      await run("sa", "role", "scheduler-worker", "ops");

      expect(stderr()).toBe(`Error: ${detail} (403 system_service_account)\n`);
      expect(process.exitCode).toBe(1);
    });
  });

  describe("list", () => {
    it("reads one listing; an admin sees OWNER, --all adds STATUS, ROLE marks legacy and clamped accounts", async () => {
      serve({
        "GET /auth/me": { name: "admin", scopes: ["agent_os:admin"] },
        "GET /auth/service-accounts?include_revoked=true": [
          account({ revoked_at: 1790200000 }),
          account({ id: "1a7f", name: "deploy-bot", user_id: "admin", expires_at: null, role: null }),
          account({ id: "5c3b", name: "etl", user_id: "devuser", role: "member", clamped: true, scopes: [{ raw: "agents:run" }] }),
        ],
      });

      // Two hours after the fixture's created_at (2026-09-23 14:10 UTC).
      vi.setSystemTime(new Date("2026-09-23T16:10:00Z"));
      await run("sa", "list", "--all", "-o", "table");
      vi.useRealTimers();

      expect(requestFn).toHaveBeenCalledTimes(2);
      const out = stdout();
      expect(out).toMatch(/OWNER.*NAME.*ROLE.*SCOPES.*TOKEN.*ACCOUNT-ID.*CREATED AT.*LAST USED.*EXPIRES.*STATUS/);
      expect(out).toMatch(/devuser\s+ci-nightly\s+ops\s+3\s+agno_pat_5vNq3Xk.*2h ago.*-.*in 29d.*revoked/);
      expect(out).toMatch(/admin\s+deploy-bot\s+-\s+3\s.*never.*active/);
      expect(out).toMatch(/devuser\s+etl\s+member \(clamped\)\s+1\s.*active/);
    });

    it("labels the system account", async () => {
      vi.setSystemTime(new Date("2026-09-23T16:10:00Z"));
      serve({
        "GET /auth/me": { name: "admin", scopes: ["agent_os:admin"] },
        "GET /auth/service-accounts?include_revoked=false": [account({}), SCHEDULER],
      });

      await run("sa", "list", "-o", "table");
      vi.useRealTimers();

      const out = stdout();
      expect(out).toMatch(/-\s+scheduler-worker \(system\)\s+scheduler\s/);
      expect(out).toMatch(/devuser\s+ci-nightly\s+ops\s/);
    });

    it("for a member hides expired accounts and has no OWNER or STATUS column", async () => {
      vi.setSystemTime(new Date("2026-09-23T16:10:00Z"));
      serve({
        "GET /auth/me": { name: "devuser", scopes: ["agents:run"] },
        "GET /auth/service-accounts?include_revoked=false": [account({}), ACCOUNTS[2]],
      });

      await run("sa", "list", "-o", "table");
      vi.useRealTimers();

      const out = stdout();
      expect(out).toContain("ci-nightly");
      expect(out).not.toContain("old-bot");
      expect(out).not.toContain("OWNER");
      expect(out).not.toContain("STATUS");
    });

    it("-o json is the {data} envelope of the accounts as listed", async () => {
      vi.setSystemTime(new Date("2026-09-23T16:10:00Z"));
      serve({
        "GET /auth/me": { name: "devuser", scopes: [] },
        "GET /auth/service-accounts?include_revoked=false": [account({ role: null })],
      });

      await run("sa", "list", "-o", "json");
      vi.useRealTimers();

      expect(JSON.parse(stdout())).toEqual({ data: [account({ role: null })] });
    });
  });

  describe("revoke", () => {
    it("resolves the name among active accounts and DELETEs by id with agno's route", async () => {
      serve({
        "GET /auth/service-accounts?include_revoked=false": [account({})],
        [`DELETE /service-accounts/${CREATED.id}`]: undefined,
      });

      await run("sa", "revoke", "ci-nightly", "-o", "table");

      expect(requestFn).toHaveBeenLastCalledWith("DELETE", `/service-accounts/${CREATED.id}`);
      expect(confirmFn).not.toHaveBeenCalled();
      expect(stderr()).toBe(
        "Success: Revoked ci-nightly (sa:ci-nightly). Its token is refused from now on; schedules it created stop firing.\n",
      );
    });

    it("prints the instance's refusal to revoke the system account", async () => {
      const detail = "scheduler-worker is the scheduler's own service account: it cannot be minted, given another role, rotated or revoked.";
      serve({
        "GET /auth/service-accounts?include_revoked=false": [SCHEDULER],
        "DELETE /service-accounts/7b4e": refusal(403, "system_service_account", detail),
      });

      await run("sa", "revoke", "scheduler-worker");

      expect(stderr()).toBe(`Error: ${detail} (403 system_service_account)\n`);
      expect(process.exitCode).toBe(1);
    });

    it("of an unknown name sends no DELETE", async () => {
      serve({ "GET /auth/service-accounts?include_revoked=false": [] });

      await run("sa", "revoke", "nope");

      expect(requests("DELETE")).toHaveLength(0);
      expect(stderr()).toContain("No unrevoked service account 'nope'");
    });

    it("reaches an expired account by name, which a role holds until it is revoked", async () => {
      serve({
        "GET /auth/service-accounts?include_revoked=false": ACCOUNTS,
        "DELETE /service-accounts/9e2d": undefined,
      });

      await run("sa", "revoke", "old-bot", "-o", "table");

      expect(requestFn).toHaveBeenLastCalledWith("DELETE", "/service-accounts/9e2d");
      expect(stderr()).toContain("Success: Revoked old-bot (sa:old-bot).");
    });

    it("reaches an expired account by ID", async () => {
      const id = "9e2d4f10-6b1a-4c3e-8f7d-0a5b2c9e1d34";
      serve({
        "GET /auth/service-accounts?include_revoked=false": [account({ id, name: "old-bot", expires_at: 1700000000 })],
        [`DELETE /service-accounts/${id}`]: undefined,
      });

      await run("sa", "revoke", id, "-o", "table");

      expect(requestFn).toHaveBeenLastCalledWith("DELETE", `/service-accounts/${id}`);
    });
  });

  describe("rotate", () => {
    const routes = (overrides: Record<string, unknown> = {}) => ({
      "GET /auth/me": { name: "devuser", scopes: [] },
      "GET /auth/service-accounts?include_revoked=false": [account({})],
      "GET /auth/roles/ops": OPS,
      [`DELETE /service-accounts/${CREATED.id}`]: undefined,
      "POST /auth/service-accounts": { ...CREATED, created_at: 1790175720, expires_at: 1792767720 },
      ...overrides,
    });

    it("checks the role, revokes, then re-mints with the same role and lifetime", async () => {
      serve(routes());

      await run("sa", "rotate", "ci-nightly", "-o", "table");

      expect(requestFn.mock.calls.filter((c) => c[0] !== "GET").map((c) => c[0])).toEqual(["DELETE", "POST"]);
      expect(requestFn.mock.calls.findIndex((c) => c[1] === "/auth/roles/ops")).toBeLessThan(
        requestFn.mock.calls.findIndex((c) => c[0] === "DELETE"),
      );
      expect(body("POST")).toEqual({ name: "ci-nightly", role: "ops", expires_in_days: 30 });
      expect(stdout()).toBe(`  ${CREATED.token}\n`);
      expect(stderr()).toBe(
        "Success: Rotated ci-nightly (still sa:ci-nightly, owner devuser), expires 2026-10-23 15:02 UTC.\nToken (shown once):\n",
      );
    });

    it("re-mints a privileged role with allow_privileged, and a never-expiring account as one", async () => {
      serve(
        routes({
          "GET /auth/service-accounts?include_revoked=false": [account({ role: "member", expires_at: null })],
          "GET /auth/roles/member": MEMBER,
        }),
      );

      await run("sa", "rotate", "ci-nightly", "-o", "json");

      expect(body("POST")).toEqual({ name: "ci-nightly", role: "member", allow_privileged: true, never_expires: true });
    });

    it("refuses an expired account, which only revoke reaches", async () => {
      serve(routes({ "GET /auth/service-accounts?include_revoked=false": [account({ expires_at: 1700000000 })] }));

      await run("sa", "rotate", "ci-nightly");

      expect(requests("DELETE")).toHaveLength(0);
      expect(requests("POST")).toHaveLength(0);
      expect(stderr()).toContain("No active service account 'ci-nightly'");
      expect(process.exitCode).toBe(1);
    });

    it("refuses an account minted before roles before revoking", async () => {
      serve(routes({ "GET /auth/service-accounts?include_revoked=false": [account({ role: null })] }));

      await run("sa", "rotate", "ci-nightly");

      expect(requests("DELETE")).toHaveLength(0);
      expect(requests("POST")).toHaveLength(0);
      expect(stderr()).toBe(
        `Error: ci-nightly has no role (minted before roles). Set one first: \`${CLI_NAME} sa role ci-nightly <role>\`.\n`,
      );
      expect(process.exitCode).toBe(1);
    });

    it.each([
      ["not grantable", { ...OPS, grantable: false }],
      ["hidden from you (404)", refusal(404, "role_not_found", "No role 'ops'.")],
    ])("refuses a role that is %s before revoking", async (_what, answer) => {
      serve(routes({ "GET /auth/roles/ops": answer }));

      await run("sa", "rotate", "ci-nightly");

      expect(requests("DELETE")).toHaveLength(0);
      expect(stderr()).toBe(
        `Error: Your role no longer covers role ops, so a new token cannot be minted. Pick another: \`${CLI_NAME} sa role ci-nightly <role>\`.\n`,
      );
      expect(process.exitCode).toBe(1);
    });

    it("when the re-mint fails after the revoke, prints the create command that restores it", async () => {
      serve(
        routes({
          "GET /auth/service-accounts?include_revoked=false": [account({ role: "member" })],
          "GET /auth/roles/member": MEMBER,
          "POST /auth/service-accounts": refusal(503, "auth_unavailable", "Authentication is unavailable."),
        }),
      );

      await run("sa", "rotate", "ci-nightly");

      expect(stderr()).toContain(
        `Error: Revoked ci-nightly, but minting its replacement failed. Mint it again with: ${CLI_NAME} sa create ci-nightly --role member --allow-privileged --expires-in-days 30\n`,
      );
      expect(stderr()).toContain("Error: Authentication is unavailable. (503 auth_unavailable)");
    });

    it("refuses the system account before revoking it", async () => {
      serve(routes({ "GET /auth/service-accounts?include_revoked=false": [SCHEDULER] }));

      await run("sa", "rotate", "scheduler-worker");

      expect(requests("DELETE")).toHaveLength(0);
      expect(requests("POST")).toHaveLength(0);
      expect(stderr()).toBe(
        "Error: scheduler-worker is a system account: the instance manages it, so its token cannot be rotated.\n",
      );
      expect(process.exitCode).toBe(1);
    });

    it("refuses another owner's account before revoking it", async () => {
      serve(routes({ "GET /auth/me": { name: "admin", scopes: ["agent_os:admin"] } }));

      await run("sa", "rotate", "ci-nightly");

      expect(requests("DELETE")).toHaveLength(0);
      expect(stderr()).toContain("Only devuser can rotate ci-nightly");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("in a terminal, a missing argument is chosen or typed", () => {
    it("create types the name, then picks among the roles you can grant", async () => {
      setTTY(true);
      inputFn.mockResolvedValueOnce("ci-nightly");
      selectFn.mockImplementationOnce(choose("ops"));
      serve({ "GET /auth/roles": ROLES, "POST /auth/service-accounts": CREATED });

      await run("sa", "create", "-o", "table");

      const check = inputFn.mock.calls[0]?.[0].validate as (v: string) => true | string;
      expect(check("Bad.Name")).toContain("lowercase letters");
      expect(check("ci-nightly")).toBe(true);
      expect(offered()).toEqual([
        { name: "admin  Administers the instance: every scope.", enabled: false },
        { name: "member  Builds and runs agents on their own connections.", enabled: true },
        { name: "ops  3 scopes", enabled: true },
      ]);
      expect(selectFn.mock.calls[0]?.[0].choices[0].disabled).toBe("exceeds your role");
      expect(selectFn.mock.calls[0]?.[0].default).toEqual(MEMBER);
      expect(confirmFn).not.toHaveBeenCalled();
      expect(body("POST")).toEqual({ name: "ci-nightly", role: "ops" });
      expect(stdout()).toBe(`  ${CREATED.token}\n`);
    });

    it("create offers scheduler disabled, reserved for scheduler-worker", async () => {
      setTTY(true);
      inputFn.mockResolvedValueOnce("ci-nightly");
      selectFn.mockImplementationOnce(choose("ops"));
      const scheduler = role({ name: "scheduler", builtin: true, locked: true, grantable: false });
      serve({ "GET /auth/roles": [...ROLES, scheduler], "POST /auth/service-accounts": CREATED });

      await run("sa", "create", "-o", "table");

      expect(selectFn.mock.calls[0]?.[0].choices[3].disabled).toBe("reserved for scheduler-worker");
    });

    it("create confirms a privileged role, then sends allow_privileged", async () => {
      setTTY(true);
      selectFn.mockImplementationOnce(choose("member"));
      confirmFn.mockResolvedValueOnce(true);
      serve({ "GET /auth/roles": ROLES, "POST /auth/service-accounts": { ...CREATED, role: "member" } });

      await run("sa", "create", "ci-nightly", "-o", "table");

      expect(confirmFn.mock.calls[0]?.[0]).toMatchObject({
        message: "Role member grants write or delete scopes (2). Grant them to ci-nightly?",
        default: false,
      });
      expect(body("POST")).toEqual({ name: "ci-nightly", role: "member", allow_privileged: true });
    });

    it("create declined at the privileged confirmation mints nothing", async () => {
      setTTY(true);
      selectFn.mockImplementationOnce(choose("member"));
      confirmFn.mockResolvedValueOnce(false);
      serve({ "GET /auth/roles": ROLES });

      await run("sa", "create", "ci-nightly", "-o", "table");

      expect(requests("POST")).toHaveLength(0);
      expect(stderr()).toBe("Nothing changed.\n");
      expect(process.exitCode).toBe(0);
    });

    it("create with --allow-privileged picks a privileged role without asking", async () => {
      setTTY(true);
      selectFn.mockImplementationOnce(choose("member"));
      serve({ "GET /auth/roles": ROLES, "POST /auth/service-accounts": { ...CREATED, role: "member" } });

      await run("sa", "create", "ci-nightly", "--allow-privileged", "-o", "table");

      expect(confirmFn).not.toHaveBeenCalled();
      expect(body("POST")).toEqual({ name: "ci-nightly", role: "member", allow_privileged: true });
    });

    it("role picks the account, then the role", async () => {
      setTTY(true);
      vi.setSystemTime(new Date("2026-09-23T16:10:00Z"));
      selectFn.mockImplementationOnce(choose("deploy-bot")).mockImplementationOnce(choose("ops"));
      serve({
        "GET /auth/service-accounts?include_revoked=false": ACCOUNTS,
        "GET /auth/roles": ROLES,
        "PATCH /auth/service-accounts/deploy-bot": account({ name: "deploy-bot" }),
      });

      await run("sa", "role", "-o", "table");
      vi.useRealTimers();

      expect(offered(0).map((c) => c.name)).toEqual([
        "ci-nightly  owner devuser, expires 2026-10-23 14:10 UTC",
        "deploy-bot  owner admin, never expires",
      ]);
      expect(body("PATCH")).toEqual({ role: "ops" });
      expect(stderr()).toBe("Success: deploy-bot now holds role ops: 3 scopes.\n");
    });

    it("role with a name picks only the role", async () => {
      setTTY(true);
      selectFn.mockImplementationOnce(choose("ops"));
      serve({ "GET /auth/roles": ROLES, "PATCH /auth/service-accounts/ci-nightly": account({}) });

      await run("sa", "role", "ci-nightly", "-o", "table");

      expect(selectFn).toHaveBeenCalledTimes(1);
      expect(requests("GET").map((c) => c[1])).toEqual(["/auth/roles"]);
      expect(body("PATCH")).toEqual({ role: "ops" });
    });

    it("revoke offers the active accounts but the system one, with their owner, confirms, then DELETEs", async () => {
      setTTY(true);
      vi.setSystemTime(new Date("2026-09-23T16:10:00Z"));
      selectFn.mockImplementationOnce(choose("deploy-bot"));
      confirmFn.mockResolvedValueOnce(true);
      serve({
        "GET /auth/service-accounts?include_revoked=false": [...ACCOUNTS, SCHEDULER],
        "DELETE /service-accounts/1a7f": undefined,
      });

      await run("sa", "revoke", "-o", "table");
      vi.useRealTimers();

      expect(offered().map((c) => c.name)).toEqual([
        "ci-nightly  owner devuser, expires 2026-10-23 14:10 UTC",
        "deploy-bot  owner admin, never expires",
      ]);
      expect(confirmFn.mock.calls[0]?.[0]).toMatchObject({
        message: "Revoke deploy-bot (sa:deploy-bot)? Its token stops working.",
        default: false,
      });
      expect(requestFn).toHaveBeenLastCalledWith("DELETE", "/service-accounts/1a7f");
      expect(stderr()).toContain("Success: Revoked deploy-bot (sa:deploy-bot).");
    });

    it("revoke declined at the confirmation sends no DELETE", async () => {
      setTTY(true);
      selectFn.mockImplementationOnce(choose("ci-nightly"));
      confirmFn.mockResolvedValueOnce(false);
      serve({ "GET /auth/service-accounts?include_revoked=false": ACCOUNTS });

      await run("sa", "revoke", "-o", "table");

      expect(requests("DELETE")).toHaveLength(0);
      expect(stderr()).toBe("Nothing changed.\n");
      expect(process.exitCode).toBe(0);
    });

    it("revoke with no active account says to create one", async () => {
      setTTY(true);
      serve({ "GET /auth/service-accounts?include_revoked=false": [] });

      await run("sa", "revoke", "-o", "table");

      expect(selectFn).not.toHaveBeenCalled();
      expect(stderr()).toBe("Error: No active service accounts on test. Create one first: ixora sa create\n");
      expect(process.exitCode).toBe(1);
    });

    it("rotate offers only your own active accounts", async () => {
      setTTY(true);
      vi.setSystemTime(new Date("2026-09-23T16:10:00Z"));
      selectFn.mockImplementationOnce(choose("ci-nightly"));
      serve({
        "GET /auth/me": { name: "devuser", scopes: [] },
        "GET /auth/service-accounts?include_revoked=false": ACCOUNTS,
        "GET /auth/roles/ops": OPS,
        [`DELETE /service-accounts/${CREATED.id}`]: undefined,
        "POST /auth/service-accounts": CREATED,
      });

      await run("sa", "rotate", "-o", "table");
      vi.useRealTimers();

      expect(offered().map((c) => c.name)).toEqual(["ci-nightly  owner devuser, expires 2026-10-23 14:10 UTC"]);
      expect(confirmFn).not.toHaveBeenCalled();
      expect(requestFn.mock.calls.filter((c) => c[0] !== "GET").map((c) => c[0])).toEqual(["DELETE", "POST"]);
      expect(body("POST")).toMatchObject({ name: "ci-nightly", role: "ops" });
    });

    it("rotate with none of your own says to create one", async () => {
      setTTY(true);
      serve({
        "GET /auth/me": { name: "carol", scopes: [] },
        "GET /auth/service-accounts?include_revoked=false": ACCOUNTS,
      });

      await run("sa", "rotate", "-o", "table");

      expect(selectFn).not.toHaveBeenCalled();
      expect(requests("DELETE")).toHaveLength(0);
      expect(stderr()).toBe(
        "Error: You have no active service accounts on test. Create one first: ixora sa create\n",
      );
    });

    it("Ctrl-C at the role picker propagates and mints nothing", async () => {
      setTTY(true);
      serve({ "GET /auth/roles": ROLES });
      const cancelled = Object.assign(new Error("User force closed the prompt"), { name: "ExitPromptError" });
      selectFn.mockRejectedValueOnce(cancelled);

      await expect(run("sa", "create", "ci-nightly", "-o", "table")).rejects.toBe(cancelled);

      expect(requests("POST")).toHaveLength(0);
      expect(stderr()).not.toContain("Error:");
    });
  });

  describe("without a terminal, or with -o json, the argument stays required", () => {
    it.each([
      [["create"], "Give an account name, or run in a terminal to be asked\n"],
      [["role"], `Give an account name and a role, or run in a terminal to be asked (${CLI_NAME} sa list)\n`],
      [["role", "ci-nightly"], `Give a role, or run in a terminal to be asked (${CLI_NAME} roles list)\n`],
      [["revoke"], "Give an account name or ID, or run in a terminal to be asked (ixora sa list)\n"],
      [["rotate"], "Give an account name, or run in a terminal to be asked (ixora sa list --mine)\n"],
    ])("sa %j with no terminal errors before any request", async (args, message) => {
      await run("sa", ...args, "-o", "table");

      expect(requestFn).not.toHaveBeenCalled();
      expect(inputFn).not.toHaveBeenCalled();
      expect(selectFn).not.toHaveBeenCalled();
      expect(stderr()).toBe(`Error: ${message}`);
      expect(process.exitCode).toBe(1);
    });

    it.each([["create"], ["role"], ["revoke"], ["rotate"]])(
      "sa %s with -o json in a terminal errors without a prompt",
      async (sub) => {
        setTTY(true);

        await run("sa", sub, "-o", "json");

        expect(requestFn).not.toHaveBeenCalled();
        expect(inputFn).not.toHaveBeenCalled();
        expect(selectFn).not.toHaveBeenCalled();
        expect(checkboxFn).not.toHaveBeenCalled();
        expect(stderr()).toContain("or run in a terminal to be asked");
        expect(process.exitCode).toBe(1);
      },
    );

    it("create with a name but no --role, with -o json in a terminal, says to pass one", async () => {
      setTTY(true);

      await run("sa", "create", "ci-nightly", "-o", "json");

      expect(requestFn).not.toHaveBeenCalled();
      expect(selectFn).not.toHaveBeenCalled();
      expect(stderr()).toBe(`Error: Pass --role <role>. List roles with \`${CLI_NAME} roles list\`.\n`);
    });
  });
});
