import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `ixora users` drives /auth/users through client.request: request bodies,
// the code alone on stdout with its instructions on stderr, the disable
// confirmation built from a dry read, the disable report, and client-side
// validation before any request.

const requestFn = vi.fn();
const confirmFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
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
  input: vi.fn(),
  select: vi.fn(),
  checkbox: vi.fn(),
}));

const { APIError } = await import("@worksofadam/agentos-sdk");
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");

const BASE = ["--url", "http://test"];
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("users commands", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let ttyDesc: PropertyDescriptor | undefined;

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

  function setTTY(value: boolean): void {
    Object.defineProperty(process.stdin, "isTTY", { value, configurable: true });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    ttyDesc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    outSpy = vi.spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    errSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    if (ttyDesc) Object.defineProperty(process.stdin, "isTTY", ttyDesc);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  it("list shows role, status, last sign-in, service accounts and inviter", async () => {
    requestFn.mockResolvedValueOnce([
      { name: "alice", role: "admin", status: "active", created_at: "2026-09-20T09:00:00Z", activated_at: "2026-09-20T09:00:00Z", last_sign_in_at: "2026-09-23T14:03:10Z", service_accounts: 0, invited_by: null },
      { name: "bob", role: "member", status: "invited", created_at: "2026-09-23T14:05:00Z", activated_at: null, last_sign_in_at: null, service_accounts: 0, invited_by: "alice" },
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
      "Send bob the code and the API URL (http://test). bob redeems it with\n    ixora instances add --id test --agentos-url http://test --invite <code>\n",
    );
  });

  it("invite defaults the role to member and rejects a bad name before any request", async () => {
    requestFn.mockResolvedValueOnce({ name: "carol", role: "member", code: "ixc_x", expires_at: "2026-09-26T14:05:00Z" });
    await run("users", "invite", "carol", "-o", "json");
    expect(requestFn.mock.calls[0]?.[2]).toMatchObject({ body: { name: "carol", role: "member" } });

    requestFn.mockClear();
    await run("users", "invite", "Bad:Name");
    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr()).toContain("lowercase letters");
  });

  it("role PATCHes the role and names the revoked service accounts", async () => {
    requestFn.mockResolvedValueOnce({ user: { name: "carol", role: "member" }, revoked_service_accounts: ["deploy-bot"] });

    await run("users", "role", "carol", "member", "-o", "table");

    expect(requestFn).toHaveBeenCalledWith(
      "PATCH",
      "/auth/users/carol",
      expect.objectContaining({ body: { role: "member" } }),
    );
    expect(stderr()).toContain(
      "Success: carol is now member. Revoked 1 service account whose scopes exceed the member role: deploy-bot.\n  carol's open sessions pick up the new scopes on their next request.",
    );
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
      if (path.startsWith("/service-accounts?")) {
        return {
          data: [
            { id: "1", name: "ci-nightly", user_id: "bob", expires_at: null, revoked_at: null },
            { id: "2", name: "deploy-bot", user_id: "alice", expires_at: null, revoked_at: null },
          ],
          meta: { total_pages: 1 },
        };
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
      if (path.startsWith("/service-accounts?")) return { data: [], meta: { total_pages: 0 } };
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
});
