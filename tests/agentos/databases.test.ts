import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// `databases migrate` must show the server's verdict, not a fixed string:
//   * `--all` (or the positional `all`) calls migrateAll and prints the
//     server's message plus any `skipped` remote databases, exit 0
//   * a 207 Multi-Status (MigrationFailedError) lists each failed database
//     under its id and exits 1 — agno stops at the first failing table, so a
//     partial migration must never look like a success
//   * `<db_id>` keeps working and a plain 500 still renders as a server error
//   * no db_id and no --all is a client-side error (no request)

const migrateFn = vi.fn();
const migrateAllFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    database = { migrate: migrateFn, migrateAll: migrateAllFn };
  }
  class StubError extends Error {}
  class APIError extends Error {
    status: number;
    constructor(status: number, message = "") {
      super(message);
      this.status = status;
    }
  }
  // Own classes: handleError branches on instanceof, so the 500 must not
  // alias the AuthenticationError stub.
  class InternalServerError extends APIError {
    constructor(message = "") {
      super(500, message);
    }
  }
  class MigrationFailedError extends APIError {
    failed: Record<string, string>;
    skipped?: string[];
    constructor(
      message: string,
      failed: Record<string, string>,
      skipped?: string[],
    ) {
      super(207, message);
      this.failed = failed;
      this.skipped = skipped;
    }
  }
  return {
    AgentOSClient,
    APIError,
    AuthenticationError: StubError,
    BadRequestError: StubError,
    InternalServerError,
    MigrationFailedError,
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
const { InternalServerError, MigrationFailedError } = await import(
  "@worksofadam/agentos-sdk"
);

const BASE = ["--url", "http://test"];
const OK_ALL = { message: "All databases migrated successfully to latest version" };

// str(ScheduleDuplicateNamesError) as agno 3.0 reports it in a 207 `failed` map.
const DUP_SCHEDULES =
  "Cannot create unique index agno_schedules_owner_name_uq on agno_schedules: duplicate schedule names exist " +
  "within one owner bucket. Resolve the duplicates (the router enforces per-owner uniqueness " +
  "on create, so these predate it), then re-run the migration.";

async function run(args: string[]): Promise<void> {
  const program = createProgram();
  program.exitOverride();
  await program.parseAsync(["node", "ixora", ...args, ...BASE]);
}

describe("databases migrate", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;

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

  const stdout = () => outSpy.mock.calls.map((c) => String(c[0])).join("");
  const stderr = () => errSpy.mock.calls.map((c) => String(c[0])).join("");

  it("--all calls migrateAll and prints the server's message", async () => {
    migrateAllFn.mockResolvedValueOnce(OK_ALL);

    await run(["databases", "migrate", "--all", "-o", "table"]);

    expect(migrateAllFn).toHaveBeenCalledWith({ targetVersion: undefined });
    expect(migrateFn).not.toHaveBeenCalled();
    expect(stderr()).toContain(OK_ALL.message);
    expect(stderr()).not.toContain("Database migration complete");
    expect(process.exitCode).toBe(0);
  });

  it("--all forwards --target-version and lists skipped remote databases", async () => {
    migrateAllFn.mockResolvedValueOnce({
      message: "All databases migrated successfully to version 2.5.6",
      skipped: ["remote-db"],
    });

    await run([
      "databases",
      "migrate",
      "--all",
      "--target-version",
      "2.5.6",
      "-o",
      "table",
    ]);

    expect(migrateAllFn).toHaveBeenCalledWith({ targetVersion: "2.5.6" });
    const out = stderr();
    expect(out).toContain("migrated successfully to version 2.5.6");
    expect(out).toContain("Skipped remote databases");
    expect(out).toContain("remote-db");
    expect(process.exitCode).toBe(0);
  });

  it("the positional `all` is the same as --all", async () => {
    migrateAllFn.mockResolvedValueOnce(OK_ALL);

    await run(["databases", "migrate", "all", "-o", "table"]);

    expect(migrateAllFn).toHaveBeenCalledTimes(1);
    expect(migrateFn).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });

  it("--all -o json emits the server result on stdout", async () => {
    migrateAllFn.mockResolvedValueOnce({ ...OK_ALL, skipped: ["remote-db"] });

    await run(["databases", "migrate", "--all", "-o", "json"]);

    const parsed = JSON.parse(stdout());
    expect(parsed).toEqual({
      action: "migrated",
      all: true,
      message: OK_ALL.message,
      skipped: ["remote-db"],
    });
    expect(stderr()).not.toContain("Success:");
    expect(process.exitCode).toBe(0);
  });

  it("a 207 lists each failed database under its id and exits 1", async () => {
    migrateAllFn.mockRejectedValueOnce(
      new MigrationFailedError(
        "Migrated 0/1 databases to latest version",
        { "agentos-db": DUP_SCHEDULES },
        ["remote-db"],
      ),
    );

    await run(["databases", "migrate", "--all", "-o", "table"]);

    const out = stderr();
    expect(out).toContain("Error:");
    expect(out).toContain("Migrated 0/1 databases to latest version");
    expect(out).toContain("agentos-db: Cannot create unique index");
    expect(out).toContain("remote-db");
    expect(out).not.toContain("Success:");
    expect(process.exitCode).toBe(1);
  });

  it("<db_id> calls migrate for that database and prints the server's message", async () => {
    migrateFn.mockResolvedValueOnce({
      message: "Database migrated successfully to latest version",
    });

    await run(["databases", "migrate", "agentos-db", "-o", "table"]);

    expect(migrateFn).toHaveBeenCalledWith("agentos-db", {
      targetVersion: undefined,
    });
    expect(migrateAllFn).not.toHaveBeenCalled();
    expect(stderr()).toContain(
      "Database migrated successfully to latest version",
    );
    expect(process.exitCode).toBe(0);
  });

  it("<db_id> surfaces a plain 500 as a server error (exit 2)", async () => {
    migrateFn.mockRejectedValueOnce(
      new InternalServerError(
        "Failed to migrate database: relation agno_sessions does not exist",
      ),
    );

    await expect(
      run(["databases", "migrate", "agentos-db", "-o", "table"]),
    ).rejects.toThrow("__exit__");

    const out = stderr();
    expect(out).toContain("Server error:");
    expect(out).toContain("relation agno_sessions does not exist");
    expect(process.exitCode).toBe(2);
  });

  it("rejects neither-a-db_id-nor---all client-side", async () => {
    await run(["databases", "migrate", "-o", "table"]);

    expect(migrateFn).not.toHaveBeenCalled();
    expect(migrateAllFn).not.toHaveBeenCalled();
    expect(stderr()).toContain("--all");
    expect(process.exitCode).toBe(1);
  });

  it("rejects a db_id combined with --all client-side", async () => {
    await run(["databases", "migrate", "agentos-db", "--all", "-o", "table"]);

    expect(migrateFn).not.toHaveBeenCalled();
    expect(migrateAllFn).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });
});
