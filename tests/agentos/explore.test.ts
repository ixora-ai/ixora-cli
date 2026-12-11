import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// `ixora explore` posts one operation to POST /connections/{ref}/explore.
// Asserts:
//   * -c on the group, before or after the leaf; without it nothing is sent
//   * each leaf's body; describe/related names folded like the host `ibmi`
//   * `--` before a statement that starts with `-`
//   * tool: one tool from the manifest or its tool_files, sent as definition
//     (without source) + source_type; an ibmi-sql tool's --param values typed
//     from it, a Toolbox tool's typed as JSON except a declared string;
//     --params under -p
//   * tables without a schema (SQLite has none)
//   * table output + footer, raw DDL, the parse-only note; -o json envelope;
//     --json projection; ok:false exits 1
//   * refusals: no -c, a tool on the wrong kind of source, not owned, manifest_invalid, 404

const requestFn = vi.fn();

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
  class NotFoundError extends APIError {
    constructor(message = "", options?: { errorId?: string }) {
      super(404, message, undefined, undefined, options);
    }
  }
  class StubError extends Error {}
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
/** A server refusal: `{"detail": message, "error_id": errorId}`. */
const refusal = (status: number, message: string, errorId: string) =>
  new APIError(status, message, undefined, undefined, { errorId });
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");

const BASE = ["--url", "http://test:28000"];
const META = { ran_as: "ADAM@ACMEDEV", connection: "adam@acmedev", via: "explore" };

const tablesEnvelope = (patch: Record<string, unknown> = {}) => ({
  ok: true,
  command: "list_tables",
  data: [
    { TABLE_SCHEMA: "ORDLIB", TABLE_NAME: "ORDDTL", TABLE_TYPE: "T" },
    { TABLE_SCHEMA: "ORDLIB", TABLE_NAME: "ORDHDR", TABLE_TYPE: "T" },
  ],
  meta: { rows: 2, ...META, ...patch },
  ixora: { tool: "list_tables", elapsed_ms: 84.2, source: "mapepire" },
});

const refused = {
  ok: false,
  command: "run_sql",
  error: {
    code: "PREFLIGHT_READ_ONLY_VIOLATION",
    message: "Exploration is read-only: QCMDEXC acts outside the query.",
    details: { routine: "QCMDEXC" },
  },
  meta: META,
  ixora: { tool: "run_sql", elapsed_ms: 0, source: "preflight" },
};

const MANIFEST = `apiVersion: ixora/v3
kind: Agent
id: order-holds
name: Order Holds
instructions: { file: instructions.md }
sources:
  system: { type: ibmi, connection: acmedev }
  shop: { type: postgres, connection: shop_ro }
tools:
  holds_by_customer:
    type: ibmi-sql
    source: system
    description: Holds for a customer
    statement: SELECT ORDNO FROM ORDLIB.ORDHDR WHERE CUSTOMER = :customer
    parameters:
      - { name: customer, type: string }
      - { name: ids, type: array, itemType: string }
  top_customers:
    type: postgres-sql
    source: shop
    description: Top customers
    statement: SELECT name FROM customers WHERE city = $2 LIMIT $1
    parameters:
      - { name: limit, type: integer, description: How many }
      - { name: city, type: string, description: A city }
  stray:
    type: postgres-sql
    source: nowhere
    description: A tool on an undeclared source
    statement: SELECT 1
  misplaced:
    type: ibmi-sql
    source: shop
    description: An IBM i tool on a Postgres source
    statement: SELECT 1 FROM SYSIBM.SYSDUMMY1
tool_files: [tools/codes.yaml]
`;

const CODES = `tools:
  holds_by_code:
    type: ibmi-sql
    source: system
    description: Holds by code
    statement: SELECT ORDNO FROM ORDLIB.ORDHDR WHERE HOLDCODE IN (SELECT * FROM UNNEST(:codes))
    parameters:
      - { name: codes, type: array, itemType: string }
`;

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

