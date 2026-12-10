import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `ixora learnings` drives agno 3.0's `/learnings` routes through
// `client.learnings.*`. Every verb must:
//   * call the matching SDK method with the camelCase option keys the SDK
//     uses for memories (learningType, userId, sortBy, dbId, …)
//   * render the documented table columns in table mode and pass the API
//     payload through untouched under `-o json`
//   * validate client-side (required --namespace, --content vs the
//     learned_knowledge shorthand, at-least-one-field on update) before any
//     request is made
//   * map a 409 on create to the "identity-keyed type, use update" message
//   * honour --dry-run on delete / delete-user without deleting

const listFn = vi.fn();
const getFn = vi.fn();
const createFn = vi.fn();
const updateFn = vi.fn();
const deleteFn = vi.fn();
const listUsersFn = vi.fn();
const deleteUserFn = vi.fn();
const requestFn = vi.fn();

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
    learnings = {
      list: listFn,
      get: getFn,
      create: createFn,
      update: updateFn,
      delete: deleteFn,
      listUsers: listUsersFn,
      deleteUser: deleteUserFn,
    };
    request = requestFn;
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

const { APIError } = await import("@ibm/agentos-sdk");
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import(
  "../../src/lib/agentos-context.js"
);

const BASE = ["--url", "http://test"];
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

// 2026-09-17T10:22:05Z
const UPDATED_EPOCH = 1_789_640_525;

const LEARNING = {
  learning_id: "lrn-1",
  learning_type: "learned_knowledge",
  namespace: "ibmi",
  user_id: null,
  agent_id: "ibmi-sql-agent",
  team_id: null,
  session_id: null,
  entity_id: null,
  entity_type: null,
  content: {
    title: "Qualify tables in QSYS2",
    learning: "Always schema-qualify catalog views.",
    tags: ["sql"],
  },
  metadata: { source: "operator" },
  created_at: UPDATED_EPOCH - 60,
  updated_at: UPDATED_EPOCH,
};

const META = { page: 1, limit: 20, total_pages: 1, total_count: 1 };

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | undefined;
}

let outSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;

async function run(argv: string[]): Promise<RunResult> {
  const program = createProgram();
  program.exitOverride();
  await program.parseAsync(["node", "ixora", "learnings", ...argv, ...BASE]);
  return {
    stdout: outSpy.mock.calls.map((c) => String(c[0])).join(""),
    stderr: stripAnsi(errSpy.mock.calls.map((c) => String(c[0])).join("")),
    code: process.exitCode as number | undefined,
  };
}

