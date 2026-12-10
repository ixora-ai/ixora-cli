import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `agents run --connection <source>=<name>` (ixora-tb phase 2, C5):
//   * the flag sends one form field `connections`, a JSON object from source
//     name to connection name, on every run path (plain, --stream,
//     --bypass-confirmations, --background), because the SDK's run() and
//     runStream() cannot carry it
//   * --dry-run shows it in the payload; a value without `=` is refused
//     before any request
//   * the run guard's refusals print the server's detail and the hint of
//     PLAN.md 7.4; a 404 connection_not_found is about the connection, not
//     the agent

const getFn = vi.fn().mockResolvedValue({ id: "postgres-sales", name: "Sales" });
const requestFn = vi.fn();
const requestStreamFn = vi.fn();
const runFn = vi.fn();
const runStreamFn = vi.fn();

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    requestStream = requestStreamFn;
    agents = { get: getFn, run: runFn, runStream: runStreamFn, continue: vi.fn() };
    teams = { get: vi.fn(), run: vi.fn(), continue: vi.fn() };
    workflows = { get: vi.fn(), run: vi.fn(), continue: vi.fn() };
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
    AgentStream: { fromSSEResponse: vi.fn() },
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
const { buildRunForm } = await import("../../src/lib/agentos-background.js");
const { APIError } = await import("@ibm/agentos-sdk");

const refusal = (status: number, message: string, errorId: string) =>
  new APIError(status, message, undefined, undefined, { errorId });

const COMPLETED = { run_id: "r1", session_id: "s1", content: "shop_member", status: "COMPLETED" };

async function run(...args: string[]): Promise<void> {
  await createProgram().parseAsync([
    "node", "ixora", "agents", "run", "postgres-sales", "Who am I?", ...args, "--url", "http://test",
  ]);
}

/** stderr from the first `Error:` on (a table-mode run prints a spinner line first). */
const errorText = (lines: string[]) => {
  const all = lines.join("");
  return all.slice(Math.max(0, all.indexOf("Error:")));
};

/** The form of the n-th request() call. */
function formOf(call: unknown[] | undefined): Record<string, string> {
  const body = (call?.[2] as { body: FormData }).body;
  return Object.fromEntries([...body.entries()].map(([k, v]) => [k, String(v)]));
}

describe("buildRunForm connections", () => {
  it("sends the map as one JSON object, and nothing when it is empty", () => {
    const form = (connections?: Record<string, string>) =>
      Object.fromEntries(buildRunForm({ message: "hi", connections }, { stream: false }).entries());
    expect(form({ shop: "my_shop", orders: "my_orders" }).connections).toBe(
      '{"shop":"my_shop","orders":"my_orders"}',
    );
    expect(form({})).not.toHaveProperty("connections");
    expect(form()).not.toHaveProperty("connections");
  });
});

