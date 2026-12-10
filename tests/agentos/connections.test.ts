import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `ixora connections` drives the instance's /connections routes through
// client.request. Asserts:
//   * add: a document built from --type and the flags (--database-url split, --set,
//     --access, --option for ibmi) or read from -f; `password: ${PASSWORD}`
//     only for a login (--user, or --password-stdin), its value from
//     --password-stdin or a masked prompt, every other `${NAME}` from the
//     environment or a prompt; an IBM i certificate probed and trusted; the
//     body {name, scope, document, secrets}; refusals printed bare
//   * list/get/check: query parameters, the view's columns and fields
//   * update: the current document with the flags applied (or -f) sent whole
//     with every secret it references; a rotation sends only secrets; the
//     replaced agents and processes reported
//   * remove: per-name results, connection_in_use naming the agents
//   * interactive fallbacks: in a terminal a missing name is picked; without
//     one it stays required and nothing is requested
//   * the document helpers of src/lib/connection-document.ts

const requestFn = vi.fn();
const passwordFn = vi.fn();
const confirmFn = vi.fn();
const selectFn = vi.fn();
const inputFn = vi.fn();

vi.mock("@inquirer/prompts", async () => {
  const actual =
    await vi.importActual<typeof import("@inquirer/prompts")>(
      "@inquirer/prompts",
    );
  return {
    ...actual,
    password: passwordFn,
    confirm: confirmFn,
    select: selectFn,
    input: inputFn,
  };
});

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
    constructor(message = "") {
      super(404, message);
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
const { clearAgentOSContext } = await import(
  "../../src/lib/agentos-context.js"
);
const { connectionTarget, documentFromFlags, documentReferences, DocumentError, splitUrl, withSet } = await import(
  "../../src/lib/connection-document.js"
);

const BASE = ["--url", "http://test"];
const HEX = "ab".repeat(32);
const CERT = {
  fingerprint: `sha256:${HEX}`,
  subject: "CN=acmedev.example.com",
  issuer: "CN=acmedev.example.com",
  not_after: "2030-01-01T00:00:00Z",
  self_signed: true,
};
const TIMES = {
  credential_version: 1,
  created_at: "2026-12-09T10:00:00Z",
  updated_at: "2026-12-09T10:00:00Z",
  last_checked_at: null,
  last_used_at: null,
};
/** The view of 4.1: an instance Postgres connection. */
const PG = {
  id: "6f0c2b1e-1111-4a0c-9d5e-2f1c0d9e8a71",
  name: "crm_ro",
  type: "postgres",
  scope: "instance",
  owner: "admin",
  agent: null,
  access: "read_only",
  document: {
    type: "postgres",
    host: "db.example.com",
    port: 5432,
    database: "crm",
    user: "crm_ro",
    password: "${PASSWORD}",
    access: "read_only",
  },
  secrets: ["PASSWORD"],
  ibmi: null,
  used_by: ["revenue-analyst"],
  ...TIMES,
};
const IBMI_CONN = {
  id: "5f0b8a52-6a3e-4a0c-9d5e-2f1c0d9e8a71",
  name: "devuser@acmedev",
  type: "ibmi",
  scope: "personal",
  owner: "devuser",
  agent: null,
  access: "read_only",
  document: {
    type: "ibmi",
    host: "acmedev.example.com",
    port: 8076,
    user: "DEVUSER",
    password: "${PASSWORD}",
    fingerprint: CERT.fingerprint,
    options: { access: "read call" },
  },
  secrets: ["PASSWORD"],
  ibmi: { system_name: "ACMEDEV", release: "7.5", special_authorities: ["*JOBCTL"], group_profile: null },
  used_by: [],
  ...TIMES,
};
const SQLITE_CONN = {
  ...PG,
  id: "0c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f",
  name: "inventory",
  type: "sqlite",
  document: { type: "sqlite", database: "/data/inventory.db", access: "read_only" },
  secrets: [],
  used_by: [],
};
const AGENT_OWNED = {
  ...PG,
  id: "9a9a9a9a-1111-4a0c-9d5e-2f1c0d9e8a71",
  name: "sales.shop",
  scope: "personal",
  owner: "devuser",
  agent: { id: "postgres-sales", source: "shop" },
  document: { ...PG.document, password: "${SHOP_PASSWORD}" },
  secrets: ["SHOP_PASSWORD"],
};
const REPLACED = { agents: [], processes: 0, agents_kept_narrow: [] };

/** A Ctrl-C at an @inquirer prompt. */
const cancelled = () => Object.assign(new Error("User force closed the prompt"), { name: "ExitPromptError" });
const NEED_NAME = "Error: Give a connection name, or run in a terminal to be asked (ixora connections list)";

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const realStdin = process.stdin;
let scratch: string;

/** Replace stdin with a pipe carrying `text` (not a TTY). */
function pipeStdin(text: string): void {
  Object.defineProperty(process, "stdin", {
    value: Readable.from([text]),
    configurable: true,
  });
}

/** A terminal on stdin and on stderr, where prompts draw; no identity line on exit. */
function setStdinTTY(isTTY: boolean): void {
  for (const stream of [process.stdin, process.stderr]) {
    Object.defineProperty(stream, "isTTY", { value: isTTY ? true : undefined, configurable: true });
  }
  if (isTTY) process.env.IXORA_NO_IDENTITY = "1";
  else delete process.env.IXORA_NO_IDENTITY;
}

async function run(args: string[]): Promise<void> {
  const program = createProgram();
  program.exitOverride();
  try {
    await program.parseAsync(["node", "ixora", ...args, ...BASE]);
  } catch (err) {
    // handleError() and Commander's parse errors end in process.exit(),
    // which the spy turns into a throw.
    if (!(err instanceof Error && err.message === "__exit__")) throw err;
  }
}

describe("connections commands", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;

  const stdout = () => strip(outSpy.mock.calls.map((c) => String(c[0])).join(""));
  const stderr = () => strip(errSpy.mock.calls.map((c) => String(c[0])).join(""));
  const bodyOf = (call: number) => (requestFn.mock.calls[call]?.[2] as { body: unknown }).body;
  const routeOf = (call: number) => requestFn.mock.calls[call]?.slice(0, 2);

  beforeEach(() => {
    vi.clearAllMocks();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    scratch = mkdtempSync(join(tmpdir(), "ixora-conn-"));
    outSpy = vi.spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    errSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    Object.defineProperty(process, "stdin", { value: realStdin, configurable: true });
    setStdinTTY(false);
    rmSync(scratch, { recursive: true, force: true });
    process.exitCode = 0;
  });

  it("mounts connections, secrets, whoami and the access commands in the Management help group", () => {
    const program = createProgram();
    for (const name of ["connections", "secrets", "whoami", "login", "logout", "ui", "users", "roles", "service-accounts", "mcp", "audit"]) {
      const cmd = program.commands.find((c) => c.name() === name);
      expect(cmd?.helpGroup(), name).toBe("Management:");
    }
  });

  describe("add", () => {
    it("builds a Postgres document from flags, reads ${PASSWORD} from stdin, and adds it to the instance", async () => {
      pipeStdin("s3cret\n");
      requestFn.mockResolvedValueOnce(PG);

      await run([
        "connections", "add", "crm_ro", "--type", "postgres", "--host", "db.example.com", "--port", "5432",
        "--database", "crm", "--user", "crm_ro", "--scope", "instance", "--password-stdin", "-o", "table",
      ]);

      expect(routeOf(0)).toEqual(["POST", "/connections"]);
      expect(bodyOf(0)).toEqual({
        name: "crm_ro",
        scope: "instance",
        document: {
          type: "postgres",
          host: "db.example.com",
          port: 5432,
          database: "crm",
          user: "crm_ro",
          password: "${PASSWORD}",
        },
        secrets: { PASSWORD: "s3cret" },
      });
      expect(stdout()).toBe(
        "Added connection crm_ro (postgres, instance).\nGive this login only the grants your agents need.\n",
      );
      expect(stdout() + stderr()).not.toContain("s3cret");
    });

    it("prints the warnings the server's document check reported, after the Added line", async () => {
      pipeStdin("s3cret\n");
      const warning = "document: access: read_only is not enforced for type mssql; use a login or identity whose grants are read-only, or the type's own read-only field.";
      requestFn.mockResolvedValueOnce({ ...PG, name: "sales", type: "mssql", warnings: [warning] });

      await run([
        "connections", "add", "sales", "--type", "mssql", "--host", "db.example.com", "--database", "sales",
        "--user", "app", "--password-stdin", "-o", "table",
      ]);

      expect(stdout()).toContain("Added connection sales (mssql, instance).");
      expect(stderr()).toContain(`Warning: ${warning}`);
    });

    it("splits --database-url into host, port, user and database, and --set and --access into the document", async () => {
      pipeStdin("pw");
      requestFn.mockResolvedValueOnce(PG);

      await run([
        "connections", "add", "crm", "--type", "mysql", "--database-url", "mysql://crm_ro@db.example.com:3306/crm",
        "--set", "queryTimeout=30s", "--set", "maxOpenConns=4", "--access", "read_write", "--password-stdin",
      ]);

      expect(bodyOf(0)).toMatchObject({
        scope: "personal",
        document: {
          type: "mysql",
          host: "db.example.com",
          port: 3306,
          user: "crm_ro",
          database: "crm",
          password: "${PASSWORD}",
          queryTimeout: "30s",
          maxOpenConns: 4,
          access: "read_write",
        },
      });
    });

    it("refuses a --database-url that carries a password before any request", async () => {
      await run(["connections", "add", "crm", "--type", "postgres", "--database-url", "postgres://u:pw@db/crm"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("The URL carries a password. Remove it and pass --password-stdin.");
      expect(stderr()).not.toContain("pw@");
      expect(process.exitCode).toBe(1);
    });

    it.each(["postgres://u@db/crm?sslmode=disable", "postgres://u@db/crm?password=pw", "postgres://u@db/crm?", "postgres://u@db/crm#x"])(
      "refuses a --database-url with a query string or fragment before any request: %s",
      async (url) => {
        await run(["connections", "add", "crm", "--type", "postgres", "--database-url", url]);

        expect(requestFn).not.toHaveBeenCalled();
        expect(stderr()).toContain("--database-url takes user@host:port/database; pass other keys with --set.");
        expect(stderr()).not.toContain("pw");
        expect(process.exitCode).toBe(1);
      },
    );

    it.each([
      ["password", "hunter2"],
      ["api_token", "abc"],
      ["clientSecret", "s3"],
      ["apiKey", "k1"],
    ])("refuses --set %s with a literal value before any request, without echoing it", async (key, value) => {
      await run(["connections", "add", "crm", "--type", "postgres", "--host", "db", "--user", "u", "--set", `${key}=${value}`]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain(
        `--set ${key} holds a credential as literal text. Write it as a reference, such as --set ${key}='\${NAME}' with NAME exported or typed at the masked prompt, or \${PASSWORD} with --password-stdin; a key that is not a secret goes in a document passed with -f.`,
      );
      expect(stderr()).not.toContain(`=${value}`);
      expect(process.exitCode).toBe(1);
    });

    it("refuses a literal credential in connections update --set before the change is sent", async () => {
      requestFn.mockResolvedValueOnce(PG);

      await run(["connections", "update", "crm_ro", "--set", "token=abc"]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(stderr()).toContain("--set token holds a credential");
      expect(process.exitCode).toBe(1);
    });

    it("refuses --database-url for a type other than postgres and mysql", async () => {
      await run(["connections", "add", "x", "--type", "sqlite", "--database-url", "postgres://db/x"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("--database-url is for postgres and mysql connections.");
    });

    it("sends a SQLite document without a password and asks for nothing", async () => {
      requestFn.mockResolvedValueOnce(SQLITE_CONN);

      await run(["connections", "add", "inventory", "--type", "sqlite", "--set", "database=/data/inventory.db"]);

      expect(bodyOf(0)).toEqual({
        name: "inventory",
        scope: "personal",
        document: { type: "sqlite", database: "/data/inventory.db" },
        secrets: {},
      });
      expect(passwordFn).not.toHaveBeenCalled();
    });

    it("prompts for ${PASSWORD} in a terminal", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce(PG);
      passwordFn.mockResolvedValueOnce("pw");

      await run(["connections", "add", "crm_ro", "--type", "postgres", "--host", "db", "--user", "crm_ro"]);

      expect(passwordFn).toHaveBeenCalledWith(
        expect.objectContaining({ message: "PASSWORD (connection crm_ro):", mask: "*" }),
        { output: process.stderr },
      );
      expect(bodyOf(0)).toMatchObject({ secrets: { PASSWORD: "pw" } });
    });

    it("without --type or -f says what to pass", async () => {
      await run(["connections", "add", "crm"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Name the source type with --type <type>, or pass a document with -f <file>.");
      expect(process.exitCode).toBe(1);
    });

    it("reads a document from -f and resolves each ${NAME} from the environment", async () => {
      const file = join(scratch, "crm.yaml");
      writeFileSync(
        file,
        "type: postgres\nhost: db.example.com\nport: 5432\ndatabase: crm\nuser: ${CRM_USER}\npassword: ${CRM_PASSWORD}\n",
      );
      vi.stubEnv("CRM_USER", "crm_ro");
      vi.stubEnv("CRM_PASSWORD", "from-env");
      requestFn.mockResolvedValueOnce(PG);

      await run(["connections", "add", "crm", "-f", file]);

      expect(bodyOf(0)).toEqual({
        name: "crm",
        scope: "personal",
        document: {
          type: "postgres",
          host: "db.example.com",
          port: 5432,
          database: "crm",
          user: "${CRM_USER}",
          password: "${CRM_PASSWORD}",
        },
        secrets: { CRM_USER: "crm_ro", CRM_PASSWORD: "from-env" },
      });
    });

    it("without a terminal lists every unresolved ${NAME} before any request", async () => {
      const file = join(scratch, "crm.json");
      writeFileSync(file, JSON.stringify({ type: "postgres", host: "db", user: "${A_USER}", password: "${A_PASSWORD}" }));

      await run(["connections", "add", "crm", "-f", file]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("No value for these references; export them, or run the command in a terminal to be asked:");
      expect(stderr()).toContain("A_USER (connection crm)");
      expect(stderr()).toContain("A_PASSWORD (connection crm)");
      expect(process.exitCode).toBe(1);
    });

    it("refuses flags beside -f", async () => {
      const file = join(scratch, "crm.yaml");
      writeFileSync(file, "type: sqlite\ndatabase: /x.db\n");

      await run(["connections", "add", "crm", "-f", file, "--host", "db"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("-f takes the whole document; leave out --host.");
    });

    it("refuses --password-stdin for a document without ${PASSWORD}", async () => {
      pipeStdin("pw");
      const file = join(scratch, "crm.yaml");
      writeFileSync(file, "type: postgres\nhost: db\nuser: u\npassword: ${CRM_PASSWORD}\n");

      await run(["connections", "add", "crm", "-f", file, "--password-stdin"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("--password-stdin sets ${PASSWORD}, which this document does not reference.");
    });

    it("probes and pins an IBM i certificate, then sends the ibmi document and its password", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce(CERT).mockResolvedValueOnce(IBMI_CONN);
      confirmFn.mockResolvedValueOnce(true);
      passwordFn.mockResolvedValueOnce("pw");

      await run([
        "connections", "add", "devuser@acmedev", "--type", "ibmi", "--host", "acmedev.example.com", "--user", "devuser",
        "--option", "access=read call", "-o", "table",
      ]);

      expect(routeOf(0)).toEqual(["POST", "/connections/probe"]);
      expect(bodyOf(0)).toEqual({ host: "acmedev.example.com", port: 8076 });
      expect(bodyOf(1)).toEqual({
        name: "devuser@acmedev",
        scope: "personal",
        document: {
          type: "ibmi",
          host: "acmedev.example.com",
          port: 8076,
          user: "DEVUSER",
          password: "${PASSWORD}",
          options: { access: "read call" },
          fingerprint: CERT.fingerprint,
        },
        secrets: { PASSWORD: "pw" },
      });
      expect(stderr()).toContain(`Fingerprint  sha256:${HEX}`);
      expect(stdout()).toBe(
        [
          "Added connection devuser@acmedev (ibmi, personal).",
          "  System               ACMEDEV (7.5)",
          "  Special authorities  *JOBCTL",
          "  Group profile        (none)",
          "Give this login only the grants your agents need.",
          "",
        ].join("\n"),
      );
    });

    it("pins an IBM i certificate with --trust when it matches, without a prompt", async () => {
      pipeStdin("pw");
      requestFn.mockResolvedValueOnce(CERT).mockResolvedValueOnce(IBMI_CONN);

      await run([
        "connections", "add", "d", "--type", "ibmi", "--host", "h", "--user", "u", "--trust", `sha256:${HEX}`, "--password-stdin",
      ]);

      expect(confirmFn).not.toHaveBeenCalled();
      expect(bodyOf(1)).toMatchObject({ document: { fingerprint: CERT.fingerprint }, secrets: { PASSWORD: "pw" } });
    });

    it("refuses --access and --set on an ibmi connection", async () => {
      await run(["connections", "add", "d", "--type", "ibmi", "--host", "h", "--user", "u", "--access", "read_write"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("set its access with --option access='read only'");
    });

    it("prints the server's sqlite_admin_only refusal bare", async () => {
      requestFn.mockRejectedValueOnce(
        refusal(403, "Only an admin adds a SQLite connection (x)", "sqlite_admin_only"),
      );

      await run(["connections", "add", "x", "--type", "sqlite", "--set", "database=/tmp/x.db"]);

      expect(stderr()).toBe(
        "Error: Only an admin adds a SQLite connection (x)\n",
      );
      expect(process.exitCode).toBe(1);
    });

    it.each([
      [400, "source_host_refused", "host 127.0.0.1 is refused"],
      [422, "toolbox_rejected", "password authentication failed for user crm_ro"],
      [403, "admin_required", "Only an admin adds an instance connection"],
      [422, "invalid_connection", "document.port: must be a port number"],
    ])("prints a %i %s refusal as the server words it", async (status, errorId, message) => {
      pipeStdin("pw");
      requestFn.mockRejectedValueOnce(refusal(status, message, errorId));

      await run(["connections", "add", "x", "--type", "postgres", "--host", "db", "--password-stdin"]);

      expect(stderr()).toBe(`Error: ${message}\n`);
      expect(process.exitCode).toBe(1);
    });

    it("with -o json prints the view", async () => {
      pipeStdin("pw");
      requestFn.mockResolvedValueOnce(PG);

      await run(["connections", "add", "crm_ro", "--type", "postgres", "--host", "db", "--password-stdin", "-o", "json"]);

      expect(JSON.parse(stdout())).toEqual(PG);
    });
  });

  describe("list", () => {
    it("shows name, type, scope, owner, access, target and the agents that use each", async () => {
      requestFn.mockResolvedValueOnce([PG, IBMI_CONN, SQLITE_CONN]);

      await run(["connections", "list", "-o", "table"]);

      expect(routeOf(0)).toEqual(["GET", "/connections"]);
      const lines = stdout()
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("─"));
      expect(lines[0]).toMatch(/^NAME\s+TYPE\s+SCOPE\s+OWNER\s+ACCESS\s+TARGET\s+USED BY$/);
      expect(lines[1]).toMatch(/^crm_ro\s+postgres\s+instance\s+admin\s+read_only\s+crm_ro@db\.example\.com\/crm\s+revenue-analyst/);
      expect(lines[2]).toMatch(/^devuser@acmedev\s+ibmi\s+personal\s+devuser\s+read_only\s+DEVUSER@acmedev\.example\.com$/);
      expect(lines[3]).toMatch(/^inventory\s+sqlite\s+instance\s+admin\s+read_only\s+\/data\/inventory\.db/);
    });

    it("passes --all, --type and --scope as query parameters and marks agent-owned rows", async () => {
      requestFn.mockResolvedValueOnce([AGENT_OWNED]);

      await run(["connections", "list", "--all", "--type", "postgres", "--scope", "personal", "-o", "table"]);

      expect(routeOf(0)).toEqual(["GET", "/connections?all=true&type=postgres&scope=personal"]);
      expect(stdout()).toContain("sales.shop (agent postgres-sales)");
    });

    it("prints the server's rows unchanged as JSON", async () => {
      requestFn.mockResolvedValueOnce([PG]);

      await run(["connections", "list", "-o", "json"]);

      expect(JSON.parse(stdout())).toEqual({ data: [PG] });
    });
  });

  describe("get", () => {
    it("shows the key fields and the document as YAML", async () => {
      requestFn.mockResolvedValueOnce(PG);

      await run(["connections", "get", "crm_ro", "-o", "table"]);

      expect(routeOf(0)).toEqual(["GET", "/connections/crm_ro"]);
      const out = stdout();
      expect(out).toMatch(/Type:\s+postgres/);
      expect(out).toMatch(/Scope:\s+instance/);
      expect(out).toMatch(/Secrets:\s+PASSWORD/);
      expect(out).toMatch(/Used by:\s+revenue-analyst/);
      expect(out).toContain("Document:\n  type: postgres\n  host: db.example.com\n  port: 5432\n");
      expect(out).toContain("  password: ${PASSWORD}\n");
      expect(out).not.toContain("Default");
    });

    it("writes the detail and the document in one write, so a reader that closes early ends no later write", async () => {
      requestFn.mockResolvedValueOnce(PG);

      await run(["connections", "get", "crm_ro", "-o", "table"]);

      expect(outSpy).toHaveBeenCalledTimes(1);
      expect(stdout()).toMatch(/^Name:\s+crm_ro\n[\s\S]*\nDocument:\n {2}type: postgres\n/);
    });

    it("passes --scope and shows an IBM i connection's sign-on fields", async () => {
      requestFn.mockResolvedValueOnce(IBMI_CONN);

      await run(["connections", "get", "devuser@acmedev", "--scope", "personal", "-o", "table"]);

      expect(routeOf(0)).toEqual(["GET", "/connections/devuser%40acmedev?scope=personal"]);
      expect(stdout()).toMatch(/System:\s+ACMEDEV/);
      expect(stdout()).toMatch(/Special authorities:\s+\*JOBCTL/);
      expect(stdout()).not.toContain("Default");
    });

    it("names a missing connection and the list command", async () => {
      requestFn.mockRejectedValueOnce(new NotFoundError("Connection 'nope' not found"));

      await run(["connections", "get", "nope"]);

      expect(stderr()).toContain("Connection 'nope' not found. Run `ixora connections list` to see available IDs.");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("check", () => {
    it("prints the sign-on of a Toolbox connection", async () => {
      requestFn.mockResolvedValueOnce({ ok: true, type: "postgres", checked_at: "2026-12-09T10:00:00Z", ibmi: null });

      await run(["connections", "check", "shop_ro", "-o", "table"]);

      expect(routeOf(0)).toEqual(["POST", "/connections/shop_ro/check"]);
      expect(stdout()).toBe("shop_ro: signed on (postgres).\n");
    });

    it("prints an IBM i's system, release and authorities", async () => {
      requestFn.mockResolvedValueOnce({ ok: true, type: "ibmi", checked_at: null, ibmi: IBMI_CONN.ibmi });

      await run(["connections", "check", "devuser@acmedev", "--scope", "personal", "-o", "table"]);

      expect(routeOf(0)).toEqual(["POST", "/connections/devuser%40acmedev/check?scope=personal"]);
      expect(stdout()).toContain("devuser@acmedev: signed on (ibmi).\n  System               ACMEDEV (7.5)\n");
    });

    it("exits 1 with the server's reason when the sign-on fails", async () => {
      requestFn.mockRejectedValueOnce(refusal(422, "password authentication failed", "toolbox_rejected"));

      await run(["connections", "check", "shop_ro"]);

      expect(stderr()).toBe("Error: password authentication failed\n");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("update", () => {
    it("applies --set and --unset to the current document and sends every secret again", async () => {
      pipeStdin("new-pw");
      requestFn.mockResolvedValueOnce(PG).mockResolvedValueOnce({
        ...PG,
        replaced: { agents: ["revenue-analyst"], processes: 2, agents_kept_narrow: [] },
      });

      await run([
        "connections", "update", "crm_ro", "--set", "host=db2.example.com", "--unset", "database", "--password-stdin", "-o", "table",
      ]);

      expect(routeOf(0)).toEqual(["GET", "/connections/crm_ro"]);
      expect(routeOf(1)).toEqual(["PATCH", `/connections/${PG.id}`]);
      expect(bodyOf(1)).toEqual({
        document: {
          type: "postgres",
          host: "db2.example.com",
          port: 5432,
          user: "crm_ro",
          password: "${PASSWORD}",
          access: "read_only",
        },
        secrets: { PASSWORD: "new-pw" },
      });
      expect(stdout()).toBe("Updated crm_ro. Restarted 2 Toolbox processes (agents: revenue-analyst).\n");
    });

    it("prints the warnings of a changed document after the Updated line", async () => {
      vi.stubEnv("PASSWORD", "env-pw");
      const warning = "document: access: read_write; what its tools may change is decided by the login's grants.";
      requestFn
        .mockResolvedValueOnce(PG)
        .mockResolvedValueOnce({ ...PG, replaced: { agents: [], processes: 0, agents_kept_narrow: [] }, warnings: [warning] });

      await run(["connections", "update", "crm_ro", "--set", "access=read_write", "-o", "table"]);

      expect(stdout()).toBe("Updated crm_ro.\n");
      expect(stderr()).toContain(`Warning: ${warning}`);
    });

    it("asks for each secret a changed document references, from the environment or a prompt", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce(PG).mockResolvedValueOnce({ ...PG, replaced: REPLACED });
      passwordFn.mockResolvedValueOnce("typed");

      await run(["connections", "update", "crm_ro", "--set", "access=read_write"]);

      expect(passwordFn).toHaveBeenCalledWith(expect.objectContaining({ message: "PASSWORD (connection crm_ro):" }), {
        output: process.stderr,
      });
      expect(bodyOf(1)).toMatchObject({ document: { access: "read_write" }, secrets: { PASSWORD: "typed" } });
    });

    it("counts drained processes without naming agents when only an explore process held the connection", async () => {
      pipeStdin("new-pw");
      requestFn.mockResolvedValueOnce(PG).mockResolvedValueOnce({
        ...PG,
        replaced: { agents: [], processes: 1, agents_kept_narrow: [] },
      });

      await run(["connections", "update", "crm_ro", "--password-stdin", "-o", "table"]);

      expect(stdout()).toBe("Updated crm_ro. Restarted 1 Toolbox process.\n");
    });

    it("names each agent kept at read_only after a widening", async () => {
      vi.stubEnv("PASSWORD", "env-pw");
      requestFn.mockResolvedValueOnce(PG).mockResolvedValueOnce({
        ...PG,
        replaced: { agents: ["revenue-analyst"], processes: 0, agents_kept_narrow: ["revenue-analyst"] },
      });

      await run(["connections", "update", "crm_ro", "--set", "access=read_write", "-o", "table"]);

      expect(bodyOf(1)).toMatchObject({ secrets: { PASSWORD: "env-pw" } });
      expect(stdout()).toBe("Updated crm_ro.\nrevenue-analyst keeps read_only access until it is applied again.\n");
    });

    it("rotates a secret without sending the document", async () => {
      pipeStdin("rotated");
      requestFn.mockResolvedValueOnce(PG).mockResolvedValueOnce({ ...PG, replaced: REPLACED });

      await run(["connections", "update", "crm_ro", "--password-stdin"]);

      expect(bodyOf(1)).toEqual({ secrets: { PASSWORD: "rotated" } });
    });

    it("sends a named --secret again", async () => {
      vi.stubEnv("PASSWORD", "again");
      requestFn.mockResolvedValueOnce(PG).mockResolvedValueOnce({ ...PG, replaced: REPLACED });

      await run(["connections", "update", "crm_ro", "--secret", "PASSWORD"]);

      expect(bodyOf(1)).toEqual({ secrets: { PASSWORD: "again" } });
    });

    it("refuses a --secret the document does not reference", async () => {
      requestFn.mockResolvedValueOnce(PG);

      await run(["connections", "update", "crm_ro", "--secret", "OTHER"]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(stderr()).toContain("The document does not reference ${OTHER}.");
    });

    it("sends a whole new document from -f", async () => {
      vi.stubEnv("PASSWORD", "pw");
      const file = join(scratch, "crm.yaml");
      writeFileSync(file, "type: postgres\nhost: db3\nuser: crm_ro\npassword: ${PASSWORD}\n");
      requestFn.mockResolvedValueOnce(PG).mockResolvedValueOnce({ ...PG, replaced: REPLACED });

      await run(["connections", "update", "crm_ro", "-f", file]);

      expect(bodyOf(1)).toEqual({
        document: { type: "postgres", host: "db3", user: "crm_ro", password: "${PASSWORD}" },
        secrets: { PASSWORD: "pw" },
      });
    });

    it("changes IBM i JDBC options and sends the password again", async () => {
      pipeStdin("pw");
      requestFn.mockResolvedValueOnce(IBMI_CONN).mockResolvedValueOnce({ ...IBMI_CONN, replaced: REPLACED });

      await run([
        "connections", "update", "devuser@acmedev", "--option", "naming=system", "--unset-option", "access", "--password-stdin",
      ]);

      expect(bodyOf(1)).toEqual({
        document: { ...IBMI_CONN.document, options: { naming: "system" } },
        secrets: { PASSWORD: "pw" },
      });
    });

    it("pins a new IBM i certificate", async () => {
      pipeStdin("pw");
      const newCert = { ...CERT, fingerprint: `sha256:${"cd".repeat(32)}` };
      requestFn
        .mockResolvedValueOnce(IBMI_CONN)
        .mockResolvedValueOnce(newCert)
        .mockResolvedValueOnce({ ...IBMI_CONN, replaced: REPLACED });

      await run(["connections", "update", "devuser@acmedev", "--trust-new-certificate", "--yes", "--password-stdin"]);

      expect(routeOf(1)).toEqual(["POST", "/connections/probe"]);
      expect(bodyOf(2)).toMatchObject({ document: { fingerprint: newCert.fingerprint }, secrets: { PASSWORD: "pw" } });
    });

    it("sends nothing when the certificate is unchanged and nothing else is", async () => {
      requestFn.mockResolvedValueOnce(IBMI_CONN).mockResolvedValueOnce(CERT);

      await run(["connections", "update", "devuser@acmedev", "--trust-new-certificate", "--yes"]);

      expect(requestFn).toHaveBeenCalledTimes(2);
      expect(stderr()).toContain(`The certificate is unchanged: devuser@acmedev already pins ${CERT.fingerprint}.`);
      expect(stderr()).toContain("Nothing changed");
    });

    it("refuses IBM i flags on a Toolbox connection", async () => {
      requestFn.mockResolvedValueOnce(PG);

      await run(["connections", "update", "crm_ro", "--option", "naming=system"]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(stderr()).toContain("--option, --unset-option and --trust-new-certificate are for IBM i connections.");
    });

    it("refuses an agent-owned connection before asking for anything", async () => {
      requestFn.mockResolvedValueOnce(AGENT_OWNED);

      await run(["connections", "update", AGENT_OWNED.id, "--set", "host=x"]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(stderr()).toContain("belongs to agent postgres-sales (source shop). Change it with ixora agents apply");
      expect(process.exitCode).toBe(1);
    });

    it("without flags or a terminal says what to pass", async () => {
      requestFn.mockResolvedValueOnce(PG);

      await run(["connections", "update", "crm_ro"]);

      expect(stderr()).toContain("Nothing to update. Pass -f, --set");
      expect(process.exitCode).toBe(1);
    });

    it("without flags in a terminal prompts for a new value of each secret", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce(PG).mockResolvedValueOnce({ ...PG, replaced: REPLACED });
      passwordFn.mockResolvedValueOnce("fresh");

      await run(["connections", "update", "crm_ro"]);

      expect(bodyOf(1)).toEqual({ secrets: { PASSWORD: "fresh" } });
    });

    it("passes the admin_required refusal through", async () => {
      vi.stubEnv("PASSWORD", "pw");
      requestFn.mockResolvedValueOnce(PG).mockRejectedValueOnce(
        refusal(403, "Only an admin changes or removes an instance connection", "admin_required"),
      );

      await run(["connections", "update", "crm_ro", "--set", "host=x"]);

      expect(stderr()).toBe("Error: Only an admin changes or removes an instance connection\n");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("remove", () => {
    it("removes each connection and names it", async () => {
      requestFn.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);

      await run(["connections", "remove", "a", "b", "--scope", "instance", "-o", "table"]);

      expect(routeOf(0)).toEqual(["DELETE", "/connections/a?scope=instance"]);
      expect(routeOf(1)).toEqual(["DELETE", "/connections/b?scope=instance"]);
      expect(stdout()).toBe("Removed a.\nRemoved b.\n");
    });

    it("on connection_in_use names the agents that use it and exits 1", async () => {
      requestFn
        .mockRejectedValueOnce(refusal(409, "in use", "connection_in_use"))
        .mockResolvedValueOnce(PG);

      await run(["connections", "remove", "crm_ro"]);

      expect(stderr()).toContain(
        "Connection 'crm_ro' is used by revenue-analyst.\n  Point the agents at another connection first: ixora agents apply <manifest> --connection <source>=<name>",
      );
      expect(process.exitCode).toBe(1);
    });

    it("passes a refusal it does not word through handleError", async () => {
      requestFn.mockRejectedValueOnce(refusal(403, "Only an admin changes or removes an instance connection", "admin_required"));

      await run(["connections", "remove", "shop_ro"]);

      expect(stderr()).toBe("Error: Only an admin changes or removes an instance connection\n");
      expect(process.exitCode).toBe(1);
    });
    it("keeps the removals that succeeded when a later name is refused, in table and JSON", async () => {
      const denied = "Only an admin changes or removes an instance connection";
      requestFn.mockResolvedValueOnce(undefined).mockRejectedValueOnce(refusal(403, denied, "admin_required"));
      await run(["connections", "remove", "mine", "shop_ro", "-o", "table"]);
      expect(stdout()).toBe("Removed mine.\n");
      expect(stderr()).toBe(`Error: ${denied}\n`);
      expect(process.exitCode).toBe(1);

      outSpy.mockClear();
      errSpy.mockClear();
      process.exitCode = undefined;
      requestFn.mockResolvedValueOnce(undefined).mockRejectedValueOnce(refusal(403, denied, "admin_required"));
      await run(["connections", "remove", "mine", "shop_ro", "-o", "json"]);
      expect(JSON.parse(stdout())).toEqual({ removed: ["mine"], failed: [{ name: "shop_ro", error: denied }] });
      expect(process.exitCode).toBe(1);
    });

    it("prints the removals that succeeded before an error that is not a refusal", async () => {
      requestFn.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("socket hang up"));
      await run(["connections", "remove", "mine", "other", "-o", "table"]);
      expect(stdout()).toBe("Removed mine.\n");
      expect(stderr()).toContain("socket hang up");
      expect(process.exitCode).toBe(2);
    });

    it("stops at a network failure or a 401 and does not repeat it for each remaining name", async () => {
      requestFn.mockResolvedValueOnce(undefined).mockRejectedValue(new APIError(0, "Network error: fetch failed"));
      await run(["connections", "remove", "mine", "other", "third", "-o", "table"]);
      expect(requestFn).toHaveBeenCalledTimes(2);
      expect(stdout()).toBe("Removed mine.\n");
      expect(stderr().match(/Cannot connect/g)).toHaveLength(1);
      expect(process.exitCode).toBe(2);

      requestFn.mockReset();
      outSpy.mockClear();
      errSpy.mockClear();
      process.exitCode = undefined;
      requestFn.mockRejectedValue(refusal(401, "Not authenticated", "unauthorized"));
      await run(["connections", "remove", "mine", "other", "-o", "table"]);
      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(stdout()).toBe("");
      expect(stderr().split("\n").filter(Boolean)).toHaveLength(1);
    });
  });

  it("has no default subcommand", () => {
    const connections = createProgram().commands.find((c) => c.name() === "connections");
    expect(connections?.commands.map((c) => c.name())).not.toContain("default");
  });

  describe("interactive fallbacks", () => {
    it("check chooses one of the connections in a terminal and checks it by id", async () => {
      setStdinTTY(true);
      requestFn
        .mockResolvedValueOnce([PG, AGENT_OWNED, SQLITE_CONN])
        .mockResolvedValueOnce({ ok: true, type: "sqlite", checked_at: null, ibmi: null });
      selectFn.mockResolvedValueOnce(SQLITE_CONN.id);

      await run(["connections", "check", "-o", "table"]);

      const choices = (selectFn.mock.calls[0]?.[0].choices as Array<{ name: string }>).map((c) => strip(c.name));
      expect(choices).toEqual([
        "crm_ro     postgres  instance  crm_ro@db.example.com/crm",
        "inventory  sqlite    instance  /data/inventory.db",
      ]);
      expect(routeOf(1)).toEqual(["POST", `/connections/${SQLITE_CONN.id}/check`]);
      expect(stdout()).toBe("inventory: signed on (sqlite).\n");
    });

    it("without a terminal the name stays required and nothing is requested", async () => {
      await run(["connections", "check"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toBe(`${NEED_NAME}\n`);
      expect(process.exitCode).toBe(1);
    });

    it("remove confirms a picked connection and keeps it on no", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce([PG]);
      selectFn.mockResolvedValueOnce(PG.id);
      confirmFn.mockResolvedValueOnce(false);

      await run(["connections", "remove", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(stderr()).toContain("Nothing changed.");
    });

    it("a Ctrl-C at the picker ends quietly", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce([PG]);
      selectFn.mockRejectedValueOnce(cancelled());

      await expect(run(["connections", "get", "-o", "table"])).rejects.toThrow("User force closed the prompt");
      expect(requestFn).toHaveBeenCalledTimes(1);
    });
  });
});

describe("connections add help", () => {
  const add = (): string =>
    createProgram()
      .commands.find((c) => c.name() === "connections")!
      .commands.find((c) => c.name() === "add")!
      .helpInformation()
      .replace(/\s+/g, " ");

  it("says what --access read_only does on each kind of type", () => {
    expect(add()).toContain(
      "read_only (default) or read_write. read_only sets the session default on postgres and mysql and opens sqlite read-only; on any other type only the login's grants or the type's own field limit it. IBM i uses --option access=…",
    );
  });

  it("says --user writes the user key and where other key names go", () => {
    expect(add()).toContain(
      "--host, --port, --user and --database write those exact keys, and --user adds password: ${PASSWORD}; other key names (username) and an IAM login without a password (user=<name>) go through --set",
    );
  });
});

describe("connection documents", () => {
  it("connectionTarget: USER@host for ibmi, user@host/database, the file for sqlite", () => {
    expect(connectionTarget(IBMI_CONN)).toBe("DEVUSER@acmedev.example.com");
    expect(connectionTarget(PG)).toBe("crm_ro@db.example.com/crm");
    expect(connectionTarget(SQLITE_CONN)).toBe("/data/inventory.db");
  });

  it.each([
    ["bigquery", { project: "p" }, "p"],
    ["cloud-sql-postgres", { project: "p", region: "r", instance: "i", database: "db", user: "u" }, "u@p/i/db"],
    ["mongodb", { uri: "mongodb://u:hunter2@h:27017/db" }, "mongodb://u@h:27017/db"],
    ["mongodb", { uri: "mongodb://u:${MONGO_PW}@h/db" }, "mongodb://u:${MONGO_PW}@h/db"],
    ["elasticsearch", { addresses: ["https://es:9200", "https://es2:9200"], apikey: "${K}" }, "https://es:9200"],
    ["falkordb", { host: "h", port: 6379, username: "fk", password: "${P}", graph: "g" }, "fk@h"],
    ["looker", { base_url: "https://looker.example.com", client_id: "c" }, "https://looker.example.com"],
    ["oracle", { user: "scott", connectionString: "db:1521/ORCL" }, "scott@db:1521/ORCL"],
    ["http", { baseUrl: "https://api.example.com" }, "https://api.example.com"],
  ])("connectionTarget of a %s connection reads the endpoint keys it has", (type, document, target) => {
    const out = connectionTarget({ type, document: document as Record<string, unknown> });
    expect(out).toBe(target);
    expect(out).not.toContain("hunter2");
  });

  it.each([
    ["http", { baseUrl: "https://api.example.com/v1?token=s3cr3t#frag" }, "https://api.example.com/v1"],
    ["mongodb", { uri: "mongodb://u:s3cr3t@h:27017/db?authSource=admin&password=s3cr3t" }, "mongodb://u@h:27017/db"],
    ["mssql", { connectionString: "Server=h;Password=s3cr3t" }, "h"],
    ["mssql", { user: "sa", connectionString: "Data Source=tcp:h,1433;User ID=sa;Pwd=s3cr3t" }, "sa@tcp:h,1433"],
    ["postgres", { connectionString: "host=h port=5432 password=s3cr3t" }, "h"],
    ["oracle", { connectionString: "(DESCRIPTION=(ADDRESS=(HOST=h)(PORT=1521)))" }, "h"],
    ["mssql", { user: "u", connectionString: "Password=s3cr3t;Encrypt=true" }, "u@(connectionString not shown)"],
    ["mssql", { connectionString: "Server=tcp://h;Password=s3cr3t" }, "tcp://h"],
    ["http", { connectionString: "Endpoint=https://h:443/;AccountKey=s3cr3t" }, "https://h:443/"],
    ["http", { url: "https://h:443/;AccountKey=s3cr3t" }, "https://h:443/"],
    ["mssql", { connectionString: "jdbc:sqlserver://h:1433;databaseName=d;password=s3cr3t" }, "(connectionString not shown)"],
    ["postgres", { connectionString: "host=h password='x host=s3cr3t'" }, "(connectionString not shown)"],
    ["postgres", { connectionString: 'Server=h;Password="x;Server=s3cr3t"' }, "(connectionString not shown)"],
  ])("connectionTarget of a %s connection shows no query string, fragment or connection-string secret", (type, document, target) => {
    const out = connectionTarget({ type, document: document as Record<string, unknown> });
    expect(out).toBe(target);
    expect(out).not.toContain("s3cr3t");
  });

  it.each([
    ["postgres://u:ab#cdSECRET@h/db", "postgres://…"],
    ["postgres://u:ab?cdSECRET@h/db", "postgres://…"],
    ["postgres://u:ab/cdSECRET@h/db", "postgres://…"],
    ["postgres://u:p@ssSECRET@h/db", "postgres://…"],
    ["postgres://u:pw@h/db?x=a@SECRET", "postgres://…"],
    ["https://h:443/x?t=a@SECRET", "https://…"],
    ["postgres://u:SECRET@bad host/db", "postgres://…"],
  ])("connectionTarget of the URL %s shows only its scheme when its user info or host does not parse", (uri, target) => {
    const out = connectionTarget({ type: "postgres", document: { uri } });
    expect(out).toBe(target);
    expect(out).not.toContain("SECRET");
  });

  it.each([
    ["host", { host: "h;Password=SECRET" }, "(host not shown)"],
    ["addresses", { addresses: ["u:SECRET@es"] }, "(addresses[0] not shown)"],
    ["connectionString", { user: "u", connectionString: "SECRET only" }, "u@(connectionString not shown)"],
  ])("connectionTarget names the %s field instead of a value that is not a host", (_key, document, target) => {
    const out = connectionTarget({ type: "postgres", document: document as Record<string, unknown> });
    expect(out).toBe(target);
    expect(out).not.toContain("SECRET");
  });

  it("documentReferences lists each ${NAME} once, in order", () => {
    expect(documentReferences({ a: "${B}", b: ["x ${A} ${B}"], c: { d: "${C}" } })).toEqual(["B", "A", "C"]);
  });

  describe("documentFromFlags writes password: ${PASSWORD} only for a login", () => {
    it("leaves it out of a document whose flags name no login", () => {
      expect(documentFromFlags({ type: "bigquery", set: { project: "p" } })).toEqual({ type: "bigquery", project: "p" });
      expect(documentFromFlags({ type: "http", set: { baseUrl: "https://api.example.com" } })).toEqual({
        type: "http",
        baseUrl: "https://api.example.com",
      });
    });

    it("writes it with --user, as a flag or inside --database-url", () => {
      expect(documentFromFlags({ type: "postgres", host: "h", user: "u", database: "d" })).toEqual({
        type: "postgres",
        host: "h",
        user: "u",
        database: "d",
        password: "${PASSWORD}",
      });
      expect(documentFromFlags({ type: "mysql", url: "mysql://u@h/d" })).toMatchObject({ password: "${PASSWORD}" });
    });

    it("writes it with --password-stdin and no user", () => {
      expect(documentFromFlags({ type: "mongodb", host: "h", passwordStdin: true })).toEqual({
        type: "mongodb",
        host: "h",
        password: "${PASSWORD}",
      });
    });

    it("leaves it out when a --set value already references ${PASSWORD}", () => {
      expect(
        documentFromFlags({ type: "elasticsearch", set: { apikey: "${PASSWORD}" }, passwordStdin: true }),
      ).toEqual({ type: "elasticsearch", apikey: "${PASSWORD}" });
      expect(documentFromFlags({ type: "redis", set: { password: "${PASSWORD}" }, passwordStdin: true })).toEqual({
        type: "redis",
        password: "${PASSWORD}",
      });
    });

    it("takes an IAM login as --set user=<name>, with no password", () => {
      expect(
        documentFromFlags({ type: "cloud-sql-postgres", set: { project: "p", user: "sa@p.iam" } }),
      ).toEqual({ type: "cloud-sql-postgres", project: "p", user: "sa@p.iam" });
    });
  });

  describe("withSet", () => {
    it("parses a value first: a boolean, a number, a list and a mapping are sent as that value", () => {
      expect(withSet({}, { useClientOAuth: "true", use_client_oauth: "false", maxOpenConns: "4" })).toEqual({
        useClientOAuth: true,
        use_client_oauth: false,
        maxOpenConns: 4,
      });
      expect(withSet({}, { addresses: '["https://es:9200"]' })).toEqual({ addresses: ["https://es:9200"] });
      expect(withSet({}, { queryParams: '{"sslmode":"require"}' })).toEqual({ queryParams: { sslmode: "require" } });
      expect(withSet({}, { headers: '{"Accept":"application/json"}' })).toEqual({ headers: { Accept: "application/json" } });
    });

    it.each([
      ["headers", '{"Authorization":"Bearer x"}', "headers.Authorization", "Bearer x"],
      ["apikey", "abc", "apikey", "abc"],
      ["uri", "mongodb://u:pw@h/db", "uri", "pw"],
      ["hosts", '[{"url":"https://u:pw@es:9200"}]', "hosts[0].url", "pw"],
    ])("refuses --set %s=%s, naming the path and not the value", (key, raw, path, secret) => {
      let message = "";
      try {
        withSet({}, { [key]: raw });
      } catch (err) {
        expect(err).toBeInstanceOf(DocumentError);
        message = (err as Error).message;
      }
      expect(message).toContain(`--set ${path} holds a credential as literal text.`);
      expect(message).not.toContain(secret);
    });

    it("says a nested credential's reference goes at its path inside the value", () => {
      expect(() => withSet({}, { headers: '{"Authorization":"Bearer x"}' })).toThrow(
        "Write it as a reference, at headers.Authorization inside the --set headers value, such as '${NAME}' with NAME exported",
      );
    });

    it("passes a reference, an empty value, and a URL whose password is a reference", () => {
      expect(withSet({}, { uri: "mongodb://u:${MONGO_PW}@h/db" })).toEqual({ uri: "mongodb://u:${MONGO_PW}@h/db" });
      expect(withSet({}, { apikey: "${ES_KEY}", token: "" })).toEqual({ apikey: "${ES_KEY}", token: "" });
      expect(withSet({}, { headers: '{"Authorization":"Bearer ${TOKEN}"}' })).toEqual({
        headers: { Authorization: "Bearer ${TOKEN}" },
      });
    });

    it.each([
      ["api_key", "12345678", "api_key"],
      ["password", "123", "password"],
      ["headers", '{"X-Api-Key":987654}', "headers.X-Api-Key"],
    ])("refuses a number at a credential key, --set %s, without showing it", (key, raw, path) => {
      let message = "";
      try {
        withSet({}, { [key]: raw });
      } catch (err) {
        expect(err).toBeInstanceOf(DocumentError);
        message = (err as Error).message;
      }
      expect(message).toContain(`--set ${path} holds a credential as literal text.`);
      expect(message).not.toMatch(/12345678|123|987654/);
    });

    it("never refuses a boolean at a credential key", () => {
      expect(withSet({}, { use_client_oauth: "true", token: "false" })).toEqual({ use_client_oauth: true, token: false });
    });

    it("never refuses the text true or false at a credential key, in any case, as the platform's credential_text reads it", () => {
      expect(withSet({}, { token: "True", api_key: '"false"', headers: '{"X-Api-Key":" TRUE "}' })).toEqual({
        token: "True",
        api_key: "false",
        headers: { "X-Api-Key": " TRUE " },
      });
    });

    it("checks only the --set values, not the document they are applied to", () => {
      expect(withSet({ apikey: "***" }, { host: "es" })).toEqual({ apikey: "***", host: "es" });
    });
  });

  it("splitUrl decodes a URL's parts and refuses a password", () => {
    expect(splitUrl("postgres://u%40x@db:5433/my%20db")).toEqual({ host: "db", port: 5433, user: "u@x", database: "my db" });
    expect(() => splitUrl("postgres://u:p@db/x")).toThrow(DocumentError);
  });
});
