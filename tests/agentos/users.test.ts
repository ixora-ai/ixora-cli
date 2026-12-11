import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `ixora users` drives /auth/users through client.request: request bodies,
// the code alone on stdout with its instructions on stderr, the disable
// confirmation built from a dry read, the disable report, client-side
// validation before any request, and the terminal pickers for a missing
// argument (none off a terminal or with -o json). Roles come from the server
// (`GET /auth/roles`): any role name is accepted, and a missing one is the
// instance's default.

const requestFn = vi.fn();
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
  confirm: confirmFn,
  password: vi.fn(),
  input: inputFn,
  select: selectFn,
  checkbox: vi.fn(),
}));

const { APIError } = await import("@ibm/agentos-sdk");
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");
const { CLI_NAME } = await import("../../src/lib/constants.js");

const BASE = ["--url", "http://test"];
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

const user = (name: string, role: string | null, status: string) => ({
  name,
  role,
  status,
  created_at: "2026-09-20T09:00:00Z",
  activated_at: status === "invited" ? null : "2026-09-20T09:00:00Z",
  last_sign_in_at: null,
  service_accounts: 0,
  invited_by: null,
});
const USERS = [
  user("admin", "admin", "active"),
  user("alice", "member", "active"),
  user("bob", "member", "invited"),
  user("carol", "member", "disabled"),
];
/** `GET /auth/roles` as an admin sees it: admin, member (the default), ops. */
const role = (name: string, overrides: Record<string, unknown> = {}) => ({
  name,
  description: null,
  builtin: name === "admin" || name === "member",
  locked: name === "admin",
  default: false,
  privileged: false,
  scopes: ["agents:read"],
  users: 1,
  service_accounts: 0,
  grantable: true,
  ...overrides,
});
const ROLES = [
  role("admin", { description: "Administers the instance: every scope.", scopes: ["agent_os:admin"] }),
  role("member", { description: "Builds and runs agents on their own connections.", default: true }),
  role("ops", { scopes: ["agents:read", "agents:run"] }),
];
/** A select answer: the choice whose label starts with `label`. */
const choose =
  (label: string) =>
  async ({ choices }: { choices: Array<{ name: string; value: unknown }> }) =>
    choices.find((c) => strip(c.name).split(" ")[0] === label)?.value;
/** The names a select call offered, and which of them were enabled. */
const offered = (call = 0) =>
  (selectFn.mock.calls[call]?.[0].choices as Array<{ name: string; value: unknown; disabled?: unknown }>).map(
    (c) => ({ name: strip(c.name), enabled: !c.disabled }),
  );

