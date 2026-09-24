import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// `memories` verbs against agno 3.0's memory routes:
//   * `optimize` sends apply=false unless --apply (agno defaults to apply=True)
//   * `update` fills the fields it is not changing from the stored memory and
//     sends user_id (PATCH /memories/{id} needs memory + user_id and resets
//     omitted topics)
//   * `stats` renders the {data, meta} page and last_memory_updated_at

const requestFn = vi.fn();
const getFn = vi.fn();
const optimizeFn = vi.fn();
const getStatsFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    memories = { get: getFn, optimize: optimizeFn, getStats: getStatsFn };
  }
  class StubError extends Error {}
  return {
    AgentOSClient,
    APIError: StubError,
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

const BASE = ["--url", "http://test"];
const STORED = {
  memory_id: "mem-1",
  memory: "Prefers short answers.",
  topics: ["preferences"],
  user_id: "devuser",
};

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

async function run(args: string[]): Promise<void> {
  const program = createProgram();
  program.exitOverride();
  await program.parseAsync(["node", "ixora", ...args, ...BASE]);
}

describe("memories commands", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  const stdout = () => strip(outSpy.mock.calls.map((c) => String(c[0])).join(""));
  const stderr = () => strip(errSpy.mock.calls.map((c) => String(c[0])).join(""));

  beforeEach(() => {
    vi.clearAllMocks();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    outSpy = vi.spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    errSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("optimize without --apply sends apply=false and says previewed", async () => {
    optimizeFn.mockResolvedValue({ memories: [] });

    await run(["memories", "optimize", "--user-id", "devuser", "-o", "table"]);
    expect(optimizeFn.mock.calls[0]?.[0].apply).toBe(false);
    expect(stderr()).toContain("previewed");

    await run(["memories", "optimize", "--user-id", "devuser", "--apply", "-o", "table"]);
    expect(optimizeFn.mock.calls[1]?.[0].apply).toBe(true);
    expect(stderr()).toContain("applied");
  });

  it("update --topics keeps the stored memory text and owner", async () => {
    getFn.mockResolvedValue(STORED);
    requestFn.mockResolvedValue(STORED);

    await run(["memories", "update", "mem-1", "--topics", "style, tone", "-o", "table"]);

    expect(requestFn).toHaveBeenCalledTimes(1);
    const [method, path, init] = requestFn.mock.calls[0]!;
    expect(method).toBe("PATCH");
    expect(path).toBe("/memories/mem-1");
    expect(init.body).toEqual({
      memory: "Prefers short answers.",
      topics: ["style", "tone"],
      user_id: "devuser",
    });
    expect(stderr()).toContain("Memory updated.");
  });

  it("update --memory keeps the stored topics; --user-id and --db-id are sent", async () => {
    getFn.mockResolvedValue(STORED);
    requestFn.mockResolvedValue(STORED);

    await run([
      "memories", "update", "mem-1",
      "--memory", "Prefers tables.",
      "--user-id", "admin",
      "--db-id", "ixora-db",
      "-o", "table",
    ]);

    expect(getFn).toHaveBeenCalledWith("mem-1", { dbId: "ixora-db" });
    const [, path, init] = requestFn.mock.calls[0]!;
    expect(path).toBe("/memories/mem-1?db_id=ixora-db");
    expect(init.body).toEqual({
      memory: "Prefers tables.",
      topics: ["preferences"],
      user_id: "admin",
    });
  });

  it("update with nothing to change fails without calling the server", async () => {
    await run(["memories", "update", "mem-1", "-o", "table"]);

    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain("Nothing to update");
    expect(getFn).not.toHaveBeenCalled();
    expect(requestFn).not.toHaveBeenCalled();
  });

  it("stats renders the paginated rows with LAST_UPDATED", async () => {
    getStatsFn.mockResolvedValue({
      data: [
        {
          user_id: "devuser",
          total_memories: 4,
          last_memory_updated_at: "2025-09-04T15:33:20Z",
        },
      ],
      meta: { page: 1, limit: 20, total_pages: 1, total_count: 1 },
    });

    await run(["memories", "stats", "-o", "wide"]);

    expect(stdout()).toContain("USER_ID");
    expect(stdout()).toContain("devuser");
    expect(stdout()).toContain("2025-09-04T15:33:20Z");
  });
});