describe("agents run --connection", () => {
  let stdout: string[];
  let stderr: string[];

  beforeEach(() => {
    resetClient();
    clearAgentOSContext();
    for (const fn of [requestFn, requestStreamFn, runFn, runStreamFn]) fn.mockReset();
    getFn.mockClear();
    process.exitCode = 0;
    stdout = [];
    stderr = [];
    vi.spyOn(process.stdout, "write").mockImplementation((s) => {
      stdout.push(String(s));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((s) => {
      stderr.push(String(s));
      return true;
    });
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  it("posts the run form with connections; the SDK's run() has no such field", async () => {
    requestFn.mockResolvedValueOnce(COMPLETED);

    await run("--connection", "shop=my_shop", "--connection", "orders=my_orders", "-o", "json");

    expect(runFn).not.toHaveBeenCalled();
    const call = requestFn.mock.calls[0];
    expect(call?.slice(0, 2)).toEqual(["POST", "/agents/postgres-sales/runs"]);
    expect(formOf(call)).toEqual({
      message: "Who am I?",
      stream: "false",
      connections: '{"shop":"my_shop","orders":"my_orders"}',
    });
    expect(process.exitCode).toBe(0);
  });

  it("sends connections beside --model in the same form", async () => {
    requestFn.mockResolvedValueOnce(COMPLETED);

    await run("--connection", "shop=my_shop", "--model", "anthropic:claude-opus-4-6", "-o", "json");

    expect(formOf(requestFn.mock.calls[0])).toMatchObject({
      model: "anthropic:claude-opus-4-6",
      connections: '{"shop":"my_shop"}',
    });
  });

  it("--bypass-confirmations posts the same form", async () => {
    requestFn.mockResolvedValueOnce(COMPLETED);

    await run("--connection", "shop=my_shop", "--bypass-confirmations", "-o", "json");

    expect(runFn).not.toHaveBeenCalled();
    expect(formOf(requestFn.mock.calls[0]).connections).toBe('{"shop":"my_shop"}');
  });

  it("--stream posts the form on the stream, and prints a refusal with its hint", async () => {
    requestStreamFn.mockRejectedValueOnce(
      refusal(
        403,
        "Agent postgres-sales does not allow its connections to be overridden (its manifest does not set allow_override: true).",
        "override_not_allowed",
      ),
    );

    await expect(run("--connection", "shop=my_shop", "--stream")).rejects.toThrow("__exit__");

    expect(runStreamFn).not.toHaveBeenCalled();
    const call = requestStreamFn.mock.calls[0];
    expect(call?.slice(0, 2)).toEqual(["POST", "/agents/postgres-sales/runs"]);
    expect(formOf(call)).toMatchObject({ stream: "true", connections: '{"shop":"my_shop"}' });
    expect(stderr.join("")).toContain(
      "  The agent's author did not allow override (allow_override: true in its manifest)",
    );
    expect(process.exitCode).toBe(1);
  });

  it("--background sends connections too, so the server answers override_not_supported", async () => {
    const detail = "A background run takes no connections: run in the foreground to name other connections.";
    requestFn.mockRejectedValueOnce(refusal(400, detail, "override_not_supported"));

    await expect(run("--connection", "shop=my_shop", "--background")).rejects.toThrow("__exit__");

    expect(formOf(requestFn.mock.calls[0])).toMatchObject({
      background: "true",
      connections: '{"shop":"my_shop"}',
    });
    expect(errorText(stderr)).toBe(`Error: ${detail}\n`);
    expect(process.exitCode).toBe(1);
  });

  it("without --connection the run goes through the SDK unchanged", async () => {
    runFn.mockResolvedValueOnce(COMPLETED);

    await run("-o", "json");

    expect(runFn).toHaveBeenCalledWith("postgres-sales", expect.not.objectContaining({ connections: expect.anything() }));
    expect(requestFn).not.toHaveBeenCalled();
  });

  it("--dry-run shows the connections in the payload and sends no run", async () => {
    await run("--connection", "shop=my_shop", "--dry-run");

    expect(JSON.parse(stdout.join("")).payload.connections).toEqual({ shop: "my_shop" });
    expect(requestFn).not.toHaveBeenCalled();
    expect(runFn).not.toHaveBeenCalled();
  });

  it("refuses a value without source=name before any request", async () => {
    await expect(run("--connection", "my_shop")).rejects.toThrow("__exit__");

    expect(stderr.join("")).toContain("Expected <source>=<connection>");
    expect(requestFn).not.toHaveBeenCalled();
    expect(runFn).not.toHaveBeenCalled();
  });

  it.each([
    [403, "override_people_only", "Only a signed-in person can override a connection"],
    [400, "override_unknown_source", "See the agent's sources and their types: ixora agents sources postgres-sales"],
    [400, "override_type_mismatch", "See the agent's sources and their types: ixora agents sources postgres-sales"],
    [409, "override_personal_toolkit", "Override is off while the agent uses a personal toolkit"],
  ])("%i %s prints the server's detail and the hint", async (status, errorId, hint) => {
    requestFn.mockRejectedValueOnce(refusal(status, `The server's reason for ${errorId}.`, errorId));

    await expect(run("--connection", "shop=my_shop")).rejects.toThrow("__exit__");

    expect(errorText(stderr)).toBe(`Error: The server's reason for ${errorId}.\n  ${hint}\n`);
    expect(process.exitCode).toBe(1);
  });

  it("409 connection_owner_disabled prints the server's detail", async () => {
    const detail = "Connection my_shop belongs to devuser, who is disabled.";
    requestFn.mockRejectedValueOnce(refusal(409, detail, "connection_owner_disabled"));

    await expect(run("--connection", "shop=my_shop")).rejects.toThrow("__exit__");

    expect(errorText(stderr)).toBe(`Error: ${detail}\n`);
    expect(process.exitCode).toBe(1);
  });

  it("404 connection_not_found names the connection, not the agent", async () => {
    const detail =
      "No connection named 'nope' that you may name: neither a personal connection of yours nor an instance connection.";
    requestFn.mockRejectedValueOnce(refusal(404, detail, "connection_not_found"));

    await run("--connection", "shop=nope");

    const out = errorText(stderr);
    expect(out).toBe(`Error: ${detail}\n  List the connections you may name: ixora connections list\n`);
    expect(out).not.toContain("Agent 'postgres-sales' not found");
    expect(process.exitCode).toBe(1);
  });
});

// Override on Toolbox sources (ixora-tb phase 2, S7 and C7): the same flag and
// form serve a postgres, mysql or sqlite source as an ibmi one; the server
// starts the override process, and the CLI only words its refusals.
describe("agents run --connection on Toolbox sources", () => {
  let stderr: string[];

  beforeEach(() => {
    resetClient();
    clearAgentOSContext();
    for (const fn of [requestFn, requestStreamFn, runFn, runStreamFn]) fn.mockReset();
    process.exitCode = 0;
    stderr = [];
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation((s) => {
      stderr.push(String(s));
      return true;
    });
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  async function runAgent(agent: string, ...args: string[]): Promise<void> {
    await createProgram().parseAsync([
      "node", "ixora", "agents", "run", agent, "Who am I?", ...args, "--url", "http://test",
    ]);
  }

  it.each([
    ["postgres-sales", "shop=my_shop", '{"shop":"my_shop"}', "shop_member"],
    ["mysql-support", "support=my_support", '{"support":"my_support"}', "support_member@%"],
    ["sqlite-inventory", "inventory=inventory_copy", '{"inventory":"inventory_copy"}', "42 items"],
  ])("%s with --connection %s posts the form and prints the answer", async (agent, flag, sent, answer) => {
    requestFn.mockResolvedValueOnce({ ...COMPLETED, agent_id: agent, content: answer });

    await runAgent(agent, "--connection", flag, "-o", "json");

    expect(runFn).not.toHaveBeenCalled();
    const call = requestFn.mock.calls[0];
    expect(call?.slice(0, 2)).toEqual(["POST", `/agents/${agent}/runs`]);
    expect(formOf(call).connections).toBe(sent);
    expect(process.exitCode).toBe(0);
  });

  it("--stream sends the override of a Toolbox source on the stream", async () => {
    requestStreamFn.mockRejectedValueOnce(
      refusal(400, "Source support of agent mysql-support is a mysql source and connection my_shop is a postgres connection.", "override_type_mismatch"),
    );

    await expect(runAgent("mysql-support", "--connection", "support=my_shop", "--stream")).rejects.toThrow("__exit__");

    expect(formOf(requestStreamFn.mock.calls[0])).toMatchObject({
      stream: "true",
      connections: '{"support":"my_shop"}',
    });
    expect(errorText(stderr)).toBe(
      "Error: Source support of agent mysql-support is a mysql source and connection my_shop is a postgres connection.\n" +
        "  See the agent's sources and their types: ixora agents sources mysql-support\n",
    );
    expect(process.exitCode).toBe(1);
  });

  it("503 toolbox_at_capacity on an override prints the hint and exits 2", async () => {
    const detail = "Every one of the 3 Toolbox processes is busy. Try again in a few seconds.";
    requestFn.mockRejectedValueOnce(refusal(503, detail, "toolbox_at_capacity"));

    await expect(runAgent("postgres-sales", "--connection", "shop=my_shop")).rejects.toThrow("__exit__");

    expect(errorText(stderr)).toBe(`Error: ${detail}\n  Every Toolbox process is busy. Try again in a few seconds\n`);
    expect(process.exitCode).toBe(2);
  });

  it("403 sqlite_admin_only when a member names a SQLite connection", async () => {
    const detail =
      "Connection 'inventory' is a SQLite file: only an admin adds, changes, checks or explores one. A SQLite file has no login, so a statement can create and write any file the instance can write.";
    requestFn.mockRejectedValueOnce(refusal(403, detail, "sqlite_admin_only"));

    await expect(runAgent("sqlite-inventory", "--connection", "inventory=inventory")).rejects.toThrow("__exit__");

    expect(errorText(stderr)).toBe(`Error: ${detail}\n  Only an admin adds, explores or builds on a SQLite connection\n`);
    expect(process.exitCode).toBe(1);
  });
});
