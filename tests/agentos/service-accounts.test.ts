import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `ixora service-accounts` (alias `sa`) drives agno's /service-accounts and
// /auth/scopes through client.request: the scope matrix, client-side scope
// validation (per-agent forms included), the create body, the checklist when
// no --scope is given in a terminal, agno's privileged refusal, list columns
// and paging, revoke by name, and rotate.

const requestFn = vi.fn();
const checkboxFn = vi.fn();
const confirmFn = vi.fn();
const inputFn = vi.fn();
const selectFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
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

vi.mock("@inquirer/prompts", () => ({
  checkbox: checkboxFn,
  confirm: confirmFn,
  password: vi.fn(),
  input: inputFn,
  select: selectFn,
}));

const { APIError } = await import("@worksofadam/agentos-sdk");
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");

const BASE = ["--url", "http://test"];
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

const cell = (scope: string, held: boolean) => ({
  scope,
  held,
  privileged: /:(write|delete)$/.test(scope) || scope.startsWith("service_accounts:"),
});

/** A member's catalog, trimmed to a few rows. */
const CATALOG = {
  resources: [
    {
      resource: "agents",
      actions: {
        read: cell("agents:read", true),
        write: cell("agents:write", false),
        delete: cell("agents:delete", false),
        run: cell("agents:run", true),
      },
    },
    { resource: "config", actions: { read: cell("config:read", true), write: cell("config:write", false) } },
    {
      resource: "sessions",
      actions: {
        read: cell("sessions:read", true),
        write: cell("sessions:write", true),
        delete: cell("sessions:delete", true),
      },
    },
    { resource: "registry", actions: { read: cell("registry:read", false) } },
    {
      resource: "service_accounts",
      actions: {
        read: cell("service_accounts:read", true),
        write: cell("service_accounts:write", true),
        delete: cell("service_accounts:delete", true),
      },
    },
  ],
};

const CREATED = {
  id: "3f0c2b1e-8a4d-4c7e-9b1f-2d6e0a7c5b90",
  name: "ci-nightly",
  principal: "sa:ci-nightly",
  user_id: "bob",
  token_prefix: "agno_pat_5vNq3Xk",
  scopes: [{ raw: "agents:run" }, { raw: "sessions:read" }],
  created_at: 1790172600,
  expires_at: 1792764600,
  last_used_at: null,
  revoked_at: null,
  created_by: "bob",
  token: "agno_pat_5vNq3XkR9tLm2WcY7bP0dJ4hF8sA1gE6uZ3iO5nK7qT",
};

function account(overrides: Record<string, unknown>): Record<string, unknown> {
  const { token: _token, ...row } = CREATED;
  return { ...row, ...overrides };
}

/** bob's active ci-nightly, alice's never-expiring deploy-bot, and bob's expired old-bot. */
const ACCOUNTS = [
  account({}),
  account({ id: "1a7f", name: "deploy-bot", principal: "sa:deploy-bot", user_id: "alice", expires_at: null }),
  account({ id: "9e2d", name: "old-bot", principal: "sa:old-bot", expires_at: 1700000000 }),
];

/** A select answer: the choice whose label starts with `label`. */
const choose =
  (label: string) =>
  async ({ choices }: { choices: Array<{ name: string; value: unknown }> }) =>
    choices.find((c) => strip(c.name).split(" ")[0] === label)?.value;
const offered = () =>
  (selectFn.mock.calls[0]?.[0].choices as Array<{ name: string }>).map((c) => strip(c.name));