describe("users commands", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let ttyDesc: PropertyDescriptor | undefined;
  let errTtyDesc: PropertyDescriptor | undefined;

  const stdout = () => strip(outSpy.mock.calls.map((c) => String(c[0])).join(""));
  const stderr = () => strip(errSpy.mock.calls.map((c) => String(c[0])).join(""));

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

  beforeEach(() => {
    vi.clearAllMocks();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    ttyDesc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    errTtyDesc = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
    outSpy = vi.spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    errSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    if (ttyDesc) Object.defineProperty(process.stdin, "isTTY", ttyDesc);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
    if (errTtyDesc) Object.defineProperty(process.stderr, "isTTY", errTtyDesc);
    else delete (process.stderr as { isTTY?: boolean }).isTTY;
    delete process.env.IXORA_NO_IDENTITY;
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  it("list shows role, status, last sign-in, service accounts and inviter", async () => {
    requestFn.mockResolvedValueOnce([
      { name: "alice", role: "admin", status: "active", created_at: "2026-09-20T09:00:00Z", activated_at: "2026-09-20T09:00:00Z", last_sign_in_at: "2026-09-23T14:03:10Z", service_accounts: 0, invited_by: null },
      { name: "bob", role: "member", status: "invited", created_at: "2026-09-23T14:05:00Z", activated_at: null, last_sign_in_at: null, service_accounts: 0, invited_by: "alice" },
      { name: "devuser", role: null, status: "active", created_at: "2026-09-23T14:05:00Z", activated_at: "2026-09-23T14:05:00Z", last_sign_in_at: null, service_accounts: 0, invited_by: "alice" },
    ]);

    vi.setSystemTime(new Date("2026-09-23T17:03:10Z"));
    await run("users", "list", "-o", "table");
    vi.useRealTimers();

    expect(requestFn).toHaveBeenCalledWith("GET", "/auth/users");
    const out = stdout();
    for (const heading of ["NAME", "ROLE", "STATUS", "LAST SIGN-IN", "SERVICE ACCOUNTS", "INVITED BY"]) {
      expect(out).toContain(heading);
    }
    // Last sign-in renders relative in a table; -o wide shows the timestamp.
    expect(out).toMatch(/alice\s.*admin\s.*active\s.*3h ago\s/);
    expect(out).toMatch(/bob\s.*member\s.*invited\s.*-\s.*0\s.*alice/);
    // A user who holds no role.
    expect(out).toMatch(/devuser\s+-\s+active\s/);
  });

  it("invite POSTs the name, role and expiry; the code alone goes to stdout", async () => {
    requestFn.mockResolvedValueOnce({
      name: "bob",
      role: "member",
      status: "invited",
      code: "ixc_4GkT0vR8yM2n",
      expires_at: "2026-09-26T14:05:00Z",
    });

    await run("users", "invite", "bob", "--role", "member", "--expires-in-hours", "48", "-o", "table");

    expect(requestFn).toHaveBeenCalledWith(
      "POST",
      "/auth/users",
      expect.objectContaining({ body: { name: "bob", role: "member", expires_in_hours: 48 } }),
    );
    expect(stdout()).toBe("    ixc_4GkT0vR8yM2n\n");
    expect(stderr()).toContain(
      "Success: Invited bob (member) to test. One-time code, expires 2026-09-26 14:05 UTC:",
    );
    expect(stderr()).toContain(
      "Send bob the code and the API URL (http://test). bob redeems it with\n    ixora instances add --id test --agentos-url http://test --invite   (asks for the code)\n",
    );
  });

  it("invite takes any role name", async () => {
    requestFn.mockResolvedValueOnce({ name: "devuser", role: "ops", code: "ixc_x", expires_at: "2026-09-26T14:05:00Z" });

    await run("users", "invite", "devuser", "--role", "ops", "-o", "table");

    expect(requestFn).toHaveBeenCalledTimes(1);
    expect(requestFn.mock.calls[0]?.[2]).toMatchObject({ body: { name: "devuser", role: "ops" } });
    expect(stderr()).toContain("Success: Invited devuser (ops) to test.");
  });

  it("invite without --role leaves the role to the server's default and rejects a bad name before any request", async () => {
    requestFn.mockResolvedValueOnce({ name: "carol", role: "member", code: "ixc_x", expires_at: "2026-09-26T14:05:00Z" });
    await run("users", "invite", "carol", "-o", "table");
    expect(requestFn.mock.calls[0]?.[2]).toEqual(expect.objectContaining({ body: { name: "carol" } }));
    expect(stderr()).toContain("Success: Invited carol (member) to test.");

    requestFn.mockClear();
    await run("users", "invite", "Bad:Name");
    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr()).toContain("lowercase letters");
  });

  it("role PATCHes any role name and names the re-scoped service accounts", async () => {
    requestFn.mockResolvedValueOnce({
      user: { name: "devuser", role: "ops" },
      resynced_service_accounts: ["ci-nightly", "deploy-bot"],
    });

    await run("users", "role", "devuser", "ops", "-o", "table");

    expect(requestFn).toHaveBeenCalledTimes(1);
    expect(requestFn).toHaveBeenCalledWith(
      "PATCH",
      "/auth/users/devuser",
      expect.objectContaining({ body: { role: "ops" } }),
    );
    expect(stderr()).toBe(
      [
        "Success: devuser is now ops.",
        "  Re-scoped 2 service accounts to devuser's new role: ci-nightly, deploy-bot.",
        "  devuser's open sessions pick up the new role on their next request.",
        "",
      ].join("\n"),
    );
  });

  it("role with no re-scoped account prints no re-scope line; -o json prints the result", async () => {
    const result = { user: { name: "devuser", role: "member" }, resynced_service_accounts: [] };
    requestFn.mockResolvedValueOnce(result).mockResolvedValueOnce(result);

    await run("users", "role", "devuser", "member", "-o", "table");
    expect(stderr()).toBe(
      "Success: devuser is now member.\n  devuser's open sessions pick up the new role on their next request.\n",
    );

    await run("users", "role", "devuser", "member", "-o", "json");
    expect(JSON.parse(stdout())).toEqual(result);
  });

  it("role prints the server's role_not_found refusal with its status and id", async () => {
    requestFn.mockRejectedValueOnce(
      new APIError(404, "No role 'nope'. List roles with `ixora roles list`.", undefined, undefined, {
        errorId: "role_not_found",
      }),
    );

    await run("users", "role", "devuser", "nope");

    expect(stderr()).toBe("Error: No role 'nope'. List roles with `ixora roles list`. (404 role_not_found)\n");
    expect(process.exitCode).toBe(1);
  });

  it("role prints the server's role_reserved refusal for the scheduler role with its status and id", async () => {
    const detail =
      "The scheduler role belongs to the scheduler's own service account and cannot be given to a user or another service account.";
    requestFn.mockRejectedValueOnce(new APIError(409, detail, undefined, undefined, { errorId: "role_reserved" }));

    await run("users", "role", "devuser", "scheduler");

    expect(stderr()).toBe(`Error: ${detail} (409 role_reserved)\n`);
    expect(process.exitCode).toBe(1);
  });

  it("the last admin's refusal prints with its status and id", async () => {
    requestFn.mockRejectedValueOnce(
      new APIError(409, "alice is the last active admin. Promote another user first.", undefined, undefined, {
        errorId: "last_admin",
      }),
    );

    await run("users", "disable", "alice", "--yes");

    expect(stderr()).toBe(
      "Error: alice is the last active admin. Promote another user first. (409 last_admin)\n",
    );
    expect(process.exitCode).toBe(1);
  });

  it("disable confirms with the cascade read from users, service accounts and connections", async () => {
    setTTY(true);
    confirmFn.mockResolvedValueOnce(true);
    requestFn.mockImplementation(async (method: string, path: string) => {
      if (path === "/auth/users") return [{ name: "bob", role: "member", status: "active" }];
      if (path === "/auth/service-accounts?include_revoked=false") {
        return [
          { id: "1", name: "ci-nightly", user_id: "bob", expires_at: null, revoked_at: null, role: "member" },
          { id: "2", name: "deploy-bot", user_id: "alice", expires_at: null, revoked_at: null, role: null },
        ];
      }
      if (path === "/connections?all=true") {
        return [
          { owner: "bob", name: "prod-ro", bound_agents: ["ibmi-sysadmin"] },
          { owner: "bob", name: "dev", bound_agents: [] },
          { owner: "alice", name: "devuser@acmedev", bound_agents: ["jobs-monitor"] },
        ];
      }
      if (method === "POST" && path === "/auth/users/bob:disable") {
        return {
          user: { name: "bob" },
          revoked_sign_in_keys: 2,
          revoked_service_accounts: ["ci-nightly"],
          bindings: [{ agent_id: "ibmi-sysadmin", slot: "default", connection: "prod-ro" }],
          connections: ["prod-ro", "dev"],
          schedule_owners: ["bob", "sa:ci-nightly"],
        };
      }
      throw new Error(`unexpected ${method} ${path}`);
    });

    await run("users", "disable", "bob", "-o", "table");

    expect(stderr()).toContain(
      [
        "Disable bob on test? This will:",
        "  - sign bob out everywhere",
        "  - revoke bob's 1 active service account: ci-nightly",
        "  - make 1 binding on bob's connections refuse at the next tool call: ibmi-sysadmin → bob/prod-ro",
        "  - refuse schedules owned by bob or sa:ci-nightly when they fire",
      ].join("\n"),
    );
    expect(stderr()).toContain(
      [
        "Success: Disabled bob.",
        "  Sign-in keys:      2 revoked",
        "  Service accounts:  revoked ci-nightly",
        "  Bindings:          ibmi-sysadmin/default (bob/prod-ro) refuses with connection_owner_disabled.",
        "                     Rebind: ixora agents bind ibmi-sysadmin default=<connection>",
        "  Schedules:         owners bob, sa:ci-nightly are refused when they fire",
        "  Kept:              bob's connections prod-ro, dev and their sealed passwords.",
        "                     Remove them with: ixora connections remove bob/prod-ro",
      ].join("\n"),
    );
  });

  it("disable without a terminal needs --yes and sends nothing", async () => {
    setTTY(false);

    await run("users", "disable", "bob");

    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr()).toContain("Pass --yes");
    expect(process.exitCode).toBe(1);
  });

  it("disable --yes reports a user with nothing owned", async () => {
    requestFn.mockResolvedValueOnce({
      user: { name: "bob" },
      revoked_sign_in_keys: 1,
      revoked_service_accounts: [],
      bindings: [],
      connections: [],
      schedule_owners: [],
    });

    await run("users", "disable", "bob", "--yes", "-o", "table");

    expect(requestFn).toHaveBeenCalledWith("POST", "/auth/users/bob:disable");
    expect(stderr()).toBe(
      [
        "Success: Disabled bob.",
        "  Sign-in keys:      1 revoked",
        "  Service accounts:  none",
        "  Schedules:         none",
        "",
      ].join("\n"),
    );
  });

  it("disable stops when the confirmation is declined", async () => {
    setTTY(true);
    confirmFn.mockResolvedValueOnce(false);
    requestFn.mockImplementation(async (_method: string, path: string) => {
      if (path === "/auth/users") return [{ name: "bob" }];
      return [];
    });

    await run("users", "disable", "bob");

    expect(requestFn.mock.calls.some((c) => c[0] === "POST")).toBe(false);
    expect(stderr()).toContain("Nothing changed.");
  });

  it("enable POSTs :enable", async () => {
    requestFn.mockResolvedValueOnce({ user: { name: "bob" } });

    await run("users", "enable", "bob", "-o", "table");

    expect(requestFn).toHaveBeenCalledWith("POST", "/auth/users/bob:enable");
    expect(stderr()).toBe("Success: Enabled bob.\n");
  });

  it.each([
    ["reset", "Success: Reset code for bob, expires 2026-09-24 15:20 UTC:"],
    ["invite", "Success: New invite code for bob; the previous code no longer works. Expires 2026-09-24 15:20 UTC:"],
  ])("reset words a %s code and prints it alone on stdout", async (purpose, headline) => {
    requestFn.mockResolvedValueOnce({ name: "bob", purpose, code: "ixc_new", expires_at: "2026-09-24T15:20:00Z" });

    await run("users", "reset", "bob", "--expires-in-hours", "24", "-o", "table");

    expect(requestFn).toHaveBeenCalledWith(
      "POST",
      "/auth/users/bob:reset",
      expect.objectContaining({ body: { expires_in_hours: 24 } }),
    );
    expect(stdout()).toBe("    ixc_new\n");
    expect(stderr()).toBe(`${headline}\n`);
  });

  it("rejects an out-of-range expiry before any request", async () => {
    await run("users", "reset", "bob", "--expires-in-hours", "721");

    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr()).toContain("from 1 to 720");
  });

  describe("remove", () => {
    const removal = (dryRun: boolean) => ({
      name: "bob",
      role: "member",
      status: "active",
      dry_run: dryRun,
      connections: ["dev", "prod-ro"],
      service_accounts: ["ci-nightly"],
      toolkits: ["github"],
      agents: ["order-status"],
      bindings: [{ agent_id: "ibmi-sysadmin", slot: "default", connection: "prod-ro" }],
      reassigned_toolkits: ["jira"],
      disabled_schedules: 1,
      rows: { "ai.agno_sessions": 12, "ixora.connections": 2, "ixora.principals": 1 },
    });
    const PREVIEW = [
      "Remove bob (member, active) from test? This deletes, for good:",
      "  Connections:       dev, prod-ro",
      "  Service accounts:  ci-nightly",
      "  Toolkits:          github",
      "  Agents:            order-status",
      "  Bindings:          ibmi-sysadmin/default (prod-ro)",
      "  Kept as yours:     instance toolkits jira",
      "  Schedules:         1 schedule of other users aimed at these agents is disabled",
      "  Rows:              15 rows in 3 tables",
      "    ai.agno_sessions   12",
      "    ixora.connections  2",
      "    ixora.principals   1",
    ].join("\n");

    it("previews with a dry run, confirms, then removes", async () => {
      setTTY(true);
      confirmFn.mockResolvedValueOnce(true);
      requestFn.mockImplementation(async (method: string, path: string) => {
        if (method === "DELETE" && path === "/auth/users/bob?dry_run=true") return removal(true);
        if (method === "DELETE" && path === "/auth/users/bob") return removal(false);
        throw new Error(`unexpected ${method} ${path}`);
      });

      await run("users", "remove", "bob", "-o", "table");

      expect(stderr()).toContain(PREVIEW);
      expect(confirmFn).toHaveBeenCalledTimes(1);
      expect(requestFn).toHaveBeenLastCalledWith("DELETE", "/auth/users/bob");
      expect(stderr()).toContain("Success: Removed bob. The name is free for a new invite.\n  Connections:       dev, prod-ro");
      expect(stderr()).toContain(
        "  Slots those bindings filled are unbound: ixora agents bind <agent> <slot>=<connection>",
      );
    });

    it("stops when the confirmation is declined", async () => {
      setTTY(true);
      confirmFn.mockResolvedValueOnce(false);
      requestFn.mockResolvedValueOnce(removal(true));

      await run("users", "remove", "bob");

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(requestFn).toHaveBeenCalledWith("DELETE", "/auth/users/bob?dry_run=true");
      expect(stderr()).toContain("Nothing changed.");
    });

    it("--yes removes without a preview or prompt", async () => {
      setTTY(true);
      requestFn.mockResolvedValueOnce(removal(false));

      await run("users", "remove", "bob", "--yes", "-o", "table");

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(requestFn).toHaveBeenCalledWith("DELETE", "/auth/users/bob");
      expect(confirmFn).not.toHaveBeenCalled();
      expect(stderr()).not.toContain("This deletes");
    });

    it("without a terminal needs --yes and sends nothing", async () => {
      setTTY(false);

      await run("users", "remove", "bob");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toBe("Error: No terminal to confirm in. Pass --yes to remove without a prompt.\n");
      expect(process.exitCode).toBe(1);
    });

    it("previews a user with no role with - for the role", async () => {
      setTTY(true);
      confirmFn.mockResolvedValueOnce(false);
      requestFn.mockResolvedValueOnce({ ...removal(true), role: null });

      await run("users", "remove", "bob");

      expect(stderr()).toContain("Remove bob (-, active) from test? This deletes, for good:");
    });

    it("-o json prints the removal", async () => {
      requestFn.mockResolvedValueOnce(removal(false));

      await run("users", "remove", "bob", "--yes", "-o", "json");

      expect(JSON.parse(stdout())).toEqual(removal(false));
    });

    it("a refusal prints with its status and id", async () => {
      requestFn.mockRejectedValueOnce(
        new APIError(409, "You cannot remove yourself. Ask another admin to remove you.", undefined, undefined, {
          errorId: "cannot_remove_self",
        }),
      );

      await run("users", "remove", "admin", "--yes");

      expect(stderr()).toBe(
        "Error: You cannot remove yourself. Ask another admin to remove you. (409 cannot_remove_self)\n",
      );
      expect(process.exitCode).toBe(1);
    });

    it("in a terminal with no name, offers every user but you", async () => {
      setTTY(true);
      selectFn.mockImplementationOnce(choose("carol"));
      confirmFn.mockResolvedValueOnce(true);
      requestFn.mockImplementation(async (method: string, path: string) => {
        if (path === "/auth/me") return { name: "admin" };
        if (path === "/auth/users") return USERS;
        if (method === "DELETE") return { ...removal(path.endsWith("dry_run=true")), name: "carol" };
        throw new Error(`unexpected ${method} ${path}`);
      });

      await run("users", "remove", "-o", "table");

      expect(offered().map((c) => c.name)).toEqual([
        "alice  member, active",
        "bob  member, invited",
        "carol  member, disabled",
      ]);
      expect(requestFn).toHaveBeenLastCalledWith("DELETE", "/auth/users/carol");
    });

    it("with no name off a terminal, or with -o json, asks for the name", async () => {
      setTTY(false);
      await run("users", "remove");
      setTTY(true);
      await run("users", "remove", "-o", "json");

      expect(requestFn).not.toHaveBeenCalled();
      expect(selectFn).not.toHaveBeenCalled();
      expect(stderr()).toBe(
        "Error: Give a user name, or run in a terminal to be asked (ixora users list)\n".repeat(2),
      );
    });
  });

  describe("in a terminal, a missing argument is chosen or typed", () => {
    it("invite types the name, then chooses among the server's roles, the default first and preselected", async () => {
      setTTY(true);
      inputFn.mockResolvedValueOnce(" dave ");
      selectFn.mockImplementationOnce(choose("ops"));
      requestFn
        .mockResolvedValueOnce(ROLES)
        .mockResolvedValueOnce({ name: "dave", role: "ops", code: "ixc_x", expires_at: "2026-09-26T14:05:00Z" });

      await run("users", "invite", "-o", "table");

      const check = inputFn.mock.calls[0]?.[0].validate as (v: string) => true | string;
      expect(check("Bad:Name")).toContain("lowercase letters");
      expect(check(" dave ")).toBe(true);
      expect(requestFn).toHaveBeenNthCalledWith(1, "GET", "/auth/roles");
      expect(offered()).toEqual([
        { name: "member  Builds and runs agents on their own connections.", enabled: true },
        { name: "admin  Administers the instance: every scope.", enabled: true },
        { name: "ops  2 scopes", enabled: true },
      ]);
      expect(selectFn.mock.calls[0]?.[0].default).toEqual(ROLES[1]);
      expect(requestFn).toHaveBeenCalledTimes(2);
      expect(requestFn).toHaveBeenLastCalledWith(
        "POST",
        "/auth/users",
        expect.objectContaining({ body: { name: "dave", role: "ops" } }),
      );
      expect(stderr()).toContain("Invited dave (ops) to test.");
    });

    it("the role picker offers scheduler disabled, reserved for scheduler-worker", async () => {
      setTTY(true);
      inputFn.mockResolvedValueOnce("dave");
      selectFn.mockImplementationOnce(choose("ops"));
      const scheduler = role("scheduler", { builtin: true, locked: true, grantable: false });
      requestFn
        .mockResolvedValueOnce([...ROLES, scheduler])
        .mockResolvedValueOnce({ name: "dave", role: "ops", code: "ixc_x", expires_at: "2026-09-26T14:05:00Z" });

      await run("users", "invite", "-o", "table");

      const choice = (selectFn.mock.calls[0]?.[0].choices as Array<{ name: string; disabled?: unknown }>).find(
        (c) => strip(c.name).startsWith("scheduler "),
      );
      expect(choice?.disabled).toBe("reserved for scheduler-worker");
    });

    it("invite with --role types only the name", async () => {
      setTTY(true);
      inputFn.mockResolvedValueOnce("dave");
      requestFn.mockResolvedValueOnce({ name: "dave", role: "admin", code: "ixc_x", expires_at: "2026-09-26T14:05:00Z" });

      await run("users", "invite", "--role", "admin", "-o", "table");

      expect(selectFn).not.toHaveBeenCalled();
      expect(requestFn.mock.calls[0]?.[2]).toMatchObject({ body: { name: "dave", role: "admin" } });
    });

    it("role chooses the user, then a role other than the current one", async () => {
      setTTY(true);
      requestFn
        .mockResolvedValueOnce(USERS)
        .mockResolvedValueOnce(ROLES)
        .mockResolvedValueOnce({ user: {}, resynced_service_accounts: [] });
      selectFn.mockImplementationOnce(choose("alice")).mockImplementationOnce(choose("admin"));

      await run("users", "role", "-o", "table");

      expect(offered(0)).toEqual([
        { name: "admin  admin, active", enabled: true },
        { name: "alice  member, active", enabled: true },
        { name: "bob  member, invited", enabled: true },
        { name: "carol  member, disabled", enabled: true },
      ]);
      expect(selectFn.mock.calls[1]?.[0].message).toBe("Role (now member)");
      expect(offered(1)).toEqual([
        { name: "member  Builds and runs agents on their own connections.", enabled: false },
        { name: "admin  Administers the instance: every scope.", enabled: true },
        { name: "ops  2 scopes", enabled: true },
      ]);
      expect(selectFn.mock.calls[1]?.[0].choices[0].disabled).toBe("current role");
      expect(requestFn).toHaveBeenLastCalledWith(
        "PATCH",
        "/auth/users/alice",
        expect.objectContaining({ body: { role: "admin" } }),
      );
      expect(stderr()).toContain("Success: alice is now admin.");
    });

    it("role with a name chooses the role; an unknown name is refused", async () => {
      setTTY(true);
      requestFn
        .mockResolvedValueOnce(USERS)
        .mockResolvedValueOnce(ROLES)
        .mockResolvedValueOnce({ user: {}, resynced_service_accounts: [] });
      selectFn.mockImplementationOnce(choose("member"));

      await run("users", "role", "admin", "-o", "table");

      expect(selectFn.mock.calls[0]?.[0].message).toBe("Role (now admin)");
      expect(requestFn).toHaveBeenLastCalledWith(
        "PATCH",
        "/auth/users/admin",
        expect.objectContaining({ body: { role: "member" } }),
      );

      requestFn.mockReset();
      selectFn.mockReset();
      requestFn.mockResolvedValueOnce(USERS);
      await run("users", "role", "zed", "-o", "table");
      expect(selectFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("User 'zed' not found.");
      expect(process.exitCode).toBe(1);
    });

    it("role offers every role to a user who holds none", async () => {
      setTTY(true);
      requestFn
        .mockResolvedValueOnce([user("devuser", null, "active")])
        .mockResolvedValueOnce(ROLES)
        .mockResolvedValueOnce({ user: {}, resynced_service_accounts: [] });
      selectFn.mockImplementationOnce(choose("devuser")).mockImplementationOnce(choose("ops"));

      await run("users", "role", "-o", "table");

      expect(offered(0).map((c) => c.name)).toEqual(["devuser  -, active"]);
      expect(selectFn.mock.calls[1]?.[0].message).toBe("Role");
      expect(offered(1).every((c) => c.enabled)).toBe(true);
      expect(requestFn).toHaveBeenLastCalledWith(
        "PATCH",
        "/auth/users/devuser",
        expect.objectContaining({ body: { role: "ops" } }),
      );
    });

    it("disable offers users not yet disabled, except you, then confirms with the plan", async () => {
      setTTY(true);
      selectFn.mockImplementationOnce(choose("bob"));
      confirmFn.mockResolvedValueOnce(true);
      requestFn.mockImplementation(async (method: string, path: string) => {
        if (path === "/auth/me") return { name: "admin" };
        if (path === "/auth/users") return USERS;
        if (path === "/auth/service-accounts?include_revoked=false") return [];
        if (path === "/connections?all=true") return [];
        if (method === "POST" && path === "/auth/users/bob:disable") {
          return { user: {}, revoked_sign_in_keys: 0, revoked_service_accounts: [], bindings: [], connections: [], schedule_owners: [] };
        }
        throw new Error(`unexpected ${method} ${path}`);
      });

      await run("users", "disable", "-o", "table");

      expect(offered().map((c) => c.name)).toEqual(["alice  member, active", "bob  member, invited"]);
      expect(confirmFn).toHaveBeenCalledTimes(1);
      expect(stderr()).toContain("Disable bob on test? This will:");
      expect(requestFn).toHaveBeenLastCalledWith("POST", "/auth/users/bob:disable");
    });

    it("disable chosen in the picker and declined changes nothing", async () => {
      setTTY(true);
      selectFn.mockImplementationOnce(choose("alice"));
      confirmFn.mockResolvedValueOnce(false);
      requestFn.mockImplementation(async (_method: string, path: string) => {
        if (path === "/auth/users") return USERS;
        return [];
      });

      await run("users", "disable", "-o", "table");

      expect(requestFn.mock.calls.some((c) => c[0] === "POST")).toBe(false);
      expect(stderr()).toContain("Nothing changed.");
    });

    it("enable offers only disabled users", async () => {
      setTTY(true);
      selectFn.mockImplementationOnce(choose("carol"));
      requestFn.mockResolvedValueOnce(USERS).mockResolvedValueOnce({ user: {} });

      await run("users", "enable", "-o", "table");

      expect(offered().map((c) => c.name)).toEqual(["carol  member, disabled"]);
      expect(requestFn).toHaveBeenLastCalledWith("POST", "/auth/users/carol:enable");
    });

    it("enable with no disabled user says so", async () => {
      setTTY(true);
      requestFn.mockResolvedValueOnce(USERS.slice(0, 3));

      await run("users", "enable", "-o", "table");

      expect(selectFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("No disabled users on test.");
      expect(process.exitCode).toBe(1);
    });

    it("reset offers users not disabled", async () => {
      setTTY(true);
      selectFn.mockImplementationOnce(choose("bob"));
      requestFn
        .mockResolvedValueOnce(USERS)
        .mockResolvedValueOnce({ name: "bob", purpose: "invite", code: "ixc_new", expires_at: "2026-09-24T15:20:00Z" });

      await run("users", "reset", "-o", "table");

      expect(offered().map((c) => c.name)).toEqual([
        "admin  admin, active",
        "alice  member, active",
        "bob  member, invited",
      ]);
      expect(requestFn).toHaveBeenLastCalledWith("POST", "/auth/users/bob:reset", expect.anything());
      expect(stdout()).toBe("    ixc_new\n");
    });

    it("Ctrl-C at the picker propagates without an error line", async () => {
      setTTY(true);
      requestFn.mockResolvedValueOnce(USERS);
      const cancelled = Object.assign(new Error("User force closed the prompt"), { name: "ExitPromptError" });
      selectFn.mockRejectedValueOnce(cancelled);

      await expect(run("users", "reset", "-o", "table")).rejects.toBe(cancelled);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(stderr()).not.toContain("Error:");
    });
  });

  describe("without a terminal, or with -o json, the argument stays required", () => {
    it.each([
      [["invite"], "Give a user name, or run in a terminal to be asked\n"],
      [["role"], "Give a user name and a role, or run in a terminal to be asked (ixora users list)\n"],
      [["disable"], "Give a user name, or run in a terminal to be asked (ixora users list)\n"],
      [["enable"], "Give a user name, or run in a terminal to be asked (ixora users list)\n"],
      [["reset"], "Give a user name, or run in a terminal to be asked (ixora users list)\n"],
    ])("users %j with no terminal errors before any request", async (args, message) => {
      setTTY(false);

      await run("users", ...args, "-o", "table");

      expect(requestFn).not.toHaveBeenCalled();
      expect(inputFn).not.toHaveBeenCalled();
      expect(selectFn).not.toHaveBeenCalled();
      expect(stderr()).toBe(`Error: ${message}`);
      expect(process.exitCode).toBe(1);
    });

    it.each([["invite"], ["disable"], ["enable"], ["reset"]])(
      "users %s with -o json in a terminal errors without a prompt",
      async (sub) => {
        setTTY(true);

        await run("users", sub, "-o", "json");

        expect(requestFn).not.toHaveBeenCalled();
        expect(inputFn).not.toHaveBeenCalled();
        expect(selectFn).not.toHaveBeenCalled();
        expect(stderr()).toContain("Give a user name, or run in a terminal to be asked");
        expect(process.exitCode).toBe(1);
      },
    );

    it("role with a name but no role, off a terminal, asks for the role", async () => {
      setTTY(false);

      await run("users", "role", "alice");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toBe(`Error: Give a role, or run in a terminal to be asked (${CLI_NAME} roles list)\n`);
    });
  });

  describe("os.agno.com email", () => {
    const issued = { name: "william.smith", role: "member", code: "ixc_x", expires_at: "2026-09-26T14:05:00Z" };

    it("invite with an email sends only the email; the server names the user", async () => {
      requestFn.mockResolvedValueOnce(issued);

      await run("users", "invite", "William.Smith@IBM.com", "-o", "table");

      expect(requestFn).toHaveBeenCalledWith(
        "POST",
        "/auth/users",
        expect.objectContaining({ body: { email: "william.smith@ibm.com" } }),
      );
      expect(stderr()).toContain("Invited william.smith (member)");
      expect(stderr()).toContain("open the instance in os.agno.com signed in as william.smith@ibm.com");
    });

    it("invite with a name and --email sends both", async () => {
      requestFn.mockResolvedValueOnce({ ...issued, name: "bill" });

      await run("users", "invite", "bill", "--email", "william.smith@ibm.com", "-o", "table");

      expect(requestFn).toHaveBeenCalledWith(
        "POST",
        "/auth/users",
        expect.objectContaining({ body: { name: "bill", email: "william.smith@ibm.com" } }),
      );
    });

    it("invite refuses an email twice and a bad email before any request", async () => {
      await run("users", "invite", "a@ibm.com", "--email", "b@ibm.com");
      expect(stderr()).toContain("Give the email once");
      await run("users", "invite", "bill", "--email", "not-an-email");
      expect(requestFn).not.toHaveBeenCalled();
    });

    it("edit sets, clears and allows", async () => {
      const edited = (over: Record<string, unknown>) => ({
        user: { ...user("admin", "admin", "active"), email: null, control_plane_allowed: false, ...over },
        resynced_service_accounts: [],
      });
      requestFn.mockResolvedValueOnce(edited({ email: "boss@ibm.com" }));
      await run("users", "edit", "admin", "--email", "Boss@IBM.com", "-o", "table");
      expect(requestFn).toHaveBeenLastCalledWith(
        "PATCH",
        "/auth/users/admin",
        expect.objectContaining({ body: { email: "boss@ibm.com" } }),
      );
      expect(stderr()).toContain("admin signs in from os.agno.com as boss@ibm.com.");
      expect(stderr()).toContain("users edit admin --allow-control-plane");

      requestFn.mockResolvedValueOnce(edited({ email: "boss@ibm.com", control_plane_allowed: true }));
      await run("users", "edit", "admin", "--allow-control-plane", "-o", "table");
      expect(requestFn).toHaveBeenLastCalledWith(
        "PATCH",
        "/auth/users/admin",
        expect.objectContaining({ body: { allow_control_plane: true } }),
      );

      requestFn.mockResolvedValueOnce(edited({}));
      await run("users", "edit", "admin", "--no-email", "-o", "table");
      expect(requestFn).toHaveBeenLastCalledWith(
        "PATCH",
        "/auth/users/admin",
        expect.objectContaining({ body: { email: null } }),
      );
      expect(stderr()).toContain("admin has no email");
    });

    it("edit with no change sends nothing", async () => {
      await run("users", "edit", "admin");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Give --email, --no-email");
    });

    it("list shows the email and the last os.agno.com sign-in", async () => {
      requestFn.mockResolvedValueOnce([
        { ...user("william.smith", "member", "active"), email: "william.smith@ibm.com", control_plane_allowed: false, control_plane_seen_at: null },
        { ...user("admin", "admin", "active"), email: "boss@ibm.com", control_plane_allowed: false, control_plane_seen_at: null },
        { ...user("alice", "member", "active"), email: null, control_plane_allowed: false, control_plane_seen_at: null },
      ]);
      await run("users", "list", "-o", "wide");
      const out = stdout();
      expect(out).toMatch(/william\.smith\s.*william\.smith@ibm\.com\s+not seen yet/);
      expect(out).toMatch(/admin\s.*boss@ibm\.com\s+not allowed \(admin\)/);
    });
  });
});
