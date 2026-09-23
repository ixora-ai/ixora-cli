import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Agent wiring commands:
//   * bind: [<slot>=]<connection>... → PUT /agents/{id}/bindings; no args in a
//     TTY prompts per slot over GET /connections; server 4xx detail verbatim
//   * get: agent detail + GET /agents/{id}/runtime (J5 layout; JSON merges it)
//   * versions: GET /agents/{id}/versions; rollback: POST …/versions/{v}/current

const requestFn = vi.fn();
const agentsGetFn = vi.fn();
const selectFn = vi.fn();

vi.mock("@inquirer/prompts", async () => {
  const actual = await vi.importActual<typeof import("@inquirer/prompts")>("@inquirer/prompts");
  return { ...actual, select: selectFn };
});

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    agents = { get: agentsGetFn };
  }
  class StubError extends Error {}
  class APIError extends Error {
    status: number;
    constructor(status: number, message = "") {
      super(message);
      this.status = status;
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
const { APIError } = await import("@worksofadam/agentos-sdk");

const BASE = ["--url", "http://test"];

const ADAM = {
  name: "adam@acmedev",
  host: "acmedev.example.com",
  user: "ADAM",
  system_name: "ACMEDEV",
  special_authorities: ["*ALLOBJ", "*JOBCTL"],
};
const OHINSPECT = { ...ADAM, name: "ohinspect@acmedev", user: "OHINSPECT", special_authorities: [] };

function slot(name: string, connection: typeof ADAM | null, description: string | null = null) {
  return { slot: name, description, requires: {}, connection };
}

async function run(...args: string[]): Promise<void> {
  const program = createProgram();
  const fmt = args.includes("-o") ? [] : ["-o", "table"];
  await program.parseAsync(["node", "ixora", "agents", ...args, ...fmt, ...BASE]);
}

describe("agents bind/get/versions/rollback", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    requestFn.mockReset();
    agentsGetFn.mockReset();
    selectFn.mockReset();
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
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

  // ------------------------------------------------------------------ bind

  it("bind PUTs slot=connection pairs and prints the bindings, findings and what is still unbound", async () => {
    requestFn.mockResolvedValueOnce({
      bindings: [slot("inspect", OHINSPECT), slot("release", null)],
      findings: [
        {
          slot: "inspect",
          kind: "object",
          target: "ORDLIB/ORDHDR",
          required: "*USE",
          status: "missing",
          fix: "GRTOBJAUT OBJ(ORDLIB/ORDHDR) OBJTYPE(*FILE) USER(OHINSPECT) AUT(*USE)",
        },
      ],
    });
    await run("bind", "order-holds", "inspect=ohinspect@acmedev");

    expect(requestFn).toHaveBeenCalledWith(
      "PUT",
      "/agents/order-holds/bindings",
      expect.objectContaining({ body: { bindings: { inspect: "ohinspect@acmedev" } } }),
    );
    expect(stdout()).toBe(
      [
        "Bound order-holds",
        "PROFILE  CONNECTION         USER       SPECIAL AUTHORITIES",
        "inspect  ohinspect@acmedev  OHINSPECT  (none)",
        "release  (unbound)",
        "  ohinspect@acmedev lacks ORDLIB/ORDHDR *USE. Run:",
        "    GRTOBJAUT OBJ(ORDLIB/ORDHDR) OBJTYPE(*FILE) USER(OHINSPECT) AUT(*USE)",
        "Not runnable: 1 profile unbound",
        "  ixora agents bind order-holds release=<connection>",
        "",
      ].join("\n"),
    );
  });

  it("bind with one bare connection fills the only slot", async () => {
    requestFn.mockResolvedValueOnce({ bindings: [slot("default", ADAM)], findings: [] });
    await run("bind", "jobs", "adam@acmedev", "-o", "json");
    expect(requestFn.mock.calls[0]?.[2]).toMatchObject({ body: { bindings: { "": "adam@acmedev" } } });
    expect(JSON.parse(stdout()).bindings[0].connection.name).toBe("adam@acmedev");
  });

  it("bind rejects malformed arguments before any request", async () => {
    await run("bind", "order-holds", "adam@acmedev", "release=x");
    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr()).toContain("Name the slot for 'adam@acmedev'");
    expect(process.exitCode).toBe(1);
  });

  it.each([
    [404, "Connection 'nope' not found."],
    [403, "Only the owner of connection 'bob@acmedev' can bind it."],
    [400, "Agent 'order-holds' has no profile 'inspct'. Profiles: inspect, release."],
  ])("bind surfaces the server's %i detail verbatim", async (status, detail) => {
    requestFn.mockRejectedValueOnce(new APIError(status, detail));
    await run("bind", "order-holds", "inspect=nope");
    expect(stderr()).toContain(`Error: ${detail}`);
    expect(process.exitCode).toBe(1);
  });

  it("bind with no arguments prompts per slot over the caller's connections", async () => {
    requestFn.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/agents/order-holds/bindings") {
        return [slot("inspect", null, "Read orders"), slot("release", ADAM, "Release holds")];
      }
      if (method === "GET" && path === "/connections") return [ADAM, OHINSPECT];
      if (method === "PUT") {
        return { bindings: [slot("inspect", OHINSPECT), slot("release", ADAM)], findings: [] };
      }
      throw new Error(`unexpected ${method} ${path}`);
    });
    selectFn.mockResolvedValueOnce("ohinspect@acmedev").mockResolvedValueOnce("adam@acmedev");

    await run("bind", "order-holds");

    expect(selectFn).toHaveBeenCalledTimes(2);
    expect(selectFn.mock.calls[0]?.[0]).toMatchObject({
      message: "inspect — Read orders",
      default: undefined,
      choices: [
        { name: "adam@acmedev       ACMEDEV  ADAM       *ALLOBJ *JOBCTL", value: "adam@acmedev" },
        { name: "ohinspect@acmedev  ACMEDEV  OHINSPECT  (none)", value: "ohinspect@acmedev" },
      ],
    });
    expect(selectFn.mock.calls[1]?.[0]).toMatchObject({ message: "release — Release holds", default: "adam@acmedev" });
    expect(requestFn).toHaveBeenLastCalledWith(
      "PUT",
      "/agents/order-holds/bindings",
      expect.objectContaining({
        body: { bindings: { inspect: "ohinspect@acmedev", release: "adam@acmedev" } },
      }),
    );
    expect(stdout()).not.toContain("Not runnable");
  });

  it("bind with no arguments outside a terminal asks for them instead of prompting", async () => {
    Object.defineProperty(process.stdin, "isTTY", { value: undefined, configurable: true });
    await run("bind", "order-holds");
    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr()).toContain("Pass [<slot>=]<connection>... to bind 'order-holds'");
    expect(process.exitCode).toBe(1);
  });

  it("bind with no connections points at connections add", async () => {
    requestFn.mockImplementation(async (_method: string, path: string) =>
      path === "/connections" ? [] : [slot("default", null)],
    );
    await run("bind", "jobs");
    expect(selectFn).not.toHaveBeenCalled();
    expect(stderr()).toContain("ixora connections add --host <host> --user <USER>");
    expect(process.exitCode).toBe(1);
  });

  // ------------------------------------------------------------------- get

  const RUNTIME = {
    id: "order-holds",
    name: "Order Holds",
    source: "manifest",
    version: 4,
    label: "v1.1.0",
    source_ref: "v1.1.0",
    source_commit: "3f9c2e1",
    dirty: false,
    profiles: [slot("inspect", OHINSPECT)],
    unbound: [],
    model: { id: "anthropic:claude-sonnet-4-6", rule: "default" },
    schedules: [{ id: "s1", name: "order-holds-daily", cron: "0 7 * * 1-5", enabled: true }],
  };

  it("get prints the runtime layout", async () => {
    agentsGetFn.mockResolvedValue({ id: "order-holds", name: "Order Holds", description: "Holds." });
    requestFn.mockResolvedValue(RUNTIME);
    await run("get", "order-holds");
    expect(requestFn).toHaveBeenCalledWith("GET", "/agents/order-holds/runtime");
    expect(stdout()).toBe(
      [
        "order-holds  version 4 (v1.1.0)",
        "",
        "PROFILE  CONNECTION         USER       SPECIAL AUTHORITIES",
        "inspect  ohinspect@acmedev  OHINSPECT  (none)",
        "",
        "NAME         Order Holds",
        "DESCRIPTION  Holds.",
        "MODEL        anthropic:claude-sonnet-4-6  (instance default)",
        "SCHEDULE     order-holds-daily  0 7 * * 1-5",
        "",
      ].join("\n"),
    );
  });

  it("get -o json adds the runtime to the agent payload", async () => {
    agentsGetFn.mockResolvedValue({ id: "order-holds", name: "Order Holds" });
    requestFn.mockResolvedValue(RUNTIME);
    await run("get", "order-holds", "-o", "json");
    expect(JSON.parse(stdout())).toEqual({ id: "order-holds", name: "Order Holds", runtime: RUNTIME });
  });

  // ------------------------------------------------------ versions / rollback

  const VERSIONS = [
    { version: 4, label: "v1.1.0", stage: "published", created_at: 1758600000, commit: "3f9c2e1", dirty: false, current: true },
    { version: 3, label: null, stage: "published", created_at: 1758500000, commit: "9a1b2c3", dirty: true, current: false },
  ];

  it("versions lists the history with the current one marked", async () => {
    requestFn.mockResolvedValue(VERSIONS);
    await run("versions", "order-holds");
    expect(requestFn).toHaveBeenCalledWith("GET", "/agents/order-holds/versions");
    const out = stdout();
    expect(out).toContain("VERSION");
    expect(out).toMatch(/4\s*│\s*v1\.1\.0\s*│\s*published\s*│\s*3f9c2e1\s*│\s*1758600000\s*│\s*\*/);
    expect(out).toContain("9a1b2c3 (dirty)");
  });

  it("versions -o json keeps the server's rows", async () => {
    requestFn.mockResolvedValue(VERSIONS);
    await run("versions", "order-holds", "-o", "json");
    expect(JSON.parse(stdout()).data).toEqual(VERSIONS);
  });

  it("rollback sets an earlier version current", async () => {
    requestFn.mockResolvedValue(undefined);
    await run("rollback", "order-holds", "3");
    expect(requestFn).toHaveBeenCalledWith("POST", "/agents/order-holds/versions/3/current");
    expect(stderr()).toContain("Agent 'order-holds' now runs version 3.");
    expect(process.exitCode).toBe(0);
  });

  it("rollback to a version that does not exist names the versions command", async () => {
    requestFn.mockRejectedValue(new APIError(404, "not found"));
    await run("rollback", "order-holds", "9");
    expect(stderr()).toContain("Agent 'order-holds' has no version 9. Run `ixora agents versions order-holds`");
    expect(process.exitCode).toBe(1);
  });

  it("rollback rejects a non-numeric version before any request", async () => {
    await expect(run("rollback", "order-holds", "v3")).rejects.toThrow("__exit__");
    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr()).toContain("Must be an integer.");
  });
});