describe("service-accounts commands", () => {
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

  const posted = () => requestFn.mock.calls.find((c) => c[0] === "POST")?.[2]?.body;

  beforeEach(() => {
    vi.clearAllMocks();
    requestFn.mockReset();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    ttyDesc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    errTtyDesc = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
    setTTY(false);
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

  it("scopes prints the matrix, the legend and the per-agent form", async () => {
    requestFn.mockResolvedValueOnce(CATALOG);

    await run("sa", "scopes", "-o", "table");

    expect(requestFn).toHaveBeenCalledWith("GET", "/auth/scopes");
    expect(stdout()).toBe(
      [
        "RESOURCE          READ  WRITE  DELETE  RUN",
        "agents            ✓     ·      ·       ✓",
        "config            ✓     ·      -       -",
        "sessions          ✓     ✓      ✓       -",
        "registry          ·     -      -       -",
        "service_accounts  ✓     ✓      ✓       -",
        "✓ you can grant   · you cannot grant   - not a scope",
        "WRITE, DELETE and every service_accounts scope are privileged: grant them with --allow-privileged.",
        "One agent: agents:<agent-id>:run or agents:<agent-id>:read (teams and workflows take the same form).",
        "",
      ].join("\n"),
    );
  });

  it("create validates scopes, POSTs them as grants, and prints the token once on stdout", async () => {
    requestFn.mockResolvedValueOnce(CATALOG).mockResolvedValueOnce(CREATED);

    await run(
      "service-accounts", "create", "ci-nightly",
      "--scope", "agents:run", "--scope", "sessions:read", "--expires-in-days", "30", "-o", "table",
    );

    expect(posted()).toEqual({
      name: "ci-nightly",
      scopes: [
        { scope: "agents:run", effect: "allow" },
        { scope: "sessions:read", effect: "allow" },
      ],
      expires_in_days: 30,
    });
    expect(stdout()).toBe(`  ${CREATED.token}\n`);
    expect(stderr()).toBe(
      [
        "Success: Created service account ci-nightly (principal sa:ci-nightly, owner bob), expires 2026-10-23 14:10 UTC.",
        "Token (shown once; put it in your CI secret store now):",
        "Scopes: agents:run, sessions:read",
        "Runs as sa:ci-nightly. IBM i tools use bob's connections: the agent's bindings, or bob's",
        "default connection for agents bob applied.",
        "",
      ].join("\n"),
    );
  });

  it("create accepts the per-agent form of a listed scope", async () => {
    requestFn.mockResolvedValueOnce(CATALOG).mockResolvedValueOnce({
      ...CREATED,
      name: "orders-portal",
      scopes: [{ raw: "agents:order-status:run" }],
    });

    await run("sa", "create", "orders-portal", "--scope", "agents:order-status:run", "-o", "json");

    expect(posted()).toMatchObject({ scopes: [{ scope: "agents:order-status:run", effect: "allow" }] });
  });

  it.each(["agnets:run", "agents:x:y:run", "config:x:read", "registry:write"])(
    "create refuses the unknown scope %s before minting",
    async (scope) => {
      requestFn.mockResolvedValueOnce(CATALOG);

      await run("sa", "create", "ci-x", "--scope", scope);

      expect(requestFn.mock.calls.some((c) => c[0] === "POST")).toBe(false);
      expect(stderr()).toBe(
        `Error: Unknown scope '${scope}'. List the scopes you can grant with: ixora sa scopes\n`,
      );
      expect(process.exitCode).toBe(1);
    },
  );

  it("create with --never-expires and --allow-privileged sends both flags", async () => {
    requestFn.mockResolvedValueOnce(CATALOG).mockResolvedValueOnce({ ...CREATED, expires_at: null });

    await run("sa", "create", "ci-bind", "--scope", "sessions:write", "--allow-privileged", "--never-expires", "-o", "json");

    expect(posted()).toEqual({
      name: "ci-bind",
      scopes: [{ scope: "sessions:write", effect: "allow" }],
      allow_privileged_scopes: true,
      never_expires: true,
    });
  });

  it("create without --scope, off a terminal, sends no scopes (agno's defaults)", async () => {
    requestFn.mockResolvedValueOnce(CREATED);

    await run("sa", "create", "ci-nightly", "-o", "json");

    expect(requestFn).toHaveBeenCalledTimes(1);
    expect(posted()).toEqual({ name: "ci-nightly" });
  });

  it("create without --scope in a terminal offers only the held, non-privileged cells", async () => {
    setTTY(true);
    checkboxFn.mockResolvedValueOnce(["agents:run"]);
    requestFn.mockResolvedValueOnce(CATALOG).mockResolvedValueOnce(CREATED);

    await run("sa", "create", "ci-nightly", "-o", "json");

    expect(checkboxFn.mock.calls[0]?.[0].choices.map((c: { value: string }) => c.value)).toEqual([
      "agents:read",
      "agents:run",
      "config:read",
      "sessions:read",
    ]);
    expect(posted()).toMatchObject({ scopes: [{ scope: "agents:run", effect: "allow" }] });
  });

  it("create prints agno's privileged refusal with the flag that allows it", async () => {
    requestFn.mockResolvedValueOnce(CATALOG).mockRejectedValueOnce(
      new APIError(
        400,
        "Privileged scope(s) require allow_privileged_scopes=true: sessions:write. Privileged tokens must be deliberate, never accidental.",
      ),
    );

    await run("sa", "create", "ci-bind", "--scope", "sessions:write");

    expect(stderr()).toBe(
      "Error: Privileged scope(s) require allow_privileged_scopes=true: sessions:write. Privileged tokens must be deliberate, never accidental. (400)\n  Re-run with --allow-privileged.\n",
    );
    expect(process.exitCode).toBe(1);
  });

  it("create prints agno's grant refusal verbatim with its status", async () => {
    requestFn.mockResolvedValueOnce(CATALOG).mockRejectedValueOnce(
      new APIError(403, "Cannot grant scope(s) you do not hold: config:write"),
    );

    await run("sa", "create", "ci-cfg", "--scope", "config:write", "--allow-privileged");

    expect(stderr()).toBe("Error: Cannot grant scope(s) you do not hold: config:write (403)\n");
  });

  it("list pages through every account; an admin sees OWNER, --all adds STATUS", async () => {
    requestFn.mockImplementation(async (_method: string, path: string) => {
      if (path === "/auth/me") return { name: "alice", scopes: ["agent_os:admin"] };
      const page = Number(new URL(`http://x${path}`).searchParams.get("page"));
      return page === 1
        ? { data: [account({ name: "ci-nightly", revoked_at: 1790200000 })], meta: { total_pages: 2 } }
        : { data: [account({ id: "1a7f", name: "deploy-bot", user_id: "alice", expires_at: null })], meta: { total_pages: 2 } };
    });

    // Two hours after the fixture's created_at (2026-09-23 14:10 UTC).
    vi.setSystemTime(new Date("2026-09-23T16:10:00Z"));
    await run("sa", "list", "--all", "-o", "table");
    vi.useRealTimers();

    const paths = requestFn.mock.calls.map((c) => c[1]);
    expect(paths).toContain("/service-accounts?include_revoked=true&limit=100&page=1");
    expect(paths).toContain("/service-accounts?include_revoked=true&limit=100&page=2");
    const out = stdout();
    expect(out).toMatch(/OWNER.*NAME.*TOKEN.*ACCOUNT-ID.*CREATED AT.*LAST USED.*EXPIRES.*STATUS/);
    expect(out).toMatch(/bob.*ci-nightly.*agno_pat_5vNq3Xk.*2h ago.*-.*in 29d.*revoked/);
    expect(out).toMatch(/alice.*deploy-bot.*never.*active/);
  });

  it("list for a member hides revoked accounts and has no OWNER column", async () => {
    requestFn.mockImplementation(async (_method: string, path: string) =>
      path === "/auth/me"
        ? { name: "bob", scopes: ["agents:run"] }
        : { data: [account({})], meta: { total_pages: 1 } },
    );

    await run("sa", "list", "-o", "table");

    expect(requestFn.mock.calls.map((c) => c[1])).toContain(
      "/service-accounts?include_revoked=false&limit=100&page=1",
    );
    expect(stdout()).not.toContain("OWNER");
    expect(stdout()).not.toContain("STATUS");
  });

  it("revoke resolves the name among active accounts and DELETEs by id", async () => {
    requestFn
      .mockResolvedValueOnce({ data: [account({})], meta: { total_pages: 1 } })
      .mockResolvedValueOnce(undefined);

    await run("sa", "revoke", "ci-nightly", "-o", "table");

    expect(requestFn).toHaveBeenLastCalledWith("DELETE", `/service-accounts/${CREATED.id}`);
    expect(stderr()).toBe(
      "Success: Revoked ci-nightly (sa:ci-nightly). Its token is refused from now on; schedules it created stop firing.\n",
    );
  });

  it("revoke of an unknown name sends no DELETE", async () => {
    requestFn.mockResolvedValueOnce({ data: [], meta: { total_pages: 0 } });

    await run("sa", "revoke", "nope");

    expect(requestFn.mock.calls.some((c) => c[0] === "DELETE")).toBe(false);
    expect(stderr()).toContain("No active service account 'nope'");
  });

  it("rotate revokes, then re-mints with the same scopes and lifetime", async () => {
    requestFn.mockImplementation(async (method: string, path: string) => {
      if (path === "/auth/me") return { name: "bob", scopes: [] };
      if (method === "GET") {
        return {
          data: [account({ scopes: [{ raw: "agents:run" }, { raw: "sessions:write" }] })],
          meta: { total_pages: 1 },
        };
      }
      if (method === "DELETE") return undefined;
      return { ...CREATED, created_at: 1790175720, expires_at: 1792767720 };
    });

    await run("sa", "rotate", "ci-nightly", "-o", "table");

    const methods = requestFn.mock.calls.filter((c) => c[0] !== "GET").map((c) => c[0]);
    expect(methods).toEqual(["DELETE", "POST"]);
    expect(posted()).toEqual({
      name: "ci-nightly",
      scopes: [
        { scope: "agents:run", effect: "allow" },
        { scope: "sessions:write", effect: "allow" },
      ],
      allow_privileged_scopes: true,
      expires_in_days: 30,
    });
    expect(stdout()).toBe(`  ${CREATED.token}\n`);
    expect(stderr()).toBe(
      "Success: Rotated ci-nightly (still sa:ci-nightly, owner bob), expires 2026-10-23 15:02 UTC.\nToken (shown once):\n",
    );
  });

  it("rotate refuses another owner's account before revoking it", async () => {
    requestFn.mockImplementation(async (_method: string, path: string) =>
      path === "/auth/me"
        ? { name: "alice", scopes: ["agent_os:admin"] }
        : { data: [account({})], meta: { total_pages: 1 } },
    );

    await run("sa", "rotate", "ci-nightly");

    expect(requestFn.mock.calls.some((c) => c[0] === "DELETE")).toBe(false);
    expect(stderr()).toContain("Only bob can rotate ci-nightly");
    expect(process.exitCode).toBe(1);
  });

  it("revoke by name asks for no confirmation", async () => {
    requestFn
      .mockResolvedValueOnce({ data: [account({})], meta: { total_pages: 1 } })
      .mockResolvedValueOnce(undefined);

    await run("sa", "revoke", "ci-nightly", "-o", "table");

    expect(confirmFn).not.toHaveBeenCalled();
    expect(requestFn).toHaveBeenLastCalledWith("DELETE", `/service-accounts/${CREATED.id}`);
  });

  describe("in a terminal, a missing argument is chosen or typed", () => {
    it("create types the name, then offers the scope checklist", async () => {
      setTTY(true);
      inputFn.mockResolvedValueOnce("ci-nightly");
      checkboxFn.mockResolvedValueOnce(["agents:run"]);
      requestFn.mockResolvedValueOnce(CATALOG).mockResolvedValueOnce(CREATED);

      await run("sa", "create", "-o", "table");

      const check = inputFn.mock.calls[0]?.[0].validate as (v: string) => true | string;
      expect(check("Bad.Name")).toContain("lowercase letters");
      expect(check("ci-nightly")).toBe(true);
      expect(checkboxFn).toHaveBeenCalledTimes(1);
      expect(posted()).toEqual({ name: "ci-nightly", scopes: [{ scope: "agents:run", effect: "allow" }] });
      expect(stdout()).toBe(`  ${CREATED.token}\n`);
    });

    it("revoke offers the active accounts with their owner, confirms, then DELETEs", async () => {
      setTTY(true);
      vi.setSystemTime(new Date("2026-09-23T16:10:00Z"));
      selectFn.mockImplementationOnce(choose("deploy-bot"));
      confirmFn.mockResolvedValueOnce(true);
      requestFn
        .mockResolvedValueOnce({ data: ACCOUNTS, meta: { total_pages: 1 } })
        .mockResolvedValueOnce(undefined);

      await run("sa", "revoke", "-o", "table");
      vi.useRealTimers();

      expect(offered()).toEqual([
        "ci-nightly  owner bob, expires 2026-10-23 14:10 UTC",
        "deploy-bot  owner alice, never expires",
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
      requestFn.mockResolvedValueOnce({ data: ACCOUNTS, meta: { total_pages: 1 } });

      await run("sa", "revoke", "-o", "table");

      expect(requestFn.mock.calls.some((c) => c[0] === "DELETE")).toBe(false);
      expect(stderr()).toBe("Nothing changed.\n");
      expect(process.exitCode).toBe(0);
    });

    it("revoke with no active account says to create one", async () => {
      setTTY(true);
      requestFn.mockResolvedValueOnce({ data: [], meta: { total_pages: 0 } });

      await run("sa", "revoke", "-o", "table");

      expect(selectFn).not.toHaveBeenCalled();
      expect(stderr()).toBe("Error: No active service accounts on test. Create one first: ixora sa create\n");
      expect(process.exitCode).toBe(1);
    });

    it("rotate offers only your own active accounts", async () => {
      setTTY(true);
      vi.setSystemTime(new Date("2026-09-23T16:10:00Z"));
      selectFn.mockImplementationOnce(choose("ci-nightly"));
      requestFn.mockImplementation(async (method: string, path: string) => {
        if (path === "/auth/me") return { name: "bob", scopes: [] };
        if (method === "GET") return { data: ACCOUNTS, meta: { total_pages: 1 } };
        if (method === "DELETE") return undefined;
        return CREATED;
      });

      await run("sa", "rotate", "-o", "table");
      vi.useRealTimers();

      expect(offered()).toEqual(["ci-nightly  owner bob, expires 2026-10-23 14:10 UTC"]);
      expect(confirmFn).not.toHaveBeenCalled();
      expect(requestFn.mock.calls.filter((c) => c[0] !== "GET").map((c) => c[0])).toEqual(["DELETE", "POST"]);
      expect(posted()).toMatchObject({ name: "ci-nightly" });
    });

    it("rotate with none of your own says to create one", async () => {
      setTTY(true);
      requestFn.mockImplementation(async (_method: string, path: string) =>
        path === "/auth/me"
          ? { name: "carol", scopes: [] }
          : { data: ACCOUNTS, meta: { total_pages: 1 } },
      );

      await run("sa", "rotate", "-o", "table");

      expect(selectFn).not.toHaveBeenCalled();
      expect(requestFn.mock.calls.some((c) => c[0] === "DELETE")).toBe(false);
      expect(stderr()).toBe(
        "Error: You have no active service accounts on test. Create one first: ixora sa create\n",
      );
    });

    it("Ctrl-C at the revoke picker propagates and revokes nothing", async () => {
      setTTY(true);
      requestFn.mockResolvedValueOnce({ data: ACCOUNTS, meta: { total_pages: 1 } });
      const cancelled = Object.assign(new Error("User force closed the prompt"), { name: "ExitPromptError" });
      selectFn.mockRejectedValueOnce(cancelled);

      await expect(run("sa", "revoke", "-o", "table")).rejects.toBe(cancelled);

      expect(requestFn.mock.calls.some((c) => c[0] === "DELETE")).toBe(false);
      expect(stderr()).not.toContain("Error:");
    });
  });

  describe("without a terminal, or with -o json, the argument stays required", () => {
    it.each([
      [["create"], "Give an account name, or run in a terminal to be asked\n"],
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

    it.each([["create"], ["revoke"], ["rotate"]])(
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
  });
});
