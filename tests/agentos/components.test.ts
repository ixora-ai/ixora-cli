import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// `components` verbs under agno 3.0's archive semantics (#122):
//   * `delete` reports "archived" (DELETE /components/{id} soft-deletes) and
//     points at `components restore`
//   * `restore` calls components.restore and reports "restored"; a 409
//     ("Component is not archived") exits 1 through the standard error path
//   * `list --include-deleted` / `get --include-deleted` forward includeDeleted
//     and surface deleted_at
//   * `get` / `create` print component_id in the ID row and no Stage row

const listFn = vi.fn();
const getFn = vi.fn();
const createFn = vi.fn();
const deleteFn = vi.fn();
const restoreFn = vi.fn();
const updateFn = vi.fn();
const listConfigsFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    components = {
      list: listFn,
      get: getFn,
      create: createFn,
      delete: deleteFn,
      restore: restoreFn,
      update: updateFn,
      listConfigs: listConfigsFn,
    };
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
const { clearAgentOSContext } = await import(
  "../../src/lib/agentos-context.js"
);
const { APIError } = await import("@worksofadam/agentos-sdk");

const BASE = ["--url", "http://test"];
const LIVE = {
  component_id: "cli-122-agent",
  component_type: "agent",
  name: "cli-122 agent",
  description: "",
  current_version: 1,
  created_at: 1757000000,
  deleted_at: null,
};
const ARCHIVED = { ...LIVE, deleted_at: 1757000100 };
const META = { page: 1, limit: 20, total_pages: 1, total_count: 2 };

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

async function run(args: string[]): Promise<void> {
  const program = createProgram();
  program.exitOverride();
  try {
    await program.parseAsync(["node", "ixora", ...args, ...BASE]);
  } catch (err) {
    // handleError() ends in process.exit(), which the spy turns into a throw.
    if (!(err instanceof Error && err.message === "__exit__")) throw err;
  }
}

