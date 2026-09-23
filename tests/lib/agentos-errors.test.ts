import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  APIError,
  AuthenticationError,
  ConflictError,
  InternalServerError,
  RemoteServerUnavailableError,
} from "@worksofadam/agentos-sdk";
import { handleError } from "../../src/lib/agentos-errors.js";

// Regression: a 503 from AgentOS carries an actionable backend detail (e.g.
// "`croniter` not installed ...") in err.message. handleError must surface it
// rather than masking every 503 as a generic "Server unavailable. Is the
// system running?" — which is doubly misleading because a 503 means the server
// *responded* (a truly-down server surfaces as a connection error instead).

describe("handleError — RemoteServerUnavailableError (503)", () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  const savedExitCode = process.exitCode;

  beforeEach(() => {
    stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = savedExitCode;
  });

  const stderr = () =>
    stderrSpy.mock.calls.map((c) => String(c[0])).join("");

  it("surfaces the backend detail instead of the generic outage message", () => {
    const err = new RemoteServerUnavailableError(
      "`croniter` not installed. Please install it using `pip install agno[scheduler]`",
    );

    expect(() => handleError(err)).toThrow("__exit__");

    const out = stderr();
    expect(out).toContain("Server unavailable:");
    expect(out).toContain("croniter"); // the real, actionable detail is shown
    expect(out).not.toMatch(/Is the instance running/); // not masked
    expect(process.exitCode).toBe(2);
  });

  it("falls back to the 'is it running?' hint when the 503 has no detail", () => {
    const err = new RemoteServerUnavailableError("");

    expect(() => handleError(err)).toThrow("__exit__");

    const out = stderr();
    expect(out).toContain("Is the instance running?");
    expect(process.exitCode).toBe(2);
  });
});

// Connection-error hints must match what the user is targeting: `ixora stack
// status` only diagnoses stack instances, so external/workspace targets get
// their own hint instead of a misleading stack-diagnostics suggestion.
describe("handleError — connection errors branch the hint on instanceKind", () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  const savedExitCode = process.exitCode;

  beforeEach(() => {
    stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = savedExitCode;
  });

  const stderr = () =>
    stderrSpy.mock.calls.map((c) => String(c[0])).join("");

  const connRefused = () => {
    const err = new Error("connect ECONNREFUSED 127.0.0.1:8001");
    (err as NodeJS.ErrnoException).code = "ECONNREFUSED";
    return err;
  };

  it("suggests `ixora stack status` for a stack instance", () => {
    expect(() =>
      handleError(connRefused(), {
        url: "http://localhost:18000",
        instanceKind: "stack",
      }),
    ).toThrow("__exit__");
    const out = stderr();
    expect(out).toContain("is the instance running?");
    expect(out).toContain("ixora stack status");
    expect(process.exitCode).toBe(2);
  });

  it("does not suggest `ixora stack status` for an external instance", () => {
    expect(() =>
      handleError(connRefused(), {
        url: "http://localhost:8001",
        instanceKind: "external",
      }),
    ).toThrow("__exit__");
    const out = stderr();
    expect(out).not.toContain("ixora stack status");
    expect(out).toContain("external");
    expect(out).toContain("curl http://localhost:8001/health");
    expect(process.exitCode).toBe(2);
  });

  it("points workspace instances at `ixora workspace up`", () => {
    expect(() =>
      handleError(connRefused(), {
        url: "http://localhost:8000",
        instanceKind: "workspace",
      }),
    ).toThrow("__exit__");
    const out = stderr();
    expect(out).not.toContain("ixora stack status");
    expect(out).toContain("ixora workspace up");
    expect(process.exitCode).toBe(2);
  });

  it("keeps the curl hint for a --url override regardless of kind", () => {
    expect(() =>
      handleError(connRefused(), {
        url: "http://example.com:9999",
        viaOverrideUrl: true,
      }),
    ).toThrow("__exit__");
    const out = stderr();
    expect(out).not.toContain("ixora stack status");
    expect(out).toContain("curl http://example.com:9999/health");
    expect(process.exitCode).toBe(2);
  });
});