describe("ixora learnings", () => {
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

  describe("list", () => {
    it("forwards every filter with the SDK's camelCase keys", async () => {
      listFn.mockResolvedValueOnce({ data: [], meta: META });

      await run([
        "list",
        "--type", "learned_knowledge",
        "--namespace", "ibmi",
        "--user-id", "alice",
        "--agent-id", "a1",
        "--team-id", "t1",
        "--session-id", "s1",
        "--entity-id", "e1",
        "--entity-type", "person",
        "--limit", "5",
        "--page", "2",
        "--sort-by", "created_at",
        "--sort-order", "asc",
        "--db-id", "db1",
        "-o", "json",
      ]);

      expect(listFn).toHaveBeenCalledWith({
        learningType: "learned_knowledge",
        namespace: "ibmi",
        userId: "alice",
        agentId: "a1",
        teamId: "t1",
        sessionId: "s1",
        entityId: "e1",
        entityType: "person",
        limit: 5,
        page: 2,
        sortBy: "created_at",
        sortOrder: "asc",
        dbId: "db1",
      });
    });

    it("defaults --limit to 20 and --page to 1", async () => {
      listFn.mockResolvedValueOnce({ data: [], meta: META });

      await run(["list", "-o", "json"]);

      expect(listFn).toHaveBeenCalledWith(
        expect.objectContaining({ limit: 20, page: 1 }),
      );
    });

    it("renders ID/TYPE/NAMESPACE/USER/AGENT/SUMMARY/UPDATED in table mode", async () => {
      listFn.mockResolvedValueOnce({ data: [LEARNING], meta: META });

      const { stdout, code } = await run(["list", "-o", "table"]);

      const out = stripAnsi(stdout);
      for (const col of ["ID", "TYPE", "NAMESPACE", "USER", "AGENT", "SUMMARY", "UPDATED"]) {
        expect(out).toContain(col);
      }
      expect(out).toContain("lrn-1");
      expect(out).toContain("learned_knowledge");
      expect(out).toContain("ibmi");
      expect(out).toContain("ibmi-sql-agent");
      expect(out).toContain("Qualify tables in QSYS2");
      expect(out).toContain("2026-09-17T10:22:05Z");
      expect(code).toBe(0);
    });

    it("SUMMARY falls back to content.summary, then the first string value, truncated", async () => {
      const long = "x".repeat(80);
      listFn.mockResolvedValueOnce({
        data: [
          { ...LEARNING, learning_id: "l-summary", content: { summary: "A summary", n: 1 } },
          { ...LEARNING, learning_id: "l-first", content: { count: 3, note: "first string" } },
          { ...LEARNING, learning_id: "l-long", content: { title: long } },
        ],
        meta: META,
      });

      const { stdout } = await run(["list", "-o", "table"]);

      const out = stripAnsi(stdout);
      expect(out).toContain("A summary");
      expect(out).toContain("first string");
      expect(out).not.toContain(long);
      expect(out).toContain(`${"x".repeat(59)}…`);
    });

    it("-o json passes the {data, meta} payload through untouched", async () => {
      listFn.mockResolvedValueOnce({ data: [LEARNING], meta: META });

      const { stdout } = await run(["list", "-o", "json"]);

      expect(JSON.parse(stdout)).toEqual({ data: [LEARNING], meta: META });
    });
  });

  describe("get", () => {
    it("prints the identity fields plus Content and Metadata JSON blocks", async () => {
      getFn.mockResolvedValueOnce(LEARNING);

      const { stdout, code } = await run(["get", "lrn-1", "--db-id", "db1", "-o", "table"]);

      expect(getFn).toHaveBeenCalledWith("lrn-1", { dbId: "db1" });
      const out = stripAnsi(stdout);
      expect(out).toContain("Learning ID:");
      expect(out).toContain("lrn-1");
      expect(out).toContain("Type:");
      expect(out).toContain("Namespace:");
      expect(out).toContain("Updated At:");
      expect(out).toContain("2026-09-17T10:22:05Z");
      expect(out).toContain("Content:");
      expect(out).toContain('"learning": "Always schema-qualify catalog views."');
      expect(out).toContain("Metadata:");
      expect(out).toContain('"source": "operator"');
      expect(code).toBe(0);
    });

    it("-o json passes the learning through untouched", async () => {
      getFn.mockResolvedValueOnce(LEARNING);

      const { stdout } = await run(["get", "lrn-1", "-o", "json"]);

      expect(JSON.parse(stdout)).toEqual(LEARNING);
    });
  });

  describe("create", () => {
    it("--content sends the parsed object with the default learned_knowledge type", async () => {
      createFn.mockResolvedValueOnce(LEARNING);

      const { stderr, code } = await run([
        "create",
        "--namespace", "ibmi",
        "--content", '{"title":"T","learning":"L"}',
        "--agent-id", "ibmi-sql-agent",
        "--metadata", '{"source":"operator"}',
        "-o", "table",
      ]);

      expect(createFn).toHaveBeenCalledWith({
        learningType: "learned_knowledge",
        content: { title: "T", learning: "L" },
        namespace: "ibmi",
        userId: undefined,
        agentId: "ibmi-sql-agent",
        teamId: undefined,
        sessionId: undefined,
        entityId: undefined,
        entityType: undefined,
        metadata: { source: "operator" },
        dbId: undefined,
      });
      expect(stderr).toContain(
        "Created learning lrn-1 (learned_knowledge, namespace ibmi)",
      );
      expect(code).toBe(0);
    });

    it("--content-file reads the object from disk", async () => {
      createFn.mockResolvedValueOnce(LEARNING);
      const dir = mkdtempSync(join(tmpdir(), "ixora-learnings-"));
      const file = join(dir, "content.json");
      writeFileSync(file, JSON.stringify({ title: "F", learning: "from file" }));

      await run(["create", "--namespace", "ibmi", "--content-file", file, "-o", "json"]);

      expect(createFn).toHaveBeenCalledWith(
        expect.objectContaining({ content: { title: "F", learning: "from file" } }),
      );
    });

    it("--type with identity fields forwards them all", async () => {
      createFn.mockResolvedValueOnce({ ...LEARNING, learning_type: "entity_memory" });

      await run([
        "create",
        "--type", "entity_memory",
        "--namespace", "ibmi",
        "--content", '{"facts":["x"]}',
        "--user-id", "alice",
        "--team-id", "t1",
        "--session-id", "s1",
        "--entity-id", "e1",
        "--entity-type", "person",
        "--db-id", "db1",
        "-o", "json",
      ]);

      expect(createFn).toHaveBeenCalledWith({
        learningType: "entity_memory",
        content: { facts: ["x"] },
        namespace: "ibmi",
        userId: "alice",
        agentId: undefined,
        teamId: "t1",
        sessionId: "s1",
        entityId: "e1",
        entityType: "person",
        metadata: undefined,
        dbId: "db1",
      });
    });

    it("shorthand flags build learned_knowledge content", async () => {
      createFn.mockResolvedValueOnce(LEARNING);

      await run([
        "create",
        "--namespace", "ibmi",
        "--title", "Qualify tables in QSYS2",
        "--learning", "Always schema-qualify catalog views.",
        "--context", "SQL0206 on unqualified catalog names",
        "--tags", "sql, sql0206",
        "-o", "json",
      ]);

      expect(createFn).toHaveBeenCalledWith(
        expect.objectContaining({
          learningType: "learned_knowledge",
          namespace: "ibmi",
          content: {
            title: "Qualify tables in QSYS2",
            learning: "Always schema-qualify catalog views.",
            context: "SQL0206 on unqualified catalog names",
            tags: ["sql", "sql0206"],
          },
        }),
      );
    });

    it("-o json prints the created learning", async () => {
      createFn.mockResolvedValueOnce(LEARNING);

      const { stdout, stderr } = await run([
        "create", "--namespace", "ibmi", "--title", "T", "--learning", "L", "-o", "json",
      ]);

      expect(JSON.parse(stdout)).toEqual(LEARNING);
      expect(stderr).not.toContain("Success:");
    });

    it("rejects --content combined with the shorthand", async () => {
      const { stderr, code } = await run([
        "create", "--namespace", "ibmi", "--content", "{}", "--title", "T", "-o", "table",
      ]);

      expect(createFn).not.toHaveBeenCalled();
      expect(stderr).toContain("Error:");
      expect(stderr).toContain("not both");
      expect(code).toBe(1);
    });

    it("rejects a create with no content at all", async () => {
      const { stderr, code } = await run(["create", "--namespace", "ibmi", "-o", "table"]);

      expect(createFn).not.toHaveBeenCalled();
      expect(stderr).toContain("--content");
      expect(stderr).toContain("--title");
      expect(code).toBe(1);
    });

    it("shorthand needs both --title and --learning", async () => {
      const { stderr, code } = await run([
        "create", "--namespace", "ibmi", "--title", "only a title", "-o", "table",
      ]);

      expect(createFn).not.toHaveBeenCalled();
      expect(stderr).toContain("--learning");
      expect(code).toBe(1);
    });

    it("shorthand is refused for non-learned_knowledge types", async () => {
      const { stderr, code } = await run([
        "create", "--type", "user_memory", "--namespace", "ibmi",
        "--title", "T", "--learning", "L", "-o", "table",
      ]);

      expect(createFn).not.toHaveBeenCalled();
      expect(stderr).toContain("user_memory");
      expect(stderr).toContain("--content");
      expect(code).toBe(1);
    });

    it("rejects --content that is not a JSON object", async () => {
      const { stderr, code } = await run([
        "create", "--namespace", "ibmi", "--content", "[1,2]", "-o", "table",
      ]);

      expect(createFn).not.toHaveBeenCalled();
      expect(stderr).toContain("--content must be a JSON object");
      expect(code).toBe(1);
    });

    it("requires --namespace", async () => {
      await expect(
        run(["create", "--title", "T", "--learning", "L", "-o", "table"]),
      ).rejects.toThrow();

      expect(createFn).not.toHaveBeenCalled();
      const err = stripAnsi(errSpy.mock.calls.map((c) => String(c[0])).join(""));
      expect(err).toContain("Error:");
      expect(err).toContain("--namespace");
    });

    it("maps a 409 to the identity-keyed-type message pointing at update", async () => {
      createFn.mockRejectedValueOnce(new APIError(409, "already exists"));

      const { stderr, code } = await run([
        "create", "--type", "user_profile", "--namespace", "ibmi",
        "--user-id", "alice", "--content", '{"name":"Alice"}', "-o", "table",
      ]);

      expect(stderr).toContain("Error:");
      expect(stderr).toContain("'user_profile' record already exists");
      expect(stderr).toContain("user_profile, user_memory, session_context, entity_memory");
      expect(stderr).toContain("ixora learnings update");
      expect(stderr).not.toContain("Success:");
      expect(code).toBe(1);
    });
  });

  describe("update", () => {
    it("--content alone sends content and leaves metadata undefined", async () => {
      updateFn.mockResolvedValueOnce(LEARNING);

      const { stderr, code } = await run([
        "update", "lrn-1", "--content", '{"title":"T2","learning":"L2"}', "-o", "table",
      ]);

      expect(updateFn).toHaveBeenCalledWith("lrn-1", {
        content: { title: "T2", learning: "L2" },
        metadata: undefined,
        dbId: undefined,
      });
      expect(stderr).toContain("Learning updated.");
      expect(code).toBe(0);
    });

    it("--metadata alone sends metadata and leaves content undefined", async () => {
      updateFn.mockResolvedValueOnce(LEARNING);

      await run(["update", "lrn-1", "--metadata", '{"reviewed":true}', "--db-id", "db1", "-o", "json"]);

      expect(updateFn).toHaveBeenCalledWith("lrn-1", {
        content: undefined,
        metadata: { reviewed: true },
        dbId: "db1",
      });
    });

    it("-o json emits the mutation object", async () => {
      updateFn.mockResolvedValueOnce(LEARNING);

      const { stdout } = await run(["update", "lrn-1", "--metadata", "{}", "-o", "json"]);

      expect(JSON.parse(stdout)).toEqual({ learning_id: "lrn-1", action: "updated" });
    });

    it("rejects an update with neither --content nor --metadata", async () => {
      const { stderr, code } = await run(["update", "lrn-1", "-o", "table"]);

      expect(updateFn).not.toHaveBeenCalled();
      expect(stderr).toContain("Nothing to update");
      expect(code).toBe(1);
    });
  });

  describe("delete", () => {
    it("deletes and reports", async () => {
      deleteFn.mockResolvedValueOnce(undefined);

      const { stdout } = await run(["delete", "lrn-1", "--db-id", "db1", "-o", "json"]);

      expect(deleteFn).toHaveBeenCalledWith("lrn-1", { dbId: "db1" });
      expect(JSON.parse(stdout)).toEqual({ learning_id: "lrn-1", action: "deleted" });
    });

    it("--dry-run verifies the learning and emits the plan without deleting", async () => {
      getFn.mockResolvedValueOnce(LEARNING);

      const { stdout, code } = await run(["delete", "lrn-1", "--dry-run"]);

      expect(getFn).toHaveBeenCalledWith("lrn-1", { dbId: undefined });
      expect(deleteFn).not.toHaveBeenCalled();
      expect(JSON.parse(stdout)).toEqual({
        dry_run: true,
        action: "learnings.delete",
        target: "lrn-1",
      });
      expect(code).toBe(0);
    });
  });

  describe("users", () => {
    it("forwards filters and renders USER / LAST UPDATED", async () => {
      listUsersFn.mockResolvedValueOnce({
        data: [{ user_id: "alice", last_learning_updated_at: UPDATED_EPOCH }],
        meta: META,
      });

      const { stdout } = await run([
        "users", "--type", "user_memory", "--user-id", "alice",
        "--limit", "5", "--page", "2", "--sort-by", "user_id", "--sort-order", "desc",
        "--db-id", "db1", "-o", "table",
      ]);

      expect(listUsersFn).toHaveBeenCalledWith({
        learningType: "user_memory",
        userId: "alice",
        limit: 5,
        page: 2,
        sortBy: "user_id",
        sortOrder: "desc",
        dbId: "db1",
      });
      const out = stripAnsi(stdout);
      expect(out).toContain("USER");
      expect(out).toContain("LAST UPDATED");
      expect(out).toContain("alice");
      expect(out).toContain("2026-09-17T10:22:05Z");
    });

    it("-o json passes the payload through", async () => {
      const payload = {
        data: [{ user_id: "alice", last_learning_updated_at: UPDATED_EPOCH }],
        meta: META,
      };
      listUsersFn.mockResolvedValueOnce(payload);

      const { stdout } = await run(["users", "-o", "json"]);

      expect(JSON.parse(stdout)).toEqual(payload);
    });
  });

  describe("delete-user", () => {
    it("deletes every type by default", async () => {
      deleteUserFn.mockResolvedValueOnce(undefined);

      const { stderr, code } = await run(["delete-user", "alice", "-o", "table"]);

      expect(deleteUserFn).toHaveBeenCalledWith("alice", {
        learningType: undefined,
        dbId: undefined,
      });
      expect(stderr).toContain("Deleted all learnings for user alice.");
      expect(code).toBe(0);
    });

    it("--type restricts the delete to one store", async () => {
      deleteUserFn.mockResolvedValueOnce(undefined);

      const { stdout } = await run([
        "delete-user", "alice", "--type", "user_memory", "--db-id", "db1", "-o", "json",
      ]);

      expect(deleteUserFn).toHaveBeenCalledWith("alice", {
        learningType: "user_memory",
        dbId: "db1",
      });
      expect(JSON.parse(stdout)).toEqual({
        user_id: "alice",
        learning_type: "user_memory",
        action: "deleted",
      });
    });

    it("--dry-run verifies the user has learnings and emits the plan", async () => {
      listUsersFn.mockResolvedValueOnce({
        data: [{ user_id: "alice", last_learning_updated_at: UPDATED_EPOCH }],
        meta: META,
      });

      const { stdout, code } = await run([
        "delete-user", "alice", "--type", "user_memory", "--dry-run",
      ]);

      expect(listUsersFn).toHaveBeenCalledWith({
        userId: "alice",
        learningType: "user_memory",
        limit: 1,
        dbId: undefined,
      });
      expect(deleteUserFn).not.toHaveBeenCalled();
      expect(JSON.parse(stdout)).toEqual({
        dry_run: true,
        action: "learnings.delete-user",
        target: "alice",
        payload: { learning_type: "user_memory" },
      });
      expect(code).toBe(0);
    });

    it("--dry-run errors when the user has no learnings", async () => {
      listUsersFn.mockResolvedValueOnce({ data: [], meta: META });

      const { stderr, code } = await run(["delete-user", "nobody", "--dry-run"]);

      expect(deleteUserFn).not.toHaveBeenCalled();
      expect(stderr).toContain("No learnings found for user 'nobody'");
      expect(code).toBe(1);
    });
  });
});

