import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `ixora mcp tools` drives the instance's /mcp-tools routes: the request each
// command sends, the failures before any request, and the list's two shapes.

const requestFn = vi.fn();
const selectFn = vi.fn();
const inputFn = vi.fn();
const confirmFn = vi.fn();

vi.mock("@inquirer/prompts", () => ({
  checkbox: vi.fn(),
  confirm: confirmFn,
  password: vi.fn(),
  input: inputFn,
  select: selectFn,
}));

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
  }
  class APIError extends Error {
    status: number;
    errorId?: string;
    constructor(status: number, message = "", _id?: string, _headers?: unknown, options?: { errorId?: string }) {
      super(message);
      this.status = status;
      this.errorId = options?.errorId;
    }
  }
  class StubError extends Error {}
  class NotFoundError extends APIError {}
  return {
    AgentOSClient,
    APIError,
    NotFoundError,
    AuthenticationError: StubError,
    BadRequestError: StubError,
    ConflictError: StubError,
    InternalServerError: StubError,
    RateLimitError: StubError,
    RemoteServerUnavailableError: StubError,
    UnprocessableEntityError: StubError,
  };
});

const { APIError, NotFoundError } = await import("@ibm/agentos-sdk");
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");

const TOOL = {
  name: "order-holds",
  kind: "agent",
  component_id: "order-holds",
  description: "Explains why an order is on hold.",
  description_set: false,
  added_by: "devuser",
  created_at: "2026-12-23T18:00:00Z",
  updated_at: "2026-12-23T18:00:00Z",
};
const LISTING = {
  builtin_enabled: true,
  builtin: [
    { name: "get_run", served: true },
    { name: "run_agent", served: true },
  ],
  tools: [TOOL],
};

let stdout = "";
let stderr = "";
const tty = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };

function terminal(on: boolean): void {
  Object.defineProperty(process.stdin, "isTTY", { value: on, configurable: true });
  Object.defineProperty(process.stdout, "isTTY", { value: on, configurable: true });
}

async function run(...args: string[]): Promise<void> {
  const program = createProgram();
  program.exitOverride();
  try {
    await program.parseAsync(["node", "ixora", "--url", "http://test", "mcp", "tools", ...args]);
  } catch (err) {
    if (!(err instanceof Error && err.message === "__exit__")) throw err;
  }
}

const sent = () => requestFn.mock.calls.map(([method, path, options]) => [method, path, options?.body]);

beforeEach(() => {
  stdout = "";
  stderr = "";
  process.exitCode = undefined;
  terminal(false);
  requestFn.mockReset();
  selectFn.mockReset();
  confirmFn.mockReset();
  vi.spyOn(process, "exit").mockImplementation((() => {
    throw new Error("__exit__");
  }) as never);
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => ((stdout += String(chunk)), true));
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => ((stderr += String(chunk)), true));
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process.stdin, "isTTY", { value: tty.stdin, configurable: true });
  Object.defineProperty(process.stdout, "isTTY", { value: tty.stdout, configurable: true });
  process.exitCode = undefined;
  resetClient();
  clearAgentOSContext();
});

describe("mcp tools add", () => {
  it("sends only what was given", async () => {
    requestFn.mockResolvedValue(TOOL);
    await run("add", "--agent", "order-holds");
    expect(sent()).toEqual([["POST", "/mcp-tools", { kind: "agent", component_id: "order-holds" }]]);
    expect(JSON.parse(stdout)).toMatchObject({ name: "order-holds", action: "added" });
  });

  it("sends the name and description of a team's tool", async () => {
    requestFn.mockResolvedValue({ ...TOOL, kind: "team", name: "ops" });
    await run("add", "--team", "ops-team", "--as", "ops", "--description", "Runs operations.");
    expect(sent()[0][2]).toEqual({
      kind: "team",
      component_id: "ops-team",
      name: "ops",
      description: "Runs operations.",
    });
  });

  it.each([[[]], [["--agent", "a", "--team", "b"]]])("refuses %j before any request", async (args) => {
    await run("add", ...args);
    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr).toContain("--agent");
    expect(process.exitCode).toBe(1);
  });

  it("names the agent and the list command when it is not there", async () => {
    requestFn.mockRejectedValue(new NotFoundError(404, "No published agent 'nope'."));
    await run("add", "--agent", "nope");
    expect(stderr).toContain("Published agent 'nope' not found. Run `ixora agents list`");
  });

  it("prints the instance's refusal", async () => {
    requestFn.mockRejectedValue(
      new APIError(409, "The agent 'order-holds' is already published as 'holds'.", undefined, undefined, {
        errorId: "mcp_tool_exists",
      }),
    );
    await run("add", "--agent", "order-holds");
    expect(stderr).toContain("already published as 'holds'");
    expect(process.exitCode).toBe(1);
  });
});

describe("mcp tools list", () => {
  it("prints the published tools as JSON in a pipe", async () => {
    requestFn.mockResolvedValue(LISTING);
    await run("list");
    expect(JSON.parse(stdout).data).toEqual([TOOL]);
  });

  it("adds the built-in tools with --all", async () => {
    requestFn.mockResolvedValue(LISTING);
    await run("list", "--all");
    expect(JSON.parse(stdout).data.slice(1)).toEqual([
      { name: "get_run", kind: "builtin", served: true },
      { name: "run_agent", kind: "builtin", served: true },
    ]);
  });

  it("says in a table when the built-in tools are off", async () => {
    terminal(true);
    requestFn.mockResolvedValue({
      ...LISTING,
      builtin_enabled: false,
      builtin: [
        { name: "get_run", served: true },
        { name: "run_agent", served: false },
      ],
    });
    await run("list");
    expect(stdout).toContain("agent:order-holds");
    expect(stderr).toContain("Built-in tools: off, except get_run");
  });
});

describe("mcp tools update", () => {
  it("clears the description with an empty one", async () => {
    requestFn.mockResolvedValue(TOOL);
    await run("update", "order-holds", "--as", "holds", "--description", "");
    expect(sent()).toEqual([["PATCH", "/mcp-tools/order-holds", { name: "holds", description: null }]]);
  });

  it("refuses when nothing changes", async () => {
    await run("update", "order-holds");
    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr).toContain("Nothing to change");
  });
});

describe("mcp tools remove", () => {
  it("removes the named tool", async () => {
    requestFn.mockResolvedValue(undefined);
    await run("remove", "order-holds");
    expect(sent()).toEqual([["DELETE", "/mcp-tools/order-holds", undefined]]);
  });

  it("names the tool that is not there", async () => {
    requestFn.mockRejectedValue(new NotFoundError(404, "No published tool 'gone'."));
    await run("remove", "gone");
    expect(stderr).toContain("MCP tool 'gone' not found. Run `ixora mcp tools list`");
  });

  it("needs a name without a terminal", async () => {
    await run("remove");
    expect(requestFn).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });
});

describe("mcp tools builtin", () => {
  it.each([
    ["on", true],
    ["off", false],
  ])("%s", async (state, enabled) => {
    requestFn.mockResolvedValue(undefined);
    await run("builtin", state);
    expect(sent()).toEqual([["PUT", "/mcp-tools:builtin", { enabled }]]);
    expect(JSON.parse(stdout)).toEqual({ builtin_enabled: enabled, action: "updated" });
  });
});