describe("components commands", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;

  const stdout = () => strip(outSpy.mock.calls.map((c) => String(c[0])).join(""));
  const stderr = () => strip(errSpy.mock.calls.map((c) => String(c[0])).join(""));

  beforeEach(() => {
    vi.clearAllMocks();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    outSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((() => true) as never);
    errSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((() => true) as never);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("delete reports archived and points at restore", async () => {
    deleteFn.mockResolvedValueOnce(undefined);

    await run(["components", "delete", "cli-122-agent", "-o", "table"]);

    expect(deleteFn).toHaveBeenCalledWith("cli-122-agent");
    expect(stderr()).toContain("Component cli-122-agent archived");
    expect(stderr()).toContain("ixora components restore cli-122-agent");
    expect(stderr()).not.toContain("deleted");
    expect(process.exitCode).toBe(0);
  });

  it("restore calls components.restore and reports restored", async () => {
    restoreFn.mockResolvedValueOnce(LIVE);

    await run(["components", "restore", "cli-122-agent", "-o", "json"]);

    expect(restoreFn).toHaveBeenCalledWith("cli-122-agent");
    expect(JSON.parse(stdout())).toEqual({
      component_id: "cli-122-agent",
      action: "restored",
    });
    expect(process.exitCode).toBe(0);
  });

  it("restore of a component that is not archived surfaces the 409 and exits 1", async () => {
    restoreFn.mockRejectedValueOnce(
      new APIError(409, "Component is not archived"),
    );

    await run(["components", "restore", "cli-122-agent"]);

    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain("Error:");
    expect(stderr()).toContain("409");
    expect(stderr()).toContain("Component is not archived");
  });

  it("list forwards --include-deleted and adds the DELETED_AT column", async () => {
    listFn.mockResolvedValue({ data: [LIVE, ARCHIVED], meta: META });

    await run(["components", "list", "-o", "table"]);
    expect(listFn.mock.calls[0]?.[0].includeDeleted).toBeFalsy();
    expect(stdout()).not.toContain("DELETED_AT");

    outSpy.mockClear();
    // Three days after the fixture's deleted_at (2025-09-04 15:35 UTC).
    vi.setSystemTime(new Date("2025-09-07T15:35:00Z"));
    await run(["components", "list", "--include-deleted", "-o", "table"]);
    vi.useRealTimers();
    expect(listFn.mock.calls[1]?.[0].includeDeleted).toBe(true);
    expect(stdout()).toContain("DELETED_AT");
    expect(stdout()).toContain("3d ago");

    outSpy.mockClear();
    await run(["components", "list", "--include-deleted", "-o", "wide"]);
    expect(stdout()).toContain("2025-09-04T15:35:00Z");
  });

  it("get prints component_id in the ID row and no Stage row", async () => {
    getFn.mockResolvedValueOnce(LIVE);

    await run(["components", "get", "cli-122-agent", "-o", "table"]);

    expect(getFn).toHaveBeenCalledWith("cli-122-agent", {
      includeDeleted: undefined,
    });
    expect(stdout()).toMatch(/ID:\s+cli-122-agent/);
    expect(stdout()).not.toContain("Stage");
    expect(stdout()).not.toContain("Deleted");
    expect(stdout()).toMatch(/Created:\s+2025-09-04T15:33:20Z/);
  });

  it("get --include-deleted forwards the flag and shows the Deleted row", async () => {
    getFn.mockResolvedValueOnce(ARCHIVED);

    await run([
      "components",
      "get",
      "cli-122-agent",
      "--include-deleted",
      "-o",
      "table",
    ]);

    expect(getFn).toHaveBeenCalledWith("cli-122-agent", {
      includeDeleted: true,
    });
    expect(stdout()).toMatch(/ID:\s+cli-122-agent/);
    expect(stdout()).toMatch(/Deleted:\s+2025-09-04T15:35:00Z/);
  });

  it("create prints component_id in the ID row", async () => {
    createFn.mockResolvedValueOnce(LIVE);

    await run([
      "components",
      "create",
      "--name",
      "cli-122 agent",
      "--type",
      "agent",
      "-o",
      "table",
    ]);

    expect(stdout()).toMatch(/ID:\s+cli-122-agent/);
    expect(stdout()).not.toContain("Stage");
    expect(process.exitCode).toBe(0);
  });

  it("update no longer accepts --config or --stage (the SDK never sent them)", async () => {
    await run([
      "components",
      "update",
      "cli-122-agent",
      "--config",
      "{}",
      "-o",
      "table",
    ]).catch(() => undefined);
    expect(updateFn).not.toHaveBeenCalled();
    expect(stderr()).toContain("unknown option '--config'");

    errSpy.mockClear();
    await run([
      "components",
      "update",
      "cli-122-agent",
      "--stage",
      "published",
    ]).catch(() => undefined);
    expect(updateFn).not.toHaveBeenCalled();
    expect(stderr()).toContain("unknown option '--stage'");
  });

  it("update sends only the fields it supports", async () => {
    updateFn.mockResolvedValueOnce({ ...LIVE, name: "renamed" });

    await run([
      "components",
      "update",
      "cli-122-agent",
      "--name",
      "renamed",
      "-o",
      "table",
    ]);

    expect(updateFn).toHaveBeenCalledWith("cli-122-agent", { name: "renamed" });
    expect(stderr()).toContain("Component updated.");
  });

  it("config list shows the stage and a readable CREATED_AT", async () => {
    listConfigsFn.mockResolvedValueOnce([
      {
        component_id: "cli-122-agent",
        version: 1,
        stage: "published",
        config: {},
        created_at: 1757000000,
      },
    ]);

    await run(["components", "config", "list", "cli-122-agent", "-o", "wide"]);

    expect(stdout()).toContain("STAGE");
    expect(stdout()).not.toContain("STATUS");
    expect(stdout()).toContain("published");
    expect(stdout()).toContain("2025-09-04T15:33:20Z");
    expect(stdout()).not.toContain("1757000000");
  });
});