/** An Ixora refusal as the SDK raises it: status, message and `error_id`. */
function refusal(status: number, errorId: string, message: string) {
  const err = new APIError(status, message) as InstanceType<typeof APIError> & { errorId?: string };
  err.errorId = errorId;
  return err;
}

describe("ixora learnings knowledge and promote (ixora-tb phase 2, C8)", () => {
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
  });

  async function runCatching(argv: string[]): Promise<RunResult> {
    try {
      return await run(argv);
    } catch (err) {
      if ((err as Error).message !== "__exit__") throw err;
      return {
        stdout: outSpy.mock.calls.map((c) => String(c[0])).join(""),
        stderr: stripAnsi(errSpy.mock.calls.map((c) => String(c[0])).join("")),
        code: process.exitCode as number | undefined,
      };
    }
  }

  const ENTRY = {
    content_id: "c0ffee01",
    namespace: "agent:p2l.own",
    title: "acmedev orders: qualify the schema",
    learning: "Write shop.orders, not orders.",
    context: null,
    tags: [],
    created_at: UPDATED_EPOCH,
  };
  const KMETA = { page: 1, limit: 20, total: 1 };

  describe("knowledge", () => {
    it("lists the base by default with limit and page", async () => {
      requestFn.mockResolvedValueOnce({ data: [], meta: { page: 1, limit: 20, total: 0 } });

      const { code } = await run(["knowledge", "-o", "json"]);

      expect(requestFn).toHaveBeenCalledWith("GET", "/learnings/knowledge?limit=20&page=1");
      expect(code).toBe(0);
    });

    it("sends --agent as agent_id and --namespace as namespace", async () => {
      requestFn.mockResolvedValue({ data: [], meta: KMETA });

      await run(["knowledge", "--agent", "p2l-own", "--limit", "5", "--page", "2", "-o", "json"]);
      await run(["knowledge", "--namespace", "agent:p2l.own", "-o", "json"]);

      expect(requestFn).toHaveBeenNthCalledWith(1, "GET", "/learnings/knowledge?agent_id=p2l-own&limit=5&page=2");
      expect(requestFn).toHaveBeenNthCalledWith(2, "GET", "/learnings/knowledge?namespace=agent%3Ap2l.own&limit=20&page=1");
    });

    it("refuses --agent with --namespace before any request", async () => {
      const { stderr, code } = await run(["knowledge", "--agent", "a", "--namespace", "shared"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr).toContain("Pass --agent or --namespace, not both.");
      expect(code).toBe(1);
    });

    it("renders CONTENT ID/NAMESPACE/TITLE/CREATED in table mode", async () => {
      requestFn.mockResolvedValueOnce({ data: [ENTRY], meta: KMETA });

      const { stdout } = await run(["knowledge", "-o", "table"]);

      const out = stripAnsi(stdout);
      for (const col of ["CONTENT ID", "NAMESPACE", "TITLE", "CREATED"]) expect(out).toContain(col);
      expect(out).toContain("c0ffee01");
      expect(out).toContain("agent:p2l.own");
      expect(out).toContain("acmedev orders: qualify the schema");
      expect(out).toContain("2026-09-17T10:22:05Z");
    });

    it("passes the route's rows and meta through under -o json", async () => {
      requestFn.mockResolvedValueOnce({ data: [ENTRY], meta: KMETA });

      const { stdout } = await run(["knowledge", "-o", "json"]);

      expect(JSON.parse(stdout)).toEqual({ data: [ENTRY], meta: KMETA });
    });

    it("prints a learning_not_found refusal as the server words it", async () => {
      requestFn.mockRejectedValueOnce(
        refusal(404, "learning_not_found", "No learned knowledge for agent 'p2l-iso'."),
      );

      const { stderr, code } = await runCatching(["knowledge", "--agent", "p2l-iso"]);

      expect(stderr).toContain("No learned knowledge for agent 'p2l-iso'.");
      expect(stderr).not.toMatch(/not found\. Run/);
      expect(code).toBe(1);
    });
  });

  describe("promote", () => {
    it("promotes an entity learning with replace false", async () => {
      requestFn.mockResolvedValueOnce({ learning_id: "entity_shared_system_zebra", namespace: "shared", replaced: false });

      const { stdout, code } = await run(["promote", "entity_agent:p2l.own_system_zebra", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      const [method, path, init] = requestFn.mock.calls[0]!;
      expect(method).toBe("POST");
      expect(path).toBe("/learnings/entity_agent%3Ap2l.own_system_zebra:promote");
      expect(init.body).toEqual({ replace: false });
      expect(stripAnsi(stdout + errSpy.mock.calls.map((c) => String(c[0])).join(""))).toContain(
        "Promoted entity_agent:p2l.own_system_zebra to namespace shared as entity_shared_system_zebra.",
      );
      expect(code).toBe(0);
    });

    it("sends replace true with --replace and says it replaced the base's copy", async () => {
      requestFn.mockResolvedValueOnce({ learning_id: "entity_shared_system_zebra", namespace: "shared", replaced: true });

      const { stdout } = await run(["promote", "entity_agent:p2l.own_system_zebra", "--replace", "-o", "table"]);

      expect(requestFn.mock.calls[0]![2].body).toEqual({ replace: true });
      expect(stripAnsi(stdout + errSpy.mock.calls.map((c) => String(c[0])).join(""))).toContain(
        "replacing the base's copy.",
      );
    });

    it("tries the id as learned knowledge when it is not an entity learning", async () => {
      requestFn
        .mockRejectedValueOnce(refusal(404, "learning_not_found", "No learning 'c0ffee01'."))
        .mockResolvedValueOnce({ content_id: "beef0002", namespace: "shared" });

      const { stdout, code } = await run(["promote", "c0ffee01", "-o", "json"]);

      expect(requestFn).toHaveBeenCalledTimes(2);
      expect(requestFn.mock.calls[1]![0]).toBe("POST");
      expect(requestFn.mock.calls[1]![1]).toBe("/learnings/knowledge/c0ffee01:promote");
      expect(requestFn.mock.calls[1]![2].body).toEqual({});
      expect(JSON.parse(stdout)).toEqual({ content_id: "beef0002", namespace: "shared" });
      expect(code).toBe(0);
    });

    it("prints the server's message when neither route knows the id", async () => {
      requestFn
        .mockRejectedValueOnce(refusal(404, "learning_not_found", "No learning 'nope'."))
        .mockRejectedValueOnce(refusal(404, "learning_not_found", "No learning 'nope'."));

      const { stderr, code } = await runCatching(["promote", "nope"]);

      expect(requestFn).toHaveBeenCalledTimes(2);
      expect(stderr).toContain("No learning 'nope'.");
      expect(code).toBe(1);
    });

    it.each([
      [403, "admin_required", "Only an admin promotes a learning to the instance base.", undefined],
      [400, "learning_already_shared", "Learning 'x' is already in the instance base.", undefined],
      [
        409,
        "learning_exists",
        "The instance base already holds 'entity_shared_system_zebra'; promote with replace to overwrite it.",
        "Pass --replace to overwrite the instance base's copy",
      ],
    ])("stops on %i %s without trying the knowledge route", async (status, errorId, message, hint) => {
      requestFn.mockRejectedValueOnce(refusal(status, errorId, message));

      const { stderr, code } = await runCatching(["promote", "x"]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(stderr).toContain(message);
      expect(stderr).not.toContain("Invalid request:");
      if (hint) expect(stderr).toContain(hint);
      expect(code).toBe(1);
    });
  });
});

describe("ixora learnings --namespace help", () => {
  it("names the instance base and an agent's own namespace, not 'ibmi'", () => {
    const learnings = createProgram().commands.find((c) => c.name() === "learnings")!;
    for (const name of ["create", "knowledge"]) {
      const help = learnings.commands.find((c) => c.name() === name)!.helpInformation().replace(/\s+/g, " ");
      expect(help).toContain("'shared'");
      expect(help).toContain("'agent:<id>'");
      expect(help).not.toContain("'ibmi'");
      expect(help).not.toMatch(/scope key|per-system/);
    }
  });

  it("create marks 'shared' and 'agent:<id>' as an admin's to write", () => {
    const learnings = createProgram().commands.find((c) => c.name() === "learnings")!;
    const help = learnings.commands.find((c) => c.name() === "create")!.helpInformation().replace(/\s+/g, " ");
    expect(help).toContain("only an admin writes into 'shared' or 'agent:<id>'");
  });
});
