import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Agent wiring commands:
//   * bind: [<slot>=]<connection>... → PUT /agents/{id}/bindings; no args in a
//     TTY prompts per slot over GET /connections; no agent_id in a TTY picks
//     from the agents with a profile slot; server 4xx detail verbatim
//   * get: agent detail + GET /agents/{id}/runtime (J5 layout; JSON merges it);
//     a slot on the caller's default shows `(your default)`, plus Schedulable
//   * bind prints the server's notes (an *ALLOBJ profile) after the findings
//   * bind --allow-override (or the prompt's yes/no) sends allow_override; the
//     owner or an admin sees `(override allowed)`, a caller override moves
//     sees `(your default)`, and get says when a personal toolkit ignores it
//   * inspect: GET /agents/{id}/inspect (no agent_id in a TTY picks one), the
//     common sections unless --all;
//     --changed keeps the settings not at agno's default (JSON too)
//   * versions: GET /agents/{id}/versions, SOURCE as <ref>@<commit>; rollback: POST …/versions/{v}/current
//   * bind and rollback name the instance (host:port of --url)

const requestFn = vi.fn();
const agentsGetFn = vi.fn();
const agentsListFn = vi.fn();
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
const NEED_BINDINGS =
  "Error: Give [<slot>=]<connection>... bindings for 'order-holds', or run in a terminal to be asked (ixora agents get order-holds)";

const ADAM = {
  name: "adam@acmedev",
  host: "acmedev.example.com",
  user: "ADAM",
  system_name: "ACMEDEV",
  special_authorities: ["*ALLOBJ", "*JOBCTL"],
};
const OHINSPECT = { ...ADAM, name: "ohinspect@acmedev", user: "OHINSPECT", special_authorities: [] };
const BOB = { ...ADAM, name: "bob@acmedev", user: "BOB", special_authorities: [] };
/** `GET /connections` views of ADAM and OHINSPECT (a binding takes a personal ibmi connection). */
const view = (c: typeof ADAM) => ({
  id: `id-${c.name}`,
  name: c.name,
  type: "ibmi",
  scope: "personal",
  agent: null,
  document: { type: "ibmi", host: c.host, user: c.user },
});
const ADAM_VIEW = view(ADAM);
const OHINSPECT_VIEW = view(OHINSPECT);
/** Another person's connection, as the server shows it to a caller who may not read it. */
const ADMINS = { owner: "admin", name: "ohinspect@acmedev" };
type Conn = typeof ADAM | typeof ADMINS;

/** A slot bound to `connection`; unbound, it runs on `fallback` (the caller's default) if given. */
function slot(
  name: string,
  connection: Conn | null,
  description: string | null = null,
  fallback?: typeof ADAM,
) {
  const effective = connection
    ? { connection, via: "binding" }
    : fallback
      ? { connection: fallback, via: "default" }
      : null;
  return { slot: name, description, requires: {}, connection, allow_override: false, effective };
}

