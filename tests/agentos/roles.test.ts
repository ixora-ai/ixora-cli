import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// `ixora roles` drives /auth/roles and /auth/scopes through client.request:
// the list and detail tables and their JSON, the scope matrix for what you
// hold or what a role grants, create and edit bodies (the full computed
// list), client-side scope checks, the pickers and confirmations in a
// terminal and the errors off one, the privileged-addition confirmation, the
// role_in_use holders, and reset.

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
  scopes: ["agents:read"],
  users: 0,
  service_accounts: 0,
  grantable: true,
  ...overrides,
});

const ADMIN = role({
  name: "admin",
  description: "Full access.",
  builtin: true,
  locked: true,
  privileged: true,
  scopes: ["agent_os:admin"],
  users: 1,
});
const MEMBER = role({
  name: "member",
  description: "Builds and runs agents on their own connections.",
  builtin: true,
  default: true,
  privileged: true,
  scopes: ["agents:delete", "agents:read", "agents:run", "sessions:read"],
  users: 3,
  service_accounts: 1,
});
const OPS = role({
  name: "ops",
  scopes: ["agents:ops-agent:run", "agents:read", "agents:run"],
  users: 2,
  service_accounts: 2,
});
/** The locked role the instance's scheduler-worker account holds. */
const SCHEDULER = role({
  name: "scheduler",
  description: "Fires schedules and Routines as the instance's scheduler-worker account.",
  builtin: true,
  locked: true,
  scopes: ["schedules:read", "schedules:write", "teams:superagent:run"],
  users: 0,
  service_accounts: 1,
  grantable: false,
});
const ROLES = [ADMIN, MEMBER, OPS];

const RESERVED = new Set(["config:write", "users:write", "users:delete"]);
const cell = (scope: string, held = true) => ({
  scope,
  held,
  privileged: /:(write|delete)$/.test(scope) || scope.startsWith("service_accounts:"),
  reserved: RESERVED.has(scope),
});

/** An admin's catalog, trimmed to a few rows. */
const CATALOG = {
  resources: [
    {
      resource: "agents",
      actions: {
        read: cell("agents:read"),
        write: cell("agents:write"),
        delete: cell("agents:delete"),
        run: cell("agents:run"),
      },
    },
    { resource: "config", actions: { read: cell("config:read"), write: cell("config:write") } },
    {
      resource: "sessions",
      actions: { read: cell("sessions:read"), write: cell("sessions:write", false), delete: cell("sessions:delete") },
    },
    {
      resource: "users",
      actions: { read: cell("users:read"), write: cell("users:write"), delete: cell("users:delete") },
    },
    {
      resource: "service_accounts",
      actions: {
        read: cell("service_accounts:read"),
        write: cell("service_accounts:write"),
        delete: cell("service_accounts:delete"),
      },
    },
  ],
};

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