async function run(args: string[]): Promise<void> {
  const program = createProgram();
  program.exitOverride();
  try {
    // BASE goes first: anything after a `--` is the statement.
    await program.parseAsync(["node", "ixora", ...BASE, ...args]);
  } catch (err) {
    // handleError() and Commander's parse errors end in process.exit(),
    // which the spy turns into a throw; exitOverride() throws a CommanderError.
    const code = (err as { code?: string }).code;
    if (!(err instanceof Error && (err.message === "__exit__" || code?.startsWith("commander.")))) {
      throw err;
    }
  }
}

describe("explore commands", () => {
  let dir: string;
  let outSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;

  const stdout = () => strip(outSpy.mock.calls.map((c) => String(c[0])).join(""));
  const stderr = () => strip(errSpy.mock.calls.map((c) => String(c[0])).join(""));
  const call = (n: number) => requestFn.mock.calls[n] as [string, string, { body: unknown }?];
  const bodyOf = (n: number) => call(n)[2]?.body as Record<string, unknown>;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "ixora-explore-"));
    mkdirSync(join(dir, "order-holds", "tools"), { recursive: true });
    writeFileSync(join(dir, "order-holds", "agent.yaml"), MANIFEST);
    writeFileSync(join(dir, "order-holds", "instructions.md"), "Report order holds.");
    writeFileSync(join(dir, "order-holds", "tools", "codes.yaml"), CODES);
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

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

  it("mounts explore in the Development help group, and connections --help points to it", () => {
    const program = createProgram();
    const explore = program.commands.find((c) => c.name() === "explore");
    expect(explore?.helpGroup()).toBe("Development:");
    program.commands.find((c) => c.name() === "connections")?.outputHelp();
    expect(stdout()).toContain("Read a database as one of these connections: ixora explore -c <name> --help");
  });

  it.each([
    ["validate", "validate"],
    ["sql", "sql --limit 5"],
  ])("%s --help says to single-quote a statement, or pass one with literals from a file", async (leaf, example) => {
    await run(["explore", leaf, "--help"]);
    expect(stdout()).toContain(
      [
        "A statement goes after --, with every option before it. Inside single quotes the",
        "shell changes nothing, so a statement with no apostrophe (') can be single-quoted:",
        `  ixora explore -c <connection> ${example} -- 'SELECT * FROM QSYS2.SYSTEM_STATUS_INFO'`,
        "A statement with string literals ('...') goes in a file:",
        `  ixora explore -c <connection> ${example} -- "$(cat stmt.sql)"`,
      ].join("\n"),
    );
  });

  describe("connection", () => {
    it.each([
      [["explore", "-c", "adam@acmedev", "tables", "ORDLIB"]],
      [["explore", "tables", "ORDLIB", "-c", "adam@acmedev"]],
      [["-i", "local", "explore", "--connection", "adam@acmedev", "tables", "ORDLIB", "-o", "json"]],
    ])("takes -c before or after the leaf: %j", async (args) => {
      requestFn.mockResolvedValueOnce(tablesEnvelope());
      await run(args);
      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(call(0).slice(0, 2)).toEqual(["POST", "/connections/adam%40acmedev/explore"]);
      expect(bodyOf(0)).toEqual({ op: "tables", schema_name: "ORDLIB" });
    });

    it("without -c, names the flag, sends nothing and exits 1", async () => {
      await run(["explore", "tables", "ORDLIB"]);
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Error: Name a connection: ixora explore -c <connection> …");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("request bodies", () => {
    it.each<[string[], Record<string, unknown>]>([
      [["schemas"], { op: "schemas", filter: "" }],
      [["schemas", "--filter", "ORD%"], { op: "schemas", filter: "ORD%" }],
      [["tables", "ordlib"], { op: "tables", schema_name: "ordlib" }],
      [["tables"], { op: "tables" }],
      [["columns", "ordlib", "ordhdr"], { op: "columns", schema_name: "ordlib", table_name: "ordhdr" }],
      [
        ["related", "qiws", "qcustcdt"],
        { op: "related", schema_name: "QIWS", table_name: "QCUSTCDT", object_type: "" },
      ],
      [
        ["related", "QIWS", "QCUSTCDT", "--type", "index"],
        { op: "related", schema_name: "QIWS", table_name: "QCUSTCDT", object_type: "index" },
      ],
      [["describe", "ordlib.ordhdr"], { op: "describe", object_name: "ORDLIB.ORDHDR" }],
      [["describe", 'ORDLIB."MixedCase"'], { op: "describe", object_name: "ORDLIB.MixedCase" }],
      [
        ["describe", "qsys2.systables", "--type", "VIEW"],
        { op: "describe", object_name: "QSYS2.SYSTABLES", object_type: "VIEW" },
      ],
      [["validate", "SELECT 1 FROM X"], { op: "validate", statement: "SELECT 1 FROM X" }],
      [["sql", "SELECT 1 FROM X"], { op: "sql", statement: "SELECT 1 FROM X" }],
      [["sql", "--limit", "3", "SELECT 1 FROM X"], { op: "sql", statement: "SELECT 1 FROM X", limit: 3 }],
      [["services"], { op: "services", filter: "" }],
      [["services", "--filter", "ACTIVE_JOB%"], { op: "services", filter: "ACTIVE_JOB%" }],
    ])("%j", async (leaf, body) => {
      requestFn.mockResolvedValueOnce({ ok: true, command: "x", data: [], meta: META });
      await run(["explore", "-c", "adam@acmedev", ...leaf, "-o", "json"]);
      expect(bodyOf(0)).toEqual(body);
    });

    it("sends a statement after -- unchanged", async () => {
      const statement = "-- note\nSELECT 1 FROM SYSIBM.SYSDUMMY1";
      requestFn.mockResolvedValue({ ok: true, command: "x", data: [], meta: META });
      await run(["explore", "-c", "adam@acmedev", "sql", "--limit", "3", "--", statement]);
      await run(["explore", "-c", "adam@acmedev", "validate", "--", statement]);
      expect(bodyOf(0)).toEqual({ op: "sql", statement, limit: 3 });
      expect(bodyOf(1)).toEqual({ op: "validate", statement });
    });

    it("without --, a statement that starts with - is Commander's unknown option; nothing is sent", async () => {
      await run(["explore", "-c", "adam@acmedev", "sql", "-- note\nSELECT 1 FROM SYSIBM.SYSDUMMY1"]);
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Error: unknown option '-- note");
    });

    it("refuses a bad --limit before any request", async () => {
      await run(["explore", "-c", "adam@acmedev", "sql", "--limit", "0", "SELECT 1 FROM X"]);
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Must be a positive integer.");
    });
  });

  describe("tool", () => {
    const tool = async (args: string[]) => {
      requestFn.mockResolvedValueOnce({ ok: true, command: "run_tool", data: [], meta: META });
      await run(["explore", "-c", "adam@acmedev", "tool", ...args, "-o", "json"]);
    };

    it("sends an IBM i tool as definition (its ixora/v3 document without source) and source_type ibmi", async () => {
      await tool(["holds_by_customer", join(dir, "order-holds"), "--limit", "5"]);
      expect(bodyOf(0)).toEqual({
        op: "tool",
        tool: "holds_by_customer",
        parameters: {},
        definition: {
          type: "ibmi-sql",
          description: "Holds for a customer",
          statement: "SELECT ORDNO FROM ORDLIB.ORDHDR WHERE CUSTOMER = :customer",
          parameters: [
            { name: "customer", type: "string" },
            { name: "ids", type: "array", itemType: "string" },
          ],
        },
        source_type: "ibmi",
        limit: 5,
      });
    });

    it("finds a tool in the manifest's tool_files", async () => {
      await tool(["holds_by_code", join(dir, "order-holds")]);
      expect(bodyOf(0).tools).toBeUndefined();
      expect(bodyOf(0).definition).toEqual({
        type: "ibmi-sql",
        description: "Holds by code",
        statement: "SELECT ORDNO FROM ORDLIB.ORDHDR WHERE HOLDCODE IN (SELECT * FROM UNNEST(:codes))",
        parameters: [{ name: "codes", type: "array", itemType: "string" }],
      });
      expect(bodyOf(0).source_type).toBe("ibmi");
    });

    it("refuses an IBM i tool whose source is not an ibmi source, before any request", async () => {
      await run(["explore", "-c", "adam@acmedev", "tool", "misplaced", join(dir, "order-holds")]);
      expect(stderr()).toContain(
        "Error: Tool 'misplaced': its source \"shop\" is not a declared ibmi source of this manifest (system, shop).",
      );
      expect(requestFn).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("sends a Toolbox tool as definition and source_type, typing values as JSON except a declared string", async () => {
      requestFn.mockResolvedValueOnce({ ok: true, command: "top_customers", data: [], meta: META });
      await run([
        "explore",
        "-c",
        "shop_ro",
        "tool",
        "top_customers",
        join(dir, "order-holds"),
        "-p",
        "limit=3",
        "-p",
        "city=1999",
        "--limit",
        "2",
        "-o",
        "json",
      ]);
      expect(call(0).slice(0, 2)).toEqual(["POST", "/connections/shop_ro/explore"]);
      expect(bodyOf(0)).toEqual({
        op: "tool",
        tool: "top_customers",
        parameters: { limit: 3, city: "1999" },
        definition: {
          type: "postgres-sql",
          description: "Top customers",
          statement: "SELECT name FROM customers WHERE city = $2 LIMIT $1",
          parameters: [
            { name: "limit", type: "integer", description: "How many" },
            { name: "city", type: "string", description: "A city" },
          ],
        },
        source_type: "postgres",
        limit: 2,
      });
    });

    it("takes --params as the base and each -p over it", async () => {
      await tool(["top_customers", join(dir, "order-holds"), "--params", '{"limit": 5, "city": "Oslo"}', "-p", "limit=7"]);
      await tool(["holds_by_customer", join(dir, "order-holds"), "--params", '{"customer": "A"}', "-p", "customer=B"]);
      expect(bodyOf(0).parameters).toEqual({ limit: 7, city: "Oslo" });
      expect(bodyOf(1).parameters).toEqual({ customer: "B" });
    });

    it("refuses a Toolbox tool on an undeclared source, or a tool not in the manifest, before any request", async () => {
      await run(["explore", "-c", "shop_ro", "tool", "stray", join(dir, "order-holds")]);
      expect(stderr()).toContain(
        "Error: Tool 'stray': its source \"nowhere\" is not a declared source of this manifest (system, shop).",
      );
      await run(["explore", "-c", "adam@acmedev", "tool", "nope", join(dir, "order-holds")]);
      expect(stderr()).toContain(
        "Error: Tool 'nope' is not in this manifest; it defines holds_by_customer, top_customers, stray, misplaced (and its tool_files).",
      );
      expect(requestFn).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("prints the server's source_type_mismatch with its hint", async () => {
      requestFn.mockRejectedValueOnce(
        refusal(400, "Tool 'top_customers' runs on a postgres source; connection my_support is mysql", "source_type_mismatch"),
      );
      await run(["explore", "-c", "my_support", "tool", "top_customers", join(dir, "order-holds")]);
      expect(stderr()).toContain(
        "Error: Tool 'top_customers' runs on a postgres source; connection my_support is mysql\n  The source's type must be the connection's type: ixora connections get <name>",
      );
      expect(process.exitCode).toBe(1);
    });

    it("types --param values from the tool's declaration", async () => {
      await tool([
        "holds_by_customer",
        join(dir, "order-holds"),
        "--param",
        "customer=ACME",
        "--param",
        'ids=["A","B"]',
      ]);
      await tool(["holds_by_customer", join(dir, "order-holds"), "--param", "customer=[x]"]);
      await tool(["holds_by_code", join(dir, "order-holds", "agent.yaml"), "--param", 'codes=["X"]']);
      await tool(["holds_by_customer", join(dir, "order-holds"), "--param", "limit=5"]);
      expect(bodyOf(0).parameters).toEqual({ customer: "ACME", ids: ["A", "B"] });
      expect(bodyOf(1).parameters).toEqual({ customer: "[x]" });
      expect(bodyOf(2).parameters).toEqual({ codes: ["X"] });
      expect(bodyOf(3).parameters).toEqual({ limit: "5" });
    });

    it("keeps the last value of a repeated --param", async () => {
      await tool([
        "holds_by_customer",
        join(dir, "order-holds"),
        "--param",
        "customer=A",
        "--param",
        "customer=B=C",
      ]);
      expect(bodyOf(0).parameters).toEqual({ customer: "B=C" });
    });

    it("sends an array value that is not a JSON list as the raw string and prints the server's refusal", async () => {
      requestFn.mockResolvedValueOnce({
        ok: false,
        command: "run_tool",
        error: { code: "PREFLIGHT_INVALID_INPUT", message: "parameter 'ids' must be a JSON array" },
        meta: META,
        ixora: { tool: "run_tool", elapsed_ms: 0, source: "preflight" },
      });
      await run([
        "explore",
        "-c",
        "adam@acmedev",
        "tool",
        "holds_by_customer",
        join(dir, "order-holds"),
        "--param",
        "ids=[bad",
        "-o",
        "table",
      ]);
      expect(bodyOf(0).parameters).toEqual({ ids: "[bad" });
      expect(stderr()).toContain(
        "Error: PREFLIGHT_INVALID_INPUT: parameter 'ids' must be a JSON array",
      );
      expect(process.exitCode).toBe(1);
    });

    it("refuses a --param without = before any request", async () => {
      await run([
        "explore",
        "-c",
        "adam@acmedev",
        "tool",
        "holds_by_customer",
        join(dir, "order-holds"),
        "--param",
        "customer",
      ]);
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Expected name=value, e.g. --param customer=ACME.");
    });

    it("reports a manifest that does not load and sends nothing", async () => {
      await run(["explore", "-c", "adam@acmedev", "tool", "x", join(dir, "missing")]);
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Error: Manifest not found:");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("output", () => {
    it("prints the rows and a footer naming who ran them", async () => {
      requestFn.mockResolvedValueOnce(tablesEnvelope());
      await run(["explore", "-c", "adam@acmedev", "tables", "ORDLIB", "-o", "table"]);
      expect(stdout()).toContain("TABLE_NAME");
      expect(stdout()).toContain("ORDHDR");
      expect(stderr()).toContain("ADAM@ACMEDEV via adam@acmedev · 2 rows · 84 ms\n");
      expect(process.exitCode).toBe(0);
    });

    it("prints a Toolbox connection's envelope the same way", async () => {
      requestFn.mockResolvedValueOnce({
        ok: true,
        command: "list_tables",
        data: [
          { schema_name: "public", object_name: "customers" },
          { schema_name: "public", object_name: "orders" },
        ],
        meta: { rows: 2, ran_as: "shop_ro@db.example.com/shop", connection: "shop_ro", via: "explore" },
        ixora: { tool: "list_tables", elapsed_ms: 12.4, source: "runtime" },
      });
      await run(["explore", "-c", "shop_ro", "tables", "public", "-o", "table"]);
      expect(stdout()).toContain("object_name");
      expect(stdout()).toContain("customers");
      expect(stderr()).toContain("shop_ro@db.example.com/shop via shop_ro · 2 rows · 12 ms\n");
      expect(process.exitCode).toBe(0);
    });

    it("prints the server's meta.note after the footer", async () => {
      const note =
        "The schema filter 'main' was not applied to 2 of 2 rows, because list_tables on clickhouse gave them no schema_name.";
      requestFn.mockResolvedValueOnce({
        ok: true,
        command: "list_tables",
        data: [{ object_name: "customers" }, { object_name: "orders" }],
        meta: { rows: 2, ran_as: "shop_ro@ch.example.com/shop", connection: "shop_ch", via: "explore", note },
        ixora: { tool: "list_tables", elapsed_ms: 3, source: "runtime" },
      });
      await run(["explore", "-c", "shop_ch", "tables", "main", "-o", "table"]);
      expect(stdout()).toContain("customers");
      expect(stdout()).not.toContain(note);
      expect(stderr()).toContain(`shop_ro@ch.example.com/shop via shop_ch · 2 rows · 3 ms\nNote: ${note}\n`);
    });

    it("prints a nested value as JSON in its table cell", async () => {
      requestFn.mockResolvedValueOnce({
        ok: true,
        command: "list_schemas",
        data: [{ schema_name: "public", grants: { shop_ro: ["USAGE"] }, tables: 4 }],
        meta: { rows: 1, ran_as: "shop_ro@db.example.com/shop", connection: "shop_ro", via: "explore" },
      });
      await run(["explore", "-c", "shop_ro", "schemas", "-o", "table"]);
      expect(stdout()).toContain('{"shop_ro":["USAGE"]}');
      expect(stdout()).not.toContain("[object Object]");
    });

    it("says when a listing stopped at 100 rows", async () => {
      const data = Array.from({ length: 100 }, (_, i) => ({ TABLE_NAME: `T${i}` }));
      requestFn.mockResolvedValueOnce({ ...tablesEnvelope({ rows: 100, truncated: true }), data });
      await run(["explore", "-c", "adam@acmedev", "tables", "QSYS2", "-o", "table"]);
      expect(stdout()).toContain("T99");
      expect(stderr()).toContain(
        "ADAM@ACMEDEV via adam@acmedev · 100 rows · 84 ms · truncated at 100 rows",
      );
    });

    it("prints the union of row keys (null fields are dropped per row)", async () => {
      requestFn.mockResolvedValueOnce({
        ok: true,
        command: "list_columns",
        data: [{ COLUMN_NAME: "ORDNO" }, { COLUMN_NAME: "STATUS", COLUMN_TEXT: "Status" }],
        meta: { rows: 2, ...META },
        ixora: { tool: "list_columns", elapsed_ms: 12, source: "mapepire" },
      });
      await run(["explore", "-c", "adam@acmedev", "columns", "ORDLIB", "ORDHDR", "-o", "table"]);
      expect(stdout()).toContain("COLUMN_NAME");
      expect(stdout()).toContain("COLUMN_TEXT");
    });

    it("prints describe's DDL raw, with no row count", async () => {
      requestFn.mockResolvedValueOnce({
        ok: true,
        command: "describe",
        data: { sql: "CREATE TABLE ORDLIB.ORDHDR (ORDNO INT)", object_name: "ORDHDR" },
        meta: META,
        ixora: { tool: "describe", elapsed_ms: 61, source: "mapepire" },
      });
      await run(["explore", "-c", "adam@acmedev", "describe", "ORDLIB.ORDHDR", "-o", "table"]);
      expect(stdout()).toBe("CREATE TABLE ORDLIB.ORDHDR (ORDNO INT)\n");
      expect(stderr()).toContain("ADAM@ACMEDEV via adam@acmedev · 61 ms\n");
    });

    it("prints validate's referenced objects and the parse-only note", async () => {
      requestFn.mockResolvedValueOnce({
        ok: true,
        command: "validate_sql",
        data: {
          referenced_objects: [{ NAME_TYPE: "TABLE", NAME: "ORDHDR", SCHEMA: "ORDLIB" }],
          note: "Syntactic parse only.",
        },
        meta: { rows: 1, ...META },
        ixora: { tool: "validate_sql", elapsed_ms: 40, source: "mapepire" },
      });
      await run(["explore", "-c", "adam@acmedev", "validate", "SELECT * FROM ORDLIB.ORDHDR", "-o", "table"]);
      expect(stdout()).toContain("ORDHDR");
      expect(stderr()).toContain(
        "Parse only: lists referenced objects; it does not check that they exist or that ADAM@ACMEDEV may read them.",
      );
    });

    it("-o json prints the envelope unchanged", async () => {
      const env = tablesEnvelope();
      requestFn.mockResolvedValueOnce(env);
      await run(["explore", "-c", "adam@acmedev", "tables", "ORDLIB", "-o", "json"]);
      expect(JSON.parse(stdout())).toEqual(env);
    });

    it("--json <fields> projects the rows", async () => {
      requestFn.mockResolvedValueOnce(tablesEnvelope());
      await run(["explore", "-c", "adam@acmedev", "tables", "ORDLIB", "--json", "TABLE_NAME"]);
      expect(JSON.parse(stdout())).toEqual([{ TABLE_NAME: "ORDDTL" }, { TABLE_NAME: "ORDHDR" }]);
    });

    it("an ok:false envelope prints CODE: message and exits 1", async () => {
      requestFn.mockResolvedValueOnce(refused);
      await run(["explore", "-c", "adam@acmedev", "sql", "VALUES QSYS2.QCMDEXC('X')", "-o", "table"]);
      expect(stderr()).toContain(
        "Error: PREFLIGHT_READ_ONLY_VIOLATION: Exploration is read-only: QCMDEXC acts outside the query.",
      );
      expect(stderr()).toContain("ADAM@ACMEDEV via adam@acmedev\n");
      expect(process.exitCode).toBe(1);
    });

    it.each([
      ["RUNTIME_TOOLBOX_AT_CAPACITY", "Every one of the 24 Toolbox processes is busy. Try again in a few seconds."],
      ["RUNTIME_TOOLBOX_UNAVAILABLE", "The Toolbox process for connection shop_ro did not start."],
    ])("an ok:false envelope %s exits 2, as run and call do", async (code, message) => {
      requestFn.mockResolvedValueOnce({ ok: false, command: "tables", error: { code, message } });
      await run(["explore", "-c", "shop_ro", "tables", "public", "-o", "table"]);
      expect(stderr()).toContain(`Error: ${code}: ${message}`);
      expect(process.exitCode).toBe(2);
    });

    it("an ok:false envelope prints as JSON with exit 1, even with --json <fields>", async () => {
      requestFn.mockResolvedValueOnce(refused);
      await run(["explore", "-c", "adam@acmedev", "sql", "VALUES 1", "--json", "A"]);
      expect(JSON.parse(stdout())).toEqual(refused);
      expect(process.exitCode).toBe(1);
    });
  });

  describe("refusals", () => {
    it.each([
      [403, "Connection 'bob/b@x' belongs to bob; you explore only as your own connections", "connection_not_owned"],
      [400, "tools: 'x' has no statement.", "manifest_invalid"],
    ])("%i %s prints the server's detail bare and exits 1", async (status, detail, errorId) => {
      requestFn.mockRejectedValueOnce(refusal(status, detail, errorId));
      await run(["explore", "-c", "bob/b@x", "tables", "QSYS2"]);
      expect(stderr()).toContain(`Error: ${detail}\n`);
      expect(process.exitCode).toBe(1);
    });

    it.each([
      [400, "explore describe has no tool on a sqlite connection", "explore_op_unsupported"],
      [422, "Table 'a;b' is not a plain identifier (letters, digits, _ and $, at most 63, not starting with a digit)", "invalid_identifier"],
    ])("%i %s prints the server's detail bare and exits 1", async (status, detail, errorId) => {
      requestFn.mockRejectedValueOnce(refusal(status, detail, errorId));
      await run(["explore", "-c", "inventory", "schemas"]);
      expect(stderr()).toContain(`Error: ${detail}\n`);
      expect(stderr()).not.toContain("Invalid request");
      expect(process.exitCode).toBe(1);
    });

    it("400 explore_ibmi_only prints the server's detail and a hint naming the -c connection", async () => {
      requestFn.mockRejectedValueOnce(
        refusal(400, "explore describe runs on an ibmi connection only", "explore_ibmi_only"),
      );
      await run(["explore", "-c", "shop_ro", "describe", "public.orders"]);
      expect(stderr()).toContain(
        "Error: explore describe runs on an ibmi connection only\n  Where this connection's type has execute_sql, use: ixora explore -c shop_ro sql '<statement>'",
      );
      expect(process.exitCode).toBe(1);
    });

    it("403 sqlite_admin_only prints the server's detail alone", async () => {
      requestFn.mockRejectedValueOnce(
        refusal(403, "Connection 'inventory' is a SQLite file: only an admin explores it", "sqlite_admin_only"),
      );
      await run(["explore", "-c", "inventory", "tables"]);
      expect(stderr()).toBe("Error: Connection 'inventory' is a SQLite file: only an admin explores it\n");
      expect(process.exitCode).toBe(1);
    });

    it("404 connection_not_found names the connection and the list command", async () => {
      requestFn.mockRejectedValueOnce(
        new NotFoundError("Connection not found", { errorId: "connection_not_found" }),
      );
      await run(["explore", "-c", "nope", "tables", "QSYS2"]);
      expect(stderr()).toContain(
        "Error: Connection 'nope' not found. Run `ixora connections list` to see available IDs.",
      );
      expect(process.exitCode).toBe(1);
    });
  });
});
