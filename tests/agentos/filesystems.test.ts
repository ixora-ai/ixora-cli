import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `ixora filesystems` reads agno's /filesystem routes and ixora's
// /file-stores through client.request. Asserts the route and query each
// command sends, the --agent form of the browse commands, following a file's
// parts to the end, the tables, and the private/public PUT.

const requestFn = vi.fn();

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
  }
  class APIError extends Error {
    status: number;
    constructor(status: number, message = "") {
      super(message);
      this.status = status;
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

const { APIError } = await import("@ibm/agentos-sdk");
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");

const BASE = ["--url", "http://test"];
const META = { page: 1, limit: 50, total_pages: 1, total_count: 1, search_time_ms: 1 };
const STORE = {
  name: "acmedev-perf",
  namespace: "shared/acmedev-perf",
  owner: "devuser",
  private: false,
  agents: [
    { id: "perf-watch", access: "read_write" },
    { id: "perf-report", access: "read" },
  ],
  created_at: "2026-12-04T10:00:00Z",
  updated_at: "2026-12-04T10:00:00Z",
};

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

async function run(args: string[]): Promise<void> {
  const program = createProgram();
  program.exitOverride();
  try {
    await program.parseAsync(["node", "ixora", ...args, ...BASE]);
  } catch (err) {
    if (!(err instanceof Error && err.message === "__exit__")) throw err;
  }
}

describe("filesystems commands", () => {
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
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  it("list reads the namespaces and shows each filesystem's agents", async () => {
    requestFn.mockResolvedValueOnce({
      namespaces: [
        { id: "company", namespace: "company", company: true, agents: [], file_count: 3, total_bytes: 120 },
        {
          id: "shared/acmedev-perf",
          namespace: "shared/acmedev-perf",
          company: false,
          agents: [{ id: "perf-watch" }, { id: "perf-report", access: "read_only" }],
          file_count: 2,
          total_bytes: 40,
        },
      ],
      meta: META,
    });

    await run(["filesystems", "list", "--agent", "perf-watch", "-o", "table"]);

    expect(requestFn).toHaveBeenCalledWith("GET", "/filesystem/namespaces?agent_id=perf-watch&limit=50&page=1");
    expect(stdout()).toMatch(/shared\/acmedev-perf\s+store\s+perf-watch, perf-report\s+2\s+40/);
    expect(stdout()).toMatch(/company\s+company/);
  });

  it("files searches contents across filesystems", async () => {
    requestFn.mockResolvedValueOnce({ entries: [], meta: META });

    await run(["filesystems", "files", "--search", "cpu", "--sort", "updated_at", "--desc"]);

    expect(requestFn).toHaveBeenCalledWith(
      "GET",
      "/filesystem/files?query=cpu&sort_by=updated_at&sort_order=desc&limit=50&page=1",
    );
  });

  it.each([
    [["shared/acmedev-perf", "snapshots"], "filesystem_id=shared%2Facmedev-perf&directory=snapshots"],
    [["--agent", "perf-watch", "snapshots"], "agent_id=perf-watch&directory=snapshots"],
    [["--agent", "perf-watch"], "agent_id=perf-watch"],
  ])("entries %j names the filesystem by ID or by agent", async (args, qs) => {
    requestFn.mockResolvedValueOnce({ entries: [{ path: "snapshots/1.json", type: "file", size_bytes: 2 }], meta: META });

    await run(["filesystems", "entries", ...args]);

    expect(requestFn).toHaveBeenCalledWith("GET", `/filesystem/entries?${qs}&limit=50&page=1`);
  });

  it("entries without a filesystem or --agent fails before any request", async () => {
    await run(["filesystems", "entries"]);

    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr()).toContain("Name the filesystem, as `ixora filesystems list` shows its ID, or give --agent <id>.");
    expect(process.exitCode).toBe(1);
  });

  it("read follows next_offset to the end of the file and prints it", async () => {
    requestFn
      .mockResolvedValueOnce({ content: "line 1\n", next_offset: 7 })
      .mockResolvedValueOnce({ content: "line 2", next_offset: null });

    await run(["filesystems", "read", "--agent", "perf-watch", "findings.md", "-o", "table"]);

    expect(requestFn).toHaveBeenNthCalledWith(
      1,
      "GET",
      "/filesystem/content?agent_id=perf-watch&path=findings.md&offset=0",
    );
    expect(requestFn).toHaveBeenNthCalledWith(
      2,
      "GET",
      "/filesystem/content?agent_id=perf-watch&path=findings.md&offset=7",
    );
    expect(stdout()).toBe("line 1\nline 2\n");
  });

  it("read --offset reads one part and says where the next starts", async () => {
    requestFn.mockResolvedValueOnce({ content: "part", next_offset: 40000 });

    await run(["filesystems", "read", "company", "wiki/runbook.md", "--offset", "0", "--user", "devuser", "-o", "table"]);

    expect(requestFn).toHaveBeenCalledTimes(1);
    expect(requestFn).toHaveBeenCalledWith(
      "GET",
      "/filesystem/content?filesystem_id=company&path=wiki%2Frunbook.md&user_id=devuser&offset=0",
    );
    expect(stderr()).toContain("--offset 40000");
  });

  it("search sends the text and the directory", async () => {
    requestFn.mockResolvedValueOnce({
      entries: [{ path: "findings.md", line: 3, match_count: 2, snippet: "cpu at 98%", size_bytes: 10 }],
      meta: META,
    });

    await run(["filesystems", "search", "shared/acmedev-perf", "cpu", "--dir", "weekly", "-o", "table"]);

    expect(requestFn).toHaveBeenCalledWith(
      "GET",
      "/filesystem/search?filesystem_id=shared%2Facmedev-perf&query=cpu&directory=weekly&limit=50&page=1",
    );
    expect(stdout()).toMatch(/findings\.md\s+3\s+2\s+cpu at 98%/);
  });

  it("stores lists shared stores with their attached agents", async () => {
    requestFn.mockResolvedValueOnce([STORE]);

    await run(["filesystems", "stores", "-o", "table"]);

    expect(requestFn).toHaveBeenCalledWith("GET", "/file-stores");
    expect(stdout()).toMatch(/acmedev-perf\s+devuser\s+no\s+perf-watch, perf-report \(read\)/);
  });

  it.each([
    ["private", true],
    ["public", false],
  ])("%s PUTs the store's privacy", async (verb, isPrivate) => {
    requestFn.mockResolvedValueOnce({ ...STORE, private: isPrivate });

    await run(["filesystems", verb as string, "acmedev-perf", "-o", "table"]);

    expect(requestFn).toHaveBeenCalledWith(
      "PUT",
      "/file-stores/acmedev-perf",
      expect.objectContaining({ body: { private: isPrivate } }),
    );
    expect(stderr()).toContain(`Made the file store acmedev-perf ${verb} on test.`);
  });

  it("a non-owner's private is refused with the server's message", async () => {
    requestFn.mockRejectedValueOnce(
      new APIError(403, "The file store 'acmedev-perf' is owned by devuser: only its owner or an admin may change it."),
    );

    await run(["filesystems", "private", "acmedev-perf"]);

    expect(stderr()).toContain("only its owner or an admin may change it");
    expect(process.exitCode).toBe(1);
  });
});