describe("roles commands", () => {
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

  /** Answer requests by method and path, from `routes` keyed `METHOD /path`. */
  function serve(routes: Record<string, unknown>): void {
    requestFn.mockImplementation(async (method: string, path: string) => {
      const answer = routes[`${method} ${path}`];
      if (answer === undefined && !(`${method} ${path}` in routes)) throw new Error(`unrouted ${method} ${path}`);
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
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  describe("list", () => {
    it("prints a table: locked admin, ✓ for default and grantable, - for hidden holder counts", async () => {
      requestFn.mockResolvedValueOnce([
        ADMIN,
        { ...MEMBER, users: null, service_accounts: null },
        { ...OPS, grantable: false },
      ]);

      await run("roles", "list", "-o", "table");

      expect(requestFn).toHaveBeenCalledWith("GET", "/auth/roles");
      const out = stdout();
      expect(out).toMatch(/NAME\s+DEFAULT\s+SCOPES\s+USERS\s+SERVICE ACCOUNTS\s+GRANTABLE\s+DESCRIPTION/);
      expect(out).toMatch(/admin \(locked\)\s+1\s+1\s+0\s+✓\s+Full access\./);
      expect(out).toMatch(/member\s+✓\s+4\s+-\s+-\s+✓\s+Builds and runs agents/);
      expect(out).toMatch(/ops\s+3\s+2\s+2\s+-$/m);
    });

    it("shows the scheduler role as locked, like the admin role", async () => {
      requestFn.mockResolvedValueOnce([ADMIN, MEMBER, SCHEDULER]);

      await run("roles", "list", "-o", "table");

      expect(stdout()).toMatch(/scheduler \(locked\)\s+3\s+0\s+1\s+Fires schedules/);
    });

    it("emits the {data} envelope of role objects as JSON", async () => {
      requestFn.mockResolvedValueOnce(ROLES);

      await run("roles", "list", "-o", "json");

      expect(JSON.parse(stdout())).toEqual({ data: ROLES });
    });

    it("projects fields with --json as a flat array", async () => {
      requestFn.mockResolvedValueOnce(ROLES);

      await run("roles", "list", "--json", "name,default");

      expect(JSON.parse(stdout())).toEqual([
        { name: "admin", default: false },
        { name: "member", default: true },
        { name: "ops", default: false },
      ]);
    });
  });

  describe("show", () => {
    it("prints the detail rows, the grant matrix and the per-resource scopes", async () => {
      serve({ "GET /auth/roles/ops": OPS, "GET /auth/scopes": CATALOG });

      await run("roles", "show", "ops", "-o", "table");

      expect(stdout()).toBe(
        [
          "Name:              ops",
          "Description:       -",
          "Built in:          no",
          "Default:           no",
          "Users:             2",
          "Service accounts:  2",
          "You can grant:     yes",
          "",
          "RESOURCE          READ  WRITE  DELETE  RUN",
          "agents            ✓     ·      ·       ✓",
          "config            ·     ·      -       -",
          "sessions          ·     ·      ·       -",
          "users             ·     ·      ·       -",
          "service_accounts  ·     ·      ·       -",
          "✓ granted   · not granted   - not a scope",
          "Per resource: agents:ops-agent:run",
          "",
        ].join("\n"),
      );
    });

    it("shows the admin role as locked and every cell granted", async () => {
      serve({ "GET /auth/roles/admin": ADMIN, "GET /auth/scopes": CATALOG });

      await run("roles", "show", "admin", "-o", "table");

      const out = stdout();
      expect(out).toContain("Built in:          yes (locked)");
      expect(out).toContain("agents            ✓     ✓      ✓       ✓");
      expect(out).toContain("config            ✓     ✓      -       -");
      expect(out).not.toMatch(/^\w+\s+.*·/m);
    });

    it("prints the role object as JSON without reading the catalog", async () => {
      requestFn.mockResolvedValueOnce(MEMBER);

      await run("roles", "show", "member", "-o", "json");

      expect(JSON.parse(stdout())).toEqual(MEMBER);
      expect(requestFn).toHaveBeenCalledTimes(1);
    });

    it("shows - for the holder counts a non-admin cannot see", async () => {
      serve({
        "GET /auth/roles/member": { ...MEMBER, users: null, service_accounts: null, grantable: false },
        "GET /auth/scopes": CATALOG,
      });

      await run("roles", "show", "member", "-o", "table");

      expect(stdout()).toContain("Users:             -");
      expect(stdout()).toContain("Service accounts:  -");
      expect(stdout()).toContain("You can grant:     no");
    });

    it("chooses the role in a terminal when no name is given, starting on the default", async () => {
      setTTY(true);
      selectFn.mockImplementation(choose("ops"));
      serve({ "GET /auth/roles": ROLES, "GET /auth/roles/ops": OPS, "GET /auth/scopes": CATALOG });

      await run("roles", "show", "-o", "table");

      expect(offered()).toEqual([
        { name: "admin  Full access.", enabled: true },
        { name: "member  Builds and runs agents on their own connections.", enabled: true },
        { name: "ops  3 scopes", enabled: true },
      ]);
      const prompt = selectFn.mock.calls[0]?.[0];
      expect(prompt.default).toBe(prompt.choices[1].value);
      expect(prompt.default.name).toBe("member");
      expect(requestFn).toHaveBeenCalledWith("GET", "/auth/roles/ops");
    });

    it("without a name and off a terminal names the argument and sends nothing", async () => {
      await run("roles", "show", "-o", "table");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toBe(`Error: Give a role name, or run in a terminal to be asked (${CLI_NAME} roles list)\n`);
      expect(process.exitCode).toBe(1);
    });

    it("prints the server's refusal for an unknown role with its status and id", async () => {
      requestFn.mockRejectedValueOnce(
        new APIError(404, "No role 'nope'. List roles with `ixora roles list`.", undefined, undefined, {
          errorId: "role_not_found",
        }),
      );

      await run("roles", "show", "nope", "-o", "table");

      expect(stderr()).toBe("Error: No role 'nope'. List roles with `ixora roles list`. (404 role_not_found)\n");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("scopes", () => {
    const FOOTER = [
      "WRITE, DELETE and every service_accounts scope are privileged: a service account gets them only with --allow-privileged.",
      "users:write, users:delete, config:write, vault:write and vault:delete belong to the admin role only.",
      "One agent: agents:<agent-id>:run (teams and workflows take the same form).",
      "",
    ];

    it("marks what the caller holds", async () => {
      requestFn.mockResolvedValueOnce(CATALOG);

      await run("roles", "scopes", "-o", "table");

      expect(requestFn).toHaveBeenCalledWith("GET", "/auth/scopes");
      expect(stdout()).toBe(
        [
          "RESOURCE          READ  WRITE  DELETE  RUN",
          "agents            ✓     ✓      ✓       ✓",
          "config            ✓     ✓      -       -",
          "sessions          ✓     ·      ✓       -",
          "users             ✓     ✓      ✓       -",
          "service_accounts  ✓     ✓      ✓       -",
          "✓ you hold it   · you do not   - not a scope",
          ...FOOTER,
        ].join("\n"),
      );
    });

    it("without --role reads only GET /auth/scopes, the one roles request an instance without authentication answers", async () => {
      requestFn.mockResolvedValueOnce(CATALOG);

      await run("roles", "scopes", "-o", "table");

      expect(requestFn.mock.calls.map(([method, path]) => `${method} ${path}`)).toEqual(["GET /auth/scopes"]);
    });

    it("with --role marks what the role grants and lists its per-agent scopes", async () => {
      serve({ "GET /auth/scopes": CATALOG, "GET /auth/roles/ops": OPS });

      await run("roles", "scopes", "--role", "ops", "-o", "table");

      expect(stdout()).toBe(
        [
          "RESOURCE          READ  WRITE  DELETE  RUN",
          "agents            ✓     ·      ·       ✓",
          "config            ·     ·      -       -",
          "sessions          ·     ·      ·       -",
          "users             ·     ·      ·       -",
          "service_accounts  ·     ·      ·       -",
          "✓ ops grants it   · it does not   - not a scope",
          "Per resource: agents:ops-agent:run",
          ...FOOTER,
        ].join("\n"),
      );
    });

    it("prints the catalog object as JSON, and still refuses an unknown --role", async () => {
      requestFn.mockResolvedValueOnce(CATALOG);
      await run("roles", "scopes", "-o", "json");
      expect(JSON.parse(stdout())).toEqual(CATALOG);

      requestFn.mockReset();
      serve({
        "GET /auth/scopes": CATALOG,
        "GET /auth/roles/nope": new APIError(404, "No role 'nope'.", undefined, undefined, { errorId: "role_not_found" }),
      });
      await run("roles", "scopes", "--role", "nope", "-o", "json");
      expect(stderr()).toBe("Error: No role 'nope'. (404 role_not_found)\n");
    });
  });

  describe("the samples in docs/runtime/roles.md", () => {
    // The instance's scope matrix (ixora auth/scopes.py): the cells some route
    // requires, as r, w, d and x for read, write, delete and run, in row order.
    const CELLS: Record<string, string> = {
      agents: "rwdx", approvals: "rwd", components: "rwd", config: "rw", evals: "rwd", knowledge: "rwd",
      learnings: "rwd", memories: "rwd", metrics: "rw", registry: "r", schedules: "rwd", service_accounts: "rwd",
      sessions: "rwd", teams: "rwdx", traces: "r", workflows: "rwdx", connections: "rwdx", skills: "rwd",
      toolkits: "rwd", users: "rwd", vault: "rwd",
    };
    // The shipped member role (ixora auth/roles.py), the caller in the sample.
    const MEMBER_SCOPES = [
      "agents:delete", "agents:read", "agents:run", "approvals:read", "approvals:write", "components:delete",
      "components:read", "components:write", "config:read", "connections:delete", "connections:read",
      "connections:run", "connections:write", "evals:delete", "evals:read", "evals:write", "knowledge:delete",
      "knowledge:read", "knowledge:write", "learnings:delete", "learnings:read", "learnings:write",
      "memories:delete", "memories:read", "memories:write", "metrics:read", "schedules:delete", "schedules:read",
      "schedules:write", "service_accounts:delete", "service_accounts:read", "service_accounts:write",
      "sessions:delete", "sessions:read", "sessions:write", "skills:delete", "skills:read", "skills:write",
      "teams:read", "teams:run", "toolkits:delete", "toolkits:read", "toolkits:write", "traces:read",
      "workflows:read", "workflows:run",
    ];
    const ACTION_LETTERS = { read: "r", write: "w", delete: "d", run: "x" } as const;
    const instanceCatalog = (held: (scope: string) => boolean) => ({
      resources: Object.entries(CELLS).map(([resource, letters]) => ({
        resource,
        actions: Object.fromEntries(
          Object.entries(ACTION_LETTERS)
            .filter(([, letter]) => letters.includes(letter))
            .map(([action]) => [action, cell(`${resource}:${action}`, held(`${resource}:${action}`))]),
        ),
      })),
    });

    const page = readFileSync(join(fileURLToPath(import.meta.url), "..", "..", "..", "docs/runtime/roles.md"), "utf8");
    /** What the page shows under `$ <command>`, up to the end of its code block. */
    const sample = (command: string): string => page.split(`$ ${command}\n`)[1]?.split("```")[0] ?? "";

    it("shows `roles scopes` as the CLI prints a member's matrix, with a `-` only where no scope exists", async () => {
      requestFn.mockResolvedValueOnce(instanceCatalog((scope) => MEMBER_SCOPES.includes(scope)));

      await run("roles", "scopes", "-o", "table");

      expect(sample("ixora roles scopes -i prod")).not.toBe("");
      expect(stdout()).toBe(sample("ixora roles scopes -i prod"));
    });

    it("shows `roles show` as the CLI prints a role that holds one agent's scopes", async () => {
      serve({
        "GET /auth/roles/orders-portal": role({
          name: "orders-portal",
          description: "The orders portal runs one agent.",
          scopes: ["agents:order-holds:read", "agents:order-holds:run"],
          service_accounts: 1,
        }),
        "GET /auth/scopes": instanceCatalog(() => false),
      });

      await run("roles", "show", "orders-portal", "-o", "table");

      expect(sample("ixora roles show orders-portal -i prod")).not.toBe("");
      expect(stdout()).toBe(sample("ixora roles show orders-portal -i prod"));
    });
  });

  describe("create", () => {
    it("checks the scopes against the catalog, then POSTs the name, scopes and description", async () => {
      serve({ "GET /auth/scopes": CATALOG, "POST /auth/roles": role({ scopes: ["agents:read", "agents:run"] }) });

      await run(
        "roles", "create", "ops",
        "--scope", "agents:read", "--scope", "agents:run", "--description", "On-call operators",
        "-o", "table",
      );

      expect(body("POST")).toEqual({
        name: "ops",
        scopes: ["agents:read", "agents:run"],
        description: "On-call operators",
      });
      expect(requests("POST")[0]?.[1]).toBe("/auth/roles");
      expect(stderr()).toBe(
        `Success: Created role ops with 2 scopes. Assign it: \`${CLI_NAME} users role <user> ops\` or \`${CLI_NAME} sa create <account> --role ops\`.\n`,
      );
    });

    it("prints the created role object as JSON", async () => {
      const created = role({ scopes: ["agents:read"] });
      serve({ "GET /auth/scopes": CATALOG, "POST /auth/roles": created });

      await run("roles", "create", "ops", "--scope", "agents:read", "-o", "json");

      expect(JSON.parse(stdout())).toEqual(created);
      expect(body("POST")).toEqual({ name: "ops", scopes: ["agents:read"] });
    });

    it("accepts a per-agent scope and sends agents:*:run in its stored form, once", async () => {
      serve({ "GET /auth/scopes": CATALOG, "POST /auth/roles": role({}) });

      await run(
        "roles", "create", "ops",
        "--scope", "agents:ops-agent:run", "--scope", "agents:*:run", "--scope", "agents:run", "--scope", "agents:ops-agent:run",
        "-o", "json",
      );

      expect(body("POST")).toEqual({ name: "ops", scopes: ["agents:ops-agent:run", "agents:run"] });
    });

    it.each(["agnets:run", "agents:x:y:run", "config:x:read", "registry:write", "agents: :run"])(
      "refuses the unknown scope %s before any write",
      async (scope) => {
        serve({ "GET /auth/scopes": CATALOG });

        await run("roles", "create", "ops", "--scope", scope);

        expect(requests("POST")).toHaveLength(0);
        expect(stderr()).toBe(`Error: Unknown scope '${scope}'. List the scopes with: ${CLI_NAME} roles scopes\n`);
        expect(process.exitCode).toBe(1);
      },
    );

    it.each(["agent_os:admin", "users:write", "config:write"])(
      "refuses %s: it belongs to the admin role only",
      async (scope) => {
        serve({ "GET /auth/scopes": CATALOG });

        await run("roles", "create", "ops", "--scope", "agents:read", "--scope", scope);

        expect(requests("POST")).toHaveLength(0);
        expect(stderr()).toBe(`Error: ${scope} belongs to the admin role only.\n`);
        expect(process.exitCode).toBe(1);
      },
    );

    it("without --scope and off a terminal says how to pass them, before any request", async () => {
      await run("roles", "create", "ops");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toBe(`Error: Pass --scope <scope>, repeatable. List them with \`${CLI_NAME} roles scopes\`.\n`);
      expect(process.exitCode).toBe(1);
    });

    it("without --scope in a terminal offers every cell but the reserved ones, at least one required", async () => {
      setTTY(true);
      checkboxFn.mockResolvedValueOnce(["agents:run", "sessions:read"]);
      serve({ "GET /auth/scopes": CATALOG, "POST /auth/roles": role({}) });

      await run("roles", "create", "ops", "-o", "table");

      const prompt = checkboxFn.mock.calls[0]?.[0];
      expect(prompt.required).toBe(true);
      expect(prompt.choices.map((c: { value: string }) => c.value)).toEqual([
        "agents:read", "agents:write", "agents:delete", "agents:run",
        "config:read",
        "sessions:read", "sessions:write", "sessions:delete",
        "users:read",
        "service_accounts:read", "service_accounts:write", "service_accounts:delete",
      ]);
      expect(body("POST")).toEqual({ name: "ops", scopes: ["agents:run", "sessions:read"] });
    });

    it.each(["Ops", "1ops", "ops team", "a".repeat(33)])("refuses the name %j before any request", async (name) => {
      await run("roles", "create", name, "--scope", "agents:read");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toMatch(/^Error: .*Use 1-32 lowercase letters, digits, '_' or '-', starting with a letter\./);
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it.each(["admin", "member"])("refuses the built-in name %s and points at reset", async (name) => {
      await run("roles", "create", name, "--scope", "agents:read");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain(`${name} is built in. Restore a deleted member with \`${CLI_NAME} roles reset member\`.`);
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it("refuses the built-in name scheduler", async () => {
      await run("roles", "create", "scheduler", "--scope", "agents:read");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("scheduler is built in: the instance's scheduler-worker account holds it.");
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it("prints the server's refusal for a name that exists", async () => {
      serve({
        "GET /auth/scopes": CATALOG,
        "POST /auth/roles": new APIError(409, "Role 'ops' exists. Change it with `ixora roles edit ops`.", undefined, undefined, {
          errorId: "role_exists",
        }),
      });

      await run("roles", "create", "ops", "--scope", "agents:read");

      expect(stderr()).toBe("Error: Role 'ops' exists. Change it with `ixora roles edit ops`. (409 role_exists)\n");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("edit", () => {
    const changed = (scopes: string[], resynced: string[] = []) => ({
      role: { ...OPS, scopes },
      resynced_service_accounts: resynced,
    });

    it("--add and --remove send the computed full list and report the diff and re-scoped accounts", async () => {
      serve({
        "GET /auth/roles/ops": OPS,
        "GET /auth/scopes": CATALOG,
        "PATCH /auth/roles/ops": changed(["agents:ops-agent:run", "agents:run", "sessions:read"], ["ci-nightly", "deploy-bot"]),
      });

      await run("roles", "edit", "ops", "--add", "sessions:read", "--remove", "agents:read", "-o", "table");

      expect(body("PATCH")).toEqual({ scopes: ["agents:ops-agent:run", "agents:run", "sessions:read"] });
      expect(stderr()).toBe(
        [
          "Success: Updated ops: 3 scopes (+1 −1).",
          "  Re-scoped 2 service accounts: ci-nightly, deploy-bot.",
          "",
        ].join("\n"),
      );
    });

    it("--remove alone reads no catalog", async () => {
      serve({ "GET /auth/roles/ops": OPS, "PATCH /auth/roles/ops": changed(["agents:read", "agents:run"]) });

      await run("roles", "edit", "ops", "--remove", "agents:ops-agent:run", "-o", "json");

      expect(requestFn.mock.calls.map((c) => c[1])).toEqual(["/auth/roles/ops", "/auth/roles/ops"]);
      expect(body("PATCH")).toEqual({ scopes: ["agents:read", "agents:run"] });
    });

    it("--scope replaces the list", async () => {
      serve({
        "GET /auth/roles/ops": OPS,
        "GET /auth/scopes": CATALOG,
        "PATCH /auth/roles/ops": changed(["sessions:read", "agents:read"]),
      });

      await run("roles", "edit", "ops", "--scope", "sessions:read", "--scope", "agents:read", "-o", "table");

      expect(body("PATCH")).toEqual({ scopes: ["sessions:read", "agents:read"] });
      expect(stderr()).toBe("Success: Updated ops: 2 scopes (+1 −2).\n");
    });

    it("--scope with --add or --remove is a conflict and sends nothing", async () => {
      await run("roles", "edit", "ops", "--scope", "agents:read", "--add", "sessions:read");
      await run("roles", "edit", "ops", "--scope", "agents:read", "--remove", "agents:run");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toMatch(/^Error: option '--scope <scope>' cannot be used with option '--add <scope>'/m);
      expect(stderr()).toMatch(/^Error: option '--scope <scope>' cannot be used with option '--remove <scope>'/m);
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it("checks added scopes against the catalog, not the ones the role holds", async () => {
      serve({ "GET /auth/roles/ops": OPS, "GET /auth/scopes": CATALOG });

      await run("roles", "edit", "ops", "--add", "registry:read");
      expect(stderr()).toBe(`Error: Unknown scope 'registry:read'. List the scopes with: ${CLI_NAME} roles scopes\n`);

      errSpy.mockClear();
      await run("roles", "edit", "ops", "--add", "users:write");
      expect(stderr()).toBe("Error: users:write belongs to the admin role only.\n");
      expect(requests("PATCH")).toHaveLength(0);
    });

    it("refuses to remove a scope the role does not grant", async () => {
      serve({ "GET /auth/roles/ops": OPS });

      await run("roles", "edit", "ops", "--remove", "sessions:read");

      expect(requests("PATCH")).toHaveLength(0);
      expect(stderr()).toBe(
        `Error: ops does not grant sessions:read. \`${CLI_NAME} roles show ops\` lists its scopes.\n`,
      );
      expect(process.exitCode).toBe(1);
    });

    it("refuses to remove every scope", async () => {
      serve({ "GET /auth/roles/ops": role({ scopes: ["agents:read"] }) });

      await run("roles", "edit", "ops", "--remove", "agents:read");

      expect(requests("PATCH")).toHaveLength(0);
      expect(stderr()).toBe(
        `Error: A role needs at least one scope. Delete it with \`${CLI_NAME} roles delete ops\` instead.\n`,
      );
    });

    it("refuses the locked admin role before any write", async () => {
      serve({ "GET /auth/roles/admin": ADMIN });

      await run("roles", "edit", "admin", "--description", "x");

      expect(requests("PATCH")).toHaveLength(0);
      expect(stderr()).toBe("Error: The admin role is locked: it always holds agent_os:admin.\n");
    });

    it("refuses the locked scheduler role before any write", async () => {
      serve({ "GET /auth/roles/scheduler": SCHEDULER });

      await run("roles", "edit", "scheduler", "--description", "x");

      expect(requests("PATCH")).toHaveLength(0);
      expect(stderr()).toBe("Error: The scheduler role is locked: the instance sets its scopes.\n");
    });

    it("sends a description alone, and '' to clear it, without reading the catalog", async () => {
      serve({ "GET /auth/roles/ops": OPS, "PATCH /auth/roles/ops": changed(OPS.scopes as string[]) });

      await run("roles", "edit", "ops", "--description", "", "-o", "table");

      expect(requestFn.mock.calls.map((c) => c[1])).toEqual(["/auth/roles/ops", "/auth/roles/ops"]);
      expect(body("PATCH")).toEqual({ description: "" });
      expect(stderr()).toBe("Success: Updated ops: 3 scopes.\n");
    });

    it("--default sends default: true and says so", async () => {
      serve({ "GET /auth/roles/ops": OPS, "PATCH /auth/roles/ops": changed(OPS.scopes as string[]) });

      await run("roles", "edit", "ops", "--default", "-o", "table");

      expect(body("PATCH")).toEqual({ default: true });
      expect(stderr()).toBe(
        "Success: Updated ops: 3 scopes.\n  ops is now the default role for invites.\n",
      );
    });

    it("sends the unchanged list when the scopes already match, and says the accounts were re-checked", async () => {
      serve({ "GET /auth/roles/ops": OPS, "GET /auth/scopes": CATALOG, "PATCH /auth/roles/ops": changed(OPS.scopes as string[]) });

      await run("roles", "edit", "ops", "--add", "agents:read", "-o", "table");

      expect(body("PATCH")).toEqual({ scopes: ["agents:ops-agent:run", "agents:read", "agents:run"] });
      expect(stderr()).toBe(
        "Success: Updated ops: 3 scopes.\n  No scope changed; its service accounts were re-checked.\n",
      );
    });

    it("prints the PATCH result as JSON", async () => {
      const result = changed(["agents:read"], ["ci-nightly"]);
      serve({ "GET /auth/roles/ops": OPS, "PATCH /auth/roles/ops": result });

      await run("roles", "edit", "ops", "--remove", "agents:run", "--remove", "agents:ops-agent:run", "-o", "json");

      expect(JSON.parse(stdout())).toEqual(result);
    });

    it("with no flags off a terminal says which flags to pass, before any request", async () => {
      await run("roles", "edit", "ops");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toBe("Error: Pass --add, --remove, --scope, --description or --default.\n");
      expect(process.exitCode).toBe(1);
    });

    it("with no flags in a terminal shows a checklist with the current scopes preselected", async () => {
      setTTY(true);
      checkboxFn.mockResolvedValueOnce(["agents:run", "sessions:read", "agents:ops-agent:run"]);
      serve({
        "GET /auth/roles/ops": OPS,
        "GET /auth/scopes": CATALOG,
        "PATCH /auth/roles/ops": changed(["agents:ops-agent:run", "agents:run", "sessions:read"]),
      });

      await run("roles", "edit", "ops", "-o", "table");

      const prompt = checkboxFn.mock.calls[0]?.[0];
      const checked = prompt.choices.filter((c: { checked: boolean }) => c.checked).map((c: { value: string }) => c.value);
      expect(checked).toEqual(["agents:read", "agents:run", "agents:ops-agent:run"]);
      expect(prompt.choices.map((c: { value: string }) => c.value)).not.toContain("users:write");
      expect(body("PATCH")).toEqual({ scopes: ["agents:run", "sessions:read", "agents:ops-agent:run"] });
    });

    it("without a name chooses among the roles, with the locked admin disabled", async () => {
      setTTY(true);
      selectFn.mockImplementation(choose("ops"));
      serve({
        "GET /auth/roles": ROLES,
        "GET /auth/roles/ops": OPS,
        "PATCH /auth/roles/ops": changed(OPS.scopes as string[]),
      });

      await run("roles", "edit", "--description", "On-call", "-o", "table");

      expect(offered().map((c) => [c.name.split(" ")[0], c.enabled])).toEqual([
        ["admin", false],
        ["member", true],
        ["ops", true],
      ]);
      expect(body("PATCH")).toEqual({ description: "On-call" });
    });

    describe("privileged additions", () => {
      const routes = {
        "GET /auth/roles/ops": OPS,
        "GET /auth/scopes": CATALOG,
        "PATCH /auth/roles/ops": changed([...(OPS.scopes as string[]), "sessions:delete"], ["ci-nightly"]),
      };

      it("confirm in a terminal; a no sends nothing", async () => {
        setTTY(true);
        confirmFn.mockResolvedValueOnce(false);
        serve(routes);

        await run("roles", "edit", "ops", "--add", "sessions:delete", "-o", "table");

        expect(confirmFn.mock.calls[0]?.[0].message).toBe(
          "Adding sessions:delete to ops reaches its 2 service accounts. Continue?",
        );
        expect(requests("PATCH")).toHaveLength(0);
        expect(stderr()).toBe("Nothing changed.\n");
        expect(process.exitCode).toBe(0);
      });

      it("go ahead on a yes", async () => {
        setTTY(true);
        confirmFn.mockResolvedValueOnce(true);
        serve(routes);

        await run("roles", "edit", "ops", "--add", "sessions:delete", "-o", "table");

        expect(body("PATCH")).toEqual({
          scopes: ["agents:ops-agent:run", "agents:read", "agents:run", "sessions:delete"],
        });
      });

      it("need --yes off a terminal", async () => {
        serve(routes);

        await run("roles", "edit", "ops", "--add", "sessions:delete");

        expect(confirmFn).not.toHaveBeenCalled();
        expect(requests("PATCH")).toHaveLength(0);
        expect(stderr()).toBe(
          "Error: No terminal to confirm in. Pass --yes to add sessions:delete to ops without a prompt.\n",
        );
        expect(process.exitCode).toBe(1);
      });

      it("go ahead with --yes, even in a terminal, without asking", async () => {
        setTTY(true);
        serve(routes);

        await run("roles", "edit", "ops", "--add", "sessions:delete", "--yes", "-o", "table");

        expect(confirmFn).not.toHaveBeenCalled();
        expect(requests("PATCH")).toHaveLength(1);
      });

      it("do not confirm when no service account holds the role, or the addition is not privileged", async () => {
        serve({ ...routes, "GET /auth/roles/ops": { ...OPS, service_accounts: 0 } });
        await run("roles", "edit", "ops", "--add", "sessions:delete");
        expect(requests("PATCH")).toHaveLength(1);

        requestFn.mockReset();
        serve(routes);
        await run("roles", "edit", "ops", "--add", "sessions:read");
        expect(requests("PATCH")).toHaveLength(1);
        expect(confirmFn).not.toHaveBeenCalled();
      });
    });
  });

  describe("delete", () => {
    it("confirms in a terminal, then DELETEs and says so", async () => {
      setTTY(true);
      confirmFn.mockResolvedValueOnce(true);
      requestFn.mockResolvedValueOnce(undefined);

      await run("roles", "delete", "ops", "-o", "table");

      expect(confirmFn.mock.calls[0]?.[0].message).toBe("Delete role ops?");
      expect(requestFn).toHaveBeenCalledWith("DELETE", "/auth/roles/ops");
      expect(stderr()).toBe("Success: Deleted role ops.\n");
    });

    it("sends nothing when the confirmation is declined", async () => {
      setTTY(true);
      confirmFn.mockResolvedValueOnce(false);

      await run("roles", "delete", "ops", "-o", "table");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toBe("Nothing changed.\n");
    });

    it("--yes skips the confirmation and prints a result object as JSON", async () => {
      requestFn.mockResolvedValueOnce(undefined);

      await run("roles", "delete", "ops", "--yes", "-o", "json");

      expect(confirmFn).not.toHaveBeenCalled();
      expect(JSON.parse(stdout())).toEqual({ name: "ops", action: "deleted" });
    });

    it("off a terminal needs --yes, and sends nothing without it", async () => {
      await run("roles", "delete", "ops");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toBe("Error: No terminal to confirm in. Pass --yes to delete without a prompt.\n");
      expect(process.exitCode).toBe(1);
    });

    it("without a name chooses a role, with the locked admin and the default role disabled", async () => {
      setTTY(true);
      selectFn.mockImplementation(choose("ops"));
      confirmFn.mockResolvedValueOnce(true);
      serve({ "GET /auth/roles": ROLES, "DELETE /auth/roles/ops": undefined });

      await run("roles", "delete", "-o", "table");

      expect(offered().map((c) => [c.name.split(" ")[0], c.enabled])).toEqual([
        ["admin", false],
        ["member", false],
        ["ops", true],
      ]);
      expect(requestFn).toHaveBeenLastCalledWith("DELETE", "/auth/roles/ops");
    });

    it("without a name off a terminal names the argument", async () => {
      await run("roles", "delete", "--yes");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toBe(`Error: Give a role name, or run in a terminal to be asked (${CLI_NAME} roles list)\n`);
    });

    it("role_in_use prints the server's detail and who holds the role", async () => {
      serve({
        "DELETE /auth/roles/ops": new APIError(
          409,
          "Role 'ops' is held by 2 user(s) and 1 service account(s). Move them to another role first.",
          undefined,
          undefined,
          { errorId: "role_in_use" },
        ),
        "GET /auth/users": [
          { name: "admin", role: "admin" },
          { name: "devuser", role: "ops" },
          { name: "alice", role: "ops" },
          { name: "bob", role: null },
        ],
        "GET /auth/service-accounts?include_revoked=false": [
          { name: "ci-nightly", role: "ops" },
          { name: "old-bot", role: null },
        ],
      });

      await run("roles", "delete", "ops", "--yes");

      expect(stderr()).toBe(
        [
          "Error: Role 'ops' is held by 2 user(s) and 1 service account(s). Move them to another role first. (409 role_in_use)",
          "  Users: devuser, alice",
          "  Service accounts: ci-nightly",
          "",
        ].join("\n"),
      );
      expect(process.exitCode).toBe(1);
    });

    it("role_in_use still prints the refusal when the holders cannot be read", async () => {
      serve({
        "DELETE /auth/roles/ops": new APIError(409, "Role 'ops' is held by 1 user(s). Move them to another role first.", undefined, undefined, {
          errorId: "role_in_use",
        }),
        "GET /auth/users": new APIError(403, "Insufficient permissions"),
        "GET /auth/service-accounts?include_revoked=false": [],
      });

      await run("roles", "delete", "ops", "--yes");

      expect(stderr()).toBe(
        "Error: Role 'ops' is held by 1 user(s). Move them to another role first. (409 role_in_use)\n",
      );
      expect(process.exitCode).toBe(1);
    });

    it("prints other refusals as the server words them", async () => {
      serve({
        "DELETE /auth/roles/member": new APIError(
          409,
          "'member' is the default role for invites. Make another role the default first: `ixora roles edit <role> --default`.",
          undefined,
          undefined,
          { errorId: "role_default" },
        ),
      });

      await run("roles", "delete", "member", "--yes");

      expect(stderr()).toBe(
        "Error: 'member' is the default role for invites. Make another role the default first: `ixora roles edit <role> --default`. (409 role_default)\n",
      );
    });
  });

  describe("reset", () => {
    const reset = (resynced: string[] = []) => ({
      role: { ...MEMBER },
      resynced_service_accounts: resynced,
    });

    it("confirms, POSTs :reset and reports the shipped scopes and re-scoped accounts", async () => {
      setTTY(true);
      confirmFn.mockResolvedValueOnce(true);
      requestFn.mockResolvedValueOnce(reset(["ci-nightly"]));

      await run("roles", "reset", "member", "-o", "table");

      expect(confirmFn.mock.calls[0]?.[0].message).toBe(
        "Reset member to its shipped scopes? Changes made to it since are lost.",
      );
      expect(requestFn).toHaveBeenCalledWith("POST", "/auth/roles/member:reset");
      expect(stderr()).toBe(
        "Success: Reset member to the shipped template: 4 scopes.\n  Re-scoped 1 service account: ci-nightly.\n",
      );
    });

    it("--yes skips the confirmation and prints the result as JSON", async () => {
      requestFn.mockResolvedValueOnce(reset());

      await run("roles", "reset", "admin", "--yes", "-o", "json");

      expect(confirmFn).not.toHaveBeenCalled();
      expect(requestFn).toHaveBeenCalledWith("POST", "/auth/roles/admin:reset");
      expect(JSON.parse(stdout())).toEqual(reset());
    });

    it("sends nothing when the confirmation is declined", async () => {
      setTTY(true);
      confirmFn.mockResolvedValueOnce(false);

      await run("roles", "reset", "member", "-o", "table");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toBe("Nothing changed.\n");
    });

    it("off a terminal needs --yes", async () => {
      await run("roles", "reset", "member");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toBe("Error: No terminal to confirm in. Pass --yes to reset without a prompt.\n");
    });

    it("without a name chooses a built-in role in a terminal, even when member was deleted", async () => {
      setTTY(true);
      selectFn.mockImplementation(choose("member"));
      confirmFn.mockResolvedValueOnce(true);
      requestFn.mockResolvedValueOnce(reset());

      await run("roles", "reset", "-o", "table");

      expect(offered()).toEqual([
        { name: "admin", enabled: true },
        { name: "member", enabled: true },
        { name: "scheduler", enabled: true },
      ]);
      expect(requestFn).toHaveBeenCalledWith("POST", "/auth/roles/member:reset");
    });

    it("without a name off a terminal names the argument", async () => {
      await run("roles", "reset", "--yes");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toBe("Error: Give a role name (admin, member or scheduler), or run in a terminal to be asked\n");
    });

    it("refuses a role that is not built in, before any request", async () => {
      await run("roles", "reset", "ops", "--yes");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toMatch(/^Error: .*Allowed choices are admin, member, scheduler\./m);
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });
});