// agno >= 3.0 validates table schemas on first read and raises
// MigrationRequiredError — a 500 whose detail points at
// `POST /databases/all/migrate` when the route wraps it (`GET /metrics`), or
// whose body carries error_id "migration_required_error" when it escapes the
// route and the server's handlers emit agno's error identity (ixora:
// ibmi-agi/ixora#244; older images answer a plain-text `Internal Server Error`
// instead). Classifying it as a generic "Server error ... ixora stack status"
// neither explains nor fixes anything; the CLI must point at
// `ixora databases migrate --all` instead. Its non-migratable sibling
// schema_mismatch_error must stay generic.
describe("handleError — migration_required_error (agno 3.0 stale schema)", () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  const savedExitCode = process.exitCode;

  beforeEach(() => {
    stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = savedExitCode;
  });

  const stderr = () =>
    stderrSpy.mock.calls.map((c) => String(c[0])).join("");

  // agno.db.utils.table_schema_mismatch_error, migratable branch
  const MIGRATION_DETAIL =
    "Table agno_metrics has an invalid schema: it does not match what this version of Agno " +
    "expects (see the warning or error logged above for details). " +
    "If this database was created by an older version of Agno, apply the pending " +
    "migrations with `asyncio.run(MigrationManager(db).up())` (import it from " +
    "`agno.db.migrations.manager`; await the call directly in async code), or via the " +
    "AgentOS endpoint `POST /databases/all/migrate`.";

  // agno.db.utils.table_schema_mismatch_error, non-migratable branch
  const MISMATCH_DETAIL =
    "Table custom_table has an invalid schema: it does not match what this version of Agno " +
    "expects (see the warning or error logged above for details). " +
    "No Agno migration covers this table, so it was likely created or modified outside " +
    "Agno. Compare it against the expected schema and repair it, or move Agno to a new " +
    "table name so the table is recreated.";

  it("recognises agno's detail text and points at `ixora databases migrate --all`", () => {
    const err = new InternalServerError(MIGRATION_DETAIL);

    expect(() => handleError(err)).toThrow("__exit__");

    const out = stderr();
    expect(out).toContain("Database schema is behind this AgentOS version");
    expect(out).toContain("agno_metrics");
    expect(out).toContain("ixora databases migrate --all");
    expect(out).not.toContain("ixora stack status");
    expect(out).not.toContain("MigrationManager"); // no Python advice leaks
    expect(process.exitCode).toBe(2);
  });

  it("recognises error_id migration_required_error even with a generic message", () => {
    const err = new InternalServerError(
      "Internal server error (MigrationRequiredError)",
      undefined,
      undefined,
      { errorId: "migration_required_error", errorType: "migration_required_error" },
    );

    expect(() => handleError(err)).toThrow("__exit__");

    const out = stderr();
    expect(out).toContain("Database schema is behind this AgentOS version");
    expect(out).toContain("ixora databases migrate --all");
    expect(out).not.toContain("ixora stack status");
    expect(process.exitCode).toBe(2);
  });

  it("leaves the plain-text 500 of an image without ixora#244 on the generic path", () => {
    // An escaped MigrationRequiredError on an API whose handlers do not emit
    // agno's error identity: Starlette's default body, no error_id, no detail
    // — nothing the CLI can key on, so it must not guess.
    const err = new InternalServerError("Internal Server Error");

    expect(() => handleError(err)).toThrow("__exit__");

    const out = stderr();
    expect(out).toContain("Server error: Internal Server Error");
    expect(out).toContain("ixora stack status");
    expect(out).not.toContain("ixora databases migrate");
    expect(process.exitCode).toBe(2);
  });

  it("leaves schema_mismatch_error (no migration covers it) on the generic path", () => {
    const err = new InternalServerError(MISMATCH_DETAIL, undefined, undefined, {
      errorId: "schema_mismatch_error",
      errorType: "schema_mismatch_error",
    });

    expect(() => handleError(err)).toThrow("__exit__");

    const out = stderr();
    expect(out).toContain("Server error:");
    expect(out).toContain("ixora stack status");
    expect(out).not.toContain("ixora databases migrate");
    expect(process.exitCode).toBe(2);
  });
});

// Token auth is the default on every instance: a 401 points at the access
// token. The run guard's and the definition guard's 409s print the server's
// message, which names the command to run, without an HTTP prefix.
describe("handleError — auth and the instance's guards", () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  const savedExitCode = process.exitCode;

  beforeEach(() => {
    stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = savedExitCode;
  });

  const stderr = () =>
    stderrSpy.mock.calls.map((c) => String(c[0])).join("");

  it("a 401 points at the instance's access token", () => {
    expect(() => handleError(new AuthenticationError("Invalid token"))).toThrow("__exit__");

    const out = stderr();
    expect(out).toContain("SYSTEM_<ID>_AGENTOS_KEY");
    expect(out).toContain("ixora tokens create");
    expect(out).not.toContain("unauth");
    expect(process.exitCode).toBe(1);
  });

  it("a 403 for an admin route points at whoami", () => {
    const err = new APIError(403, "Admin role required");

    expect(() => handleError(err)).toThrow("__exit__");

    expect(stderr()).toContain("requires an admin token");
    expect(stderr()).toContain("ixora whoami");
    expect(process.exitCode).toBe(1);
  });

  it("profile_unbound prints the server's bind command as is", () => {
    const detail =
      "order-holds is not runnable: 1 profile unbound (release). Run: ixora agents bind order-holds release=<connection>";
    const err = new ConflictError(detail, undefined, undefined, { errorId: "profile_unbound" });

    expect(() => handleError(err)).toThrow("__exit__");

    expect(stderr()).toContain(`Error: ${detail}\n`);
    expect(stderr()).not.toContain("API error");
    expect(process.exitCode).toBe(1);
  });

  it("definition_managed prints the definition guard's message as is", () => {
    const detail = "'order-holds' is defined by a manifest; change it with ixora agents apply.";
    const err = new ConflictError(detail, undefined, undefined, { errorId: "definition_managed" });

    expect(() => handleError(err)).toThrow("__exit__");

    expect(stderr()).toBe(`Error: ${detail}\n`);
    expect(process.exitCode).toBe(1);
  });

  it("any other refusal with an error_id prints its detail as is", () => {
    // e.g. `connections check` on a stored password that no longer decrypts.
    const detail = "The stored password of adam@acmedev cannot be decrypted.";
    const err = new ConflictError(detail, undefined, undefined, { errorId: "credential_unreadable" });

    expect(() => handleError(err)).toThrow("__exit__");

    expect(stderr()).toBe(`Error: ${detail}\n`);
    expect(process.exitCode).toBe(1);
  });

  it("a 4xx without an error_id keeps the API error prefix", () => {
    expect(() => handleError(new ConflictError("Skill 'x' is referenced"))).toThrow("__exit__");

    expect(stderr()).toBe("Error: API error (409): Skill 'x' is referenced\n");
    expect(process.exitCode).toBe(1);
  });
});