/** A slot bound to `connection` allowing override; the caller runs on `mine` (their default) if given. */
function overridable(name: string, connection: Conn, mine?: typeof ADAM) {
  const effective = mine ? { connection: mine, via: "default" } : { connection, via: "binding" };
  return { ...slot(name, connection), allow_override: true, effective };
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
    agentsListFn.mockReset();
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
      notes: [],
    });
    await run("bind", "order-holds", "inspect=ohinspect@acmedev");

    expect(requestFn).toHaveBeenCalledWith(
      "PUT",
      "/agents/order-holds/bindings",
      expect.objectContaining({ body: { bindings: { inspect: "ohinspect@acmedev" } } }),
    );
    expect(screen()).toEqual([
      "Bound order-holds on test",
      "",
      "PROFILE  CONNECTION  USER  SPECIAL AUTHORITIES",
      "inspect  ohinspect@acmedev  OHINSPECT  (none)",
      "release  (unbound)",
      "",
      "ohinspect@acmedev lacks ORDLIB/ORDHDR *USE. Run:",
      "GRTOBJAUT OBJ(ORDLIB/ORDHDR) OBJTYPE(*FILE) USER(OHINSPECT) AUT(*USE)",
      "Not runnable: 1 profile unbound",
      "ixora agents bind order-holds release=<connection>",
      "",
    ]);
    expect(tableRules()).toBe(1);
  });

  it("bind leaves a slot on the caller's default runnable and names the bind line schedules need", async () => {
    requestFn.mockResolvedValueOnce({
      bindings: [slot("inspect", OHINSPECT), slot("release", null, null, ADAM)],
      findings: [],
      notes: [],
    });
    await run("bind", "order-holds", "inspect=ohinspect@acmedev");
    expect(screen()).toEqual([
      "Bound order-holds on test",
      "",
      "PROFILE  CONNECTION  USER  SPECIAL AUTHORITIES",
      "inspect  ohinspect@acmedev  OHINSPECT  (none)",
      "release  adam@acmedev (your default)  ADAM  *ALLOBJ *JOBCTL",
      "",
      "For other users and schedules: ixora agents bind order-holds release=<connection>",
      "",
    ]);
  });

  it("bind prints each note after the findings", async () => {
    const note =
      "profile 'default' was checked as ADAM (adam@acmedev), which has *ALLOBJ: every object check passes, so these findings say nothing about least privilege. Check it under a profile without *ALLOBJ.";
    requestFn.mockResolvedValueOnce({
      bindings: [slot("default", ADAM)],
      findings: [{ slot: "default", kind: "special", target: "*JOBCTL", required: "", status: "ok", fix: null }],
      notes: [note],
    });
    await run("bind", "jobs", "adam@acmedev");
    expect(screen()).toEqual([
      "Bound jobs on test",
      "",
      "PROFILE  CONNECTION  USER  SPECIAL AUTHORITIES",
      "default  adam@acmedev  ADAM  *ALLOBJ *JOBCTL",
      "",
      `note  ${note}`,
      "",
    ]);
  });

  it("bind --allow-override sends it and shows the binding it allows override on", async () => {
    requestFn.mockResolvedValueOnce({
      bindings: [overridable("default", OHINSPECT, ADAM)],
      findings: [],
      notes: [],
    });
    await run("bind", "jobs", "ohinspect@acmedev", "--allow-override");
    expect(requestFn).toHaveBeenCalledWith(
      "PUT",
      "/agents/jobs/bindings",
      expect.objectContaining({
        body: { bindings: { "": "ohinspect@acmedev" }, allow_override: true },
      }),
    );
    // The binder manages it: the binding, not their own default.
    expect(screen()).toEqual([
      "Bound jobs on test",
      "",
      "PROFILE  CONNECTION  USER  SPECIAL AUTHORITIES",
      "default  ohinspect@acmedev (override allowed)  OHINSPECT  (none)",
      "",
    ]);
  });

  it("bind shows another person's connection in another slot by owner and name only", async () => {
    requestFn.mockResolvedValueOnce({
      bindings: [overridable("inspect", ADMINS), slot("release", ADAM)],
      findings: [],
      notes: [],
    });
    await run("bind", "order-holds", "release=adam@acmedev");
    expect(process.exitCode).toBe(0);
    expect(screen()).toEqual([
      "Bound order-holds on test",
      "",
      "PROFILE  CONNECTION  USER  SPECIAL AUTHORITIES",
      "inspect  ohinspect@acmedev (owner: admin, override allowed)",
      "release  adam@acmedev  ADAM  *ALLOBJ *JOBCTL",
      "",
    ]);
  });

  it("bind with one bare connection fills the only slot", async () => {
    requestFn.mockResolvedValueOnce({ bindings: [slot("default", ADAM)], findings: [], notes: [] });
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
    [404, "connection_not_found", "Connection 'nope' not found."],
    [404, "agent_not_found", "Agent 'order-holds' not found."],
    [403, "connection_not_owned", "Only the owner of connection 'bob@acmedev' can bind it."],
    [400, "unknown_slot", "Agent 'order-holds' has no profile 'inspct'. Profiles: inspect, release."],
    [400, "not_an_ibmi_agent", "Agent 'chat' has no IBM i profile slots."],
    [
      400,
      "override_personal_toolkit",
      "jobs uses the personal toolkit github, so its bindings cannot allow override.",
    ],
  ])("bind surfaces the server's %i %s detail verbatim", async (status, errorId, detail) => {
    requestFn.mockRejectedValueOnce(refusal(status, detail, errorId));
    await run("bind", "order-holds", "inspect=nope");
    expect(stderr()).toBe(`Error: ${detail}\n`);
    expect(process.exitCode).toBe(1);
  });

  it("bind with no arguments prompts per slot over the caller's connections", async () => {
    requestFn.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/agents/order-holds/bindings") {
        return [slot("inspect", null, "Read orders"), slot("release", ADAM, "Release holds")];
      }
      if (method === "GET" && path === "/connections") {
        // An instance connection is not offered.
        return [ADAM_VIEW, OHINSPECT_VIEW, { ...ADAM_VIEW, id: "x", name: "shared", scope: "instance" }];
      }
      if (method === "PUT") {
        return { bindings: [slot("inspect", OHINSPECT), slot("release", ADAM)], findings: [], notes: [] };
      }
      throw new Error(`unexpected ${method} ${path}`);
    });
    selectFn.mockResolvedValueOnce("ohinspect@acmedev").mockResolvedValueOnce("adam@acmedev");
    confirmFn.mockResolvedValueOnce(false);

    await run("bind", "order-holds");

    expect(selectFn).toHaveBeenCalledTimes(2);
    expect(confirmFn).toHaveBeenCalledWith(expect.objectContaining({ default: false }), {
      output: process.stderr,
    });
    expect(selectFn.mock.calls[0]?.[1]).toEqual({ output: process.stderr });
    expect(selectFn.mock.calls[0]?.[0]).toMatchObject({
      message: "inspect — Read orders",
      default: undefined,
      choices: [
        { name: "adam@acmedev       ibmi  personal  ADAM@acmedev.example.com", value: "adam@acmedev" },
        { name: "ohinspect@acmedev  ibmi  personal  OHINSPECT@acmedev.example.com", value: "ohinspect@acmedev" },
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

  it("bind with no arguments asks once whether to allow override, defaulting to the current binding", async () => {
    requestFn.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/agents/jobs/bindings") return [overridable("default", ADAM)];
      if (method === "GET" && path === "/connections") return [ADAM_VIEW];
      return { bindings: [slot("default", ADAM)], findings: [], notes: [] };
    });
    selectFn.mockResolvedValue("adam@acmedev");
    confirmFn.mockResolvedValueOnce(true);

    await run("bind", "jobs");
    expect(confirmFn).toHaveBeenCalledTimes(1);
    expect(confirmFn.mock.calls[0]?.[0]).toMatchObject({ default: true });
    expect(requestFn).toHaveBeenLastCalledWith(
      "PUT",
      "/agents/jobs/bindings",
      expect.objectContaining({ body: { bindings: { default: "adam@acmedev" }, allow_override: true } }),
    );

    // The flag answers the question.
    confirmFn.mockClear();
    await run("bind", "jobs", "--allow-override");
    expect(confirmFn).not.toHaveBeenCalled();
    expect(requestFn).toHaveBeenLastCalledWith(
      "PUT",
      "/agents/jobs/bindings",
      expect.objectContaining({ body: { bindings: { default: "adam@acmedev" }, allow_override: true } }),
    );
  });

  it("bind with no arguments outside a terminal asks for them instead of prompting", async () => {
    setTTY(false);
    await expect(run("bind", "order-holds")).rejects.toThrow("__exit__");
    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr()).toContain(NEED_BINDINGS);
    expect(process.exitCode).toBe(1);
  });

  it("bind with no agent_id in a terminal chooses among agents with profile slots, then prompts per slot", async () => {
    agentsListFn.mockResolvedValueOnce([
      { id: "order-holds", name: "Order holds" },
      { id: "knowledge", name: "knowledge" },
      { id: "helper", name: "helper" },
      { id: "jobs", name: "jobs" },
    ]);
    requestFn.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/agents/order-holds/bindings") {
        return [slot("inspect", OHINSPECT), slot("release", null)];
      }
      if (method === "GET" && path === "/agents/knowledge/bindings") return [];
      if (method === "GET" && path === "/agents/helper/bindings") {
        throw refusal(404, "No agent 'helper'", "agent_not_found");
      }
      if (method === "GET" && path === "/agents/jobs/bindings") return [slot("default", null)];
      if (method === "GET" && path === "/connections") return [ADAM_VIEW];
      return { bindings: [slot("default", ADAM)], findings: [], notes: [] };
    });
    selectFn.mockResolvedValueOnce("jobs").mockResolvedValueOnce("adam@acmedev");
    confirmFn.mockResolvedValueOnce(false);

    await run("bind");

    expect(selectFn.mock.calls[0]).toEqual([
      {
        message: "Agent",
        choices: [
          { name: expect.stringContaining("Order holds"), value: "order-holds" },
          { name: "jobs", value: "jobs" },
        ],
      },
      { output: process.stderr },
    ]);
    // The chosen agent's slots are not read twice.
    expect(requestFn.mock.calls.filter(([method, path]) => method === "GET" && path === "/agents/jobs/bindings")).toHaveLength(1);
    expect(requestFn).toHaveBeenLastCalledWith(
      "PUT",
      "/agents/jobs/bindings",
      expect.objectContaining({ body: { bindings: { default: "adam@acmedev" } } }),
    );
    expect(stdout()).toContain("Bound jobs on test");
  });

  it("bind with no agent_id says so when no agent has a profile slot", async () => {
    agentsListFn.mockResolvedValueOnce([{ id: "knowledge", name: "knowledge" }]);
    requestFn.mockResolvedValueOnce([]);

    await expect(run("bind")).rejects.toThrow("__exit__");

    expect(selectFn).not.toHaveBeenCalled();
    expect(stderr()).toContain(
      "Error: No agents on test have profile slots to bind; only agents with IBM i tools have them. Create one: ixora agents init <dir>, then ixora agents apply <dir>",
    );
    expect(process.exitCode).toBe(1);
  });

  it.each([
    ["outside a terminal", false, []],
    ["with -o json", true, ["-o", "json"]],
    ["with -o compact", true, ["-o", "compact"]],
  ])("bind with no agent_id %s names the argument instead of prompting", async (_label, tty, fmt) => {
    setTTY(tty);
    await expect(run("bind", ...fmt)).rejects.toThrow("__exit__");
    expect(agentsListFn).not.toHaveBeenCalled();
    expect(requestFn).not.toHaveBeenCalled();
    expect(selectFn).not.toHaveBeenCalled();
    expect(stderr()).toContain("Error: Give an agent ID, or run in a terminal to be asked (ixora agents list)");
    expect(process.exitCode).toBe(1);
  });

  it("bind with -o json in a terminal and no bindings asks for them instead of prompting", async () => {
    await expect(run("bind", "order-holds", "-o", "json")).rejects.toThrow("__exit__");
    expect(requestFn).not.toHaveBeenCalled();
    expect(selectFn).not.toHaveBeenCalled();
    expect(stderr()).toContain(NEED_BINDINGS);
    expect(process.exitCode).toBe(1);
  });

  it("bind with no agent_id and no agents on the instance says to create one", async () => {
    agentsListFn.mockResolvedValueOnce([]);
    await expect(run("bind")).rejects.toThrow("__exit__");
    expect(selectFn).not.toHaveBeenCalled();
    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr()).toContain(
      "Error: No agents on test have profile slots to bind; only agents with IBM i tools have them. Create one: ixora agents init <dir>, then ixora agents apply <dir>",
    );
    expect(process.exitCode).toBe(1);
  });

  it("bind propagates Ctrl-C at the agent picker without an error or a write", async () => {
    agentsListFn.mockResolvedValueOnce([{ id: "jobs", name: "jobs" }]);
    requestFn.mockResolvedValueOnce([slot("default", null)]);
    const cancel = Object.assign(new Error("User force closed the prompt"), { name: "ExitPromptError" });
    selectFn.mockRejectedValueOnce(cancel);
    await expect(run("bind")).rejects.toBe(cancel);
    expect(requestFn).toHaveBeenCalledTimes(1);
    expect(requestFn).toHaveBeenCalledWith("GET", "/agents/jobs/bindings");
    expect(stderr()).toBe("");
  });

  it("bind with no connections points at connections add", async () => {
    requestFn.mockImplementation(async (_method: string, path: string) =>
      path === "/connections" ? [] : [slot("default", null)],
    );
    await run("bind", "jobs");
    expect(selectFn).not.toHaveBeenCalled();
    expect(stderr()).toContain("ixora connections add <name> --type ibmi --host <host> --user <USER>");
    expect(process.exitCode).toBe(1);
  });

  // ------------------------------------------------------------------- get

  const RUNTIME = {
    id: "order-holds",
    name: "Order Holds",
    source: "manifest",
    version: 4,
    source_ref: "v1.1.0",
    source_commit: "3f9c2e1",
    dirty: false,
    profiles: [slot("inspect", OHINSPECT)],
    unbound: [],
    runnable: true,
    schedulable: true,
    can_bind: false,
    override_ignored: false,
    model: { id: "anthropic:claude-sonnet-4-6", rule: "default" },
    approval: { mode: "confirm", rule: "default" },
    schedules: [{ id: "s1", name: "order-holds-daily", cron: "0 7 * * 1-5", enabled: true }],
  };

  it("get prints the runtime layout", async () => {
    agentsGetFn.mockResolvedValue({ id: "order-holds", name: "Order Holds", description: "Holds." });
    requestFn.mockResolvedValue(RUNTIME);
    await run("get", "order-holds");
    expect(requestFn).toHaveBeenCalledWith("GET", "/agents/order-holds/runtime");
    expect(stdout()).toMatch(/^Agent: {8}order-holds\nName: {9}Order Holds\n/);
    expect(screen()).toEqual([
      "Agent:  order-holds",
      "Name:  Order Holds",
      "Description:  Holds.",
      "Version:  version 4 (v1.1.0@3f9c2e1)",
      "Model:  anthropic:claude-sonnet-4-6 (instance default)",
      "Approvals:  confirm (instance default)",
      "Schedules:  order-holds-daily  0 7 * * 1-5",
      "Schedulable:  yes",
      "",
      "PROFILE  CONNECTION  USER  SPECIAL AUTHORITIES",
      "inspect  ohinspect@acmedev  OHINSPECT  (none)",
      "",
    ]);
    expect(tableRules()).toBe(1);
  });

  it("get shows a slot running on the caller's default and that no schedule can run it", async () => {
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
      profiles: [slot("default", null, null, ADAM)],
      unbound: ["default"],
      schedulable: false,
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
      "Schedulable:  no",
      "",
      "PROFILE  CONNECTION  USER  SPECIAL AUTHORITIES",
      "default  adam@acmedev (your default)  ADAM  *ALLOBJ *JOBCTL",
      "",
      "For other users and schedules: ixora agents bind jobs <connection>",
      "",
    ]);
  });

  it("get shows a caller override moves their default, and the owner the binding", async () => {
    agentsGetFn.mockResolvedValue({ id: "order-holds", name: "Order Holds" });
    const table = () => screen().filter((line) => line.startsWith("inspect"));

    requestFn.mockResolvedValue({ ...RUNTIME, profiles: [overridable("inspect", OHINSPECT, BOB)] });
    await run("get", "order-holds");
    expect(table()).toEqual(["inspect  bob@acmedev (your default)  BOB  (none)"]);

    stdoutSpy.mockClear();
    requestFn.mockResolvedValue({
      ...RUNTIME,
      can_bind: true,
      profiles: [overridable("inspect", OHINSPECT, ADAM)],
    });
    await run("get", "order-holds");
    expect(table()).toEqual(["inspect  ohinspect@acmedev (override allowed)  OHINSPECT  (none)"]);
  });

  it("get shows another person's connection by owner and name, with no user or special authorities", async () => {
    agentsGetFn.mockResolvedValue({ id: "order-holds", name: "Order Holds" });
    requestFn.mockResolvedValue({ ...RUNTIME, profiles: [slot("inspect", ADMINS)] });
    await run("get", "order-holds");
    expect(process.exitCode).toBe(0);
    expect(stderr()).toBe("");
    expect(screen().slice(-3)).toEqual([
      "PROFILE  CONNECTION  USER  SPECIAL AUTHORITIES",
      "inspect  ohinspect@acmedev (owner: admin)",
      "",
    ]);
  });

  it("get says when a personal toolkit keeps everyone on the binding", async () => {
    agentsGetFn.mockResolvedValue({ id: "order-holds", name: "Order Holds" });
    requestFn.mockResolvedValue({
      ...RUNTIME,
      can_bind: true,
      override_ignored: true,
      profiles: [overridable("inspect", OHINSPECT)],
    });
    await run("get", "order-holds");
    expect(screen().slice(-4)).toEqual([
      "inspect  ohinspect@acmedev (override allowed)  OHINSPECT  (none)",
      "",
      "Override ignored: this version uses a personal toolkit, so everyone runs on the binding.",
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
      profiles: [slot("default", ADAM)],
      schedules: [],
    });
    await run("get", "helper");
    expect(screen()).toContain("Version:  version 3 (built in Studio)");
  });

  it("get -o json adds the runtime to the agent payload", async () => {
    agentsGetFn.mockResolvedValue({ id: "order-holds", name: "Order Holds" });
    requestFn.mockResolvedValue(RUNTIME);
    await run("get", "order-holds", "-o", "json");
    expect(JSON.parse(stdout())).toEqual({ id: "order-holds", name: "Order Holds", runtime: RUNTIME });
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
    requestFn.mockResolvedValue(INSPECT);
    await run("inspect", "order-holds");
    expect(requestFn).toHaveBeenCalledWith("GET", "/agents/order-holds/inspect");
    expect(screen()).toEqual([
      "Agent:  order-holds",
      "Name:  Order Holds",
      "Version:  version 4 (manifest)",
      "agno:  3.1.0",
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
      if (path === "/agents:runtime") {
        return [
          {
            ...RUNTIME,
            id: "order-holds",
            description: "Finds held orders.",
            profiles: [slot("default", null, null, ADAM)],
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
    expect(lines).toContain("order-holds  adam@acmedev (your default)  anthropic:claude-sonnet-4-6  bypass  ready · 1 schedule");
    expect(stdout()).not.toContain("Finds held orders.");
    expect(requestFn).toHaveBeenCalledTimes(1);
    expect(agentsListFn).not.toHaveBeenCalled();

    stdoutSpy.mockClear();
    await run("list", "-o", "wide");
    expect(screen()[0]).toBe("ID  RUNS AS  MODEL  APPROVALS  STATE  DESCRIPTION");
    expect(stdout()).toContain("Finds held orders.");
  });

  it("list falls back to GET /agents with no runtime view where the instance has no /agents:runtime", async () => {
    requestFn.mockRejectedValue(new APIError(404, "Not found"));
    agentsListFn.mockResolvedValue([
      { id: "plain", name: "Plain", description: "No runtime view.", model: { model: "gpt-4o" } },
    ]);
    await run("list");

    expect(screen()).toContain("plain  -  gpt-4o  -  -");
  });

  it("list -o json is the /agents payload, with no runtime reads", async () => {
    agentsListFn.mockResolvedValue([{ id: "order-holds", name: "Order holds" }]);
    await run("list", "-o", "json");

    expect(JSON.parse(stdout()).data).toEqual([{ id: "order-holds", name: "Order holds" }]);
    expect(requestFn).not.toHaveBeenCalled();
  });
});
