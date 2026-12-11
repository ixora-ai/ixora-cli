import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  APIError,
  AuthenticationError,
  BadRequestError,
  ConflictError,
  InternalServerError,
  NotFoundError,
  RateLimitError,
  RemoteServerUnavailableError,
  UnprocessableEntityError,
} from "@ibm/agentos-sdk";
import { AuthRequestError } from "../../src/lib/agentos-auth.js";
import {
  continueErrorContext,
  describeError,
  describeSourceRefusal,
  handleError,
  sanitizeServerMessage,
} from "../../src/lib/agentos-errors.js";
import { CLI_NAME } from "../../src/lib/constants.js";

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

// Connection-error hints match what the user is targeting: a local instance
// (run from the release compose file) or a remote one, by the URL host.
describe("handleError — connection errors branch the hint on the instance location", () => {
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

  it("asks whether a local instance is running, for Docker and Podman alike", () => {
    expect(() =>
      handleError(connRefused(), { url: "http://localhost:8000" }),
    ).toThrow("__exit__");
    const out = stderr();
    expect(out).toContain("is the local instance running?");
    expect(out).toContain("docker compose ps");
    expect(out).toContain("podman compose ps");
    expect(process.exitCode).toBe(2);
  });

  it("points a remote instance at a reachability check", () => {
    expect(() =>
      handleError(connRefused(), { url: "https://ixora.example.com" }),
    ).toThrow("__exit__");
    const out = stderr();
    expect(out).not.toContain("compose ps");
    expect(out).toContain("curl https://ixora.example.com/health");
    expect(process.exitCode).toBe(2);
  });

  it("keeps the curl hint for a --url override", () => {
    expect(() =>
      handleError(connRefused(), {
        url: "http://example.com:9999",
        viaOverrideUrl: true,
      }),
    ).toThrow("__exit__");
    const out = stderr();
    expect(out).toContain("curl http://example.com:9999/health");
    expect(process.exitCode).toBe(2);
  });
});

// agno >= 3.0 validates table schemas on first read and raises
// MigrationRequiredError — a 500 whose detail points at
// `POST /databases/all/migrate` when the route wraps it (`GET /metrics`), or
// whose body carries error_id "migration_required_error" when it escapes the
// route and the server's handlers emit agno's error identity (ixora:
// ixora-ai/ixora#244; older images answer a plain-text `Internal Server Error`
// instead). Classifying it as a generic "Server error ... ixora status"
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
    expect(out).not.toContain(`${CLI_NAME} status`);
    expect(out).not.toContain("MigrationManager"); // no Python advice leaks
    expect(process.exitCode).toBe(2);
  });

  it("names the table of a Company table agno 3.3 renamed", () => {
    // agno.os.routers.company.schema.MIGRATION_REQUIRED_RESPONSE
    const err = new InternalServerError(
      "Table agno_company_products was written by an older version of Agno and must be " +
        "renamed to agno_company_goals. Apply the pending migrations.",
      undefined,
      undefined,
      { errorId: "migration_required_error", errorType: "migration_required_error" },
    );

    expect(() => handleError(err)).toThrow("__exit__");

    const out = stderr();
    expect(out).toContain("Database schema is behind this AgentOS version (table agno_company_products)");
    expect(out).toContain("ixora databases migrate --all");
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
    expect(out).not.toContain(`${CLI_NAME} status`);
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
    expect(out).toContain(`${CLI_NAME} status`);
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
    expect(out).toContain(`${CLI_NAME} status`);
    expect(out).not.toContain("ixora databases migrate");
    expect(process.exitCode).toBe(2);
  });
});

// Auth refusals print as the server words them with the status and id; agno's
// {detail}-only 401/403 print verbatim with the status. The run guard's and the
// definition guard's 409s print the server's message, which names the command
// to run, without an HTTP prefix.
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

  it.each([
    [new AuthenticationError("Token has expired"), "Token has expired (401)"],
    [
      new AuthenticationError("Invalid or expired service account token"),
      "Invalid or expired service account token (401)",
    ],
    [
      new APIError(403, "Insufficient permissions. Required scope(s): registry:read"),
      "Insufficient permissions. Required scope(s): registry:read (403)",
    ],
  ])("prints agno's {detail}-only refusal verbatim with its status", (err, line) => {
    expect(() => handleError(err)).toThrow("__exit__");
    expect(stderr()).toBe(`Error: ${line}\n`);
    expect(process.exitCode).toBe(1);
  });

  it.each([
    [403, "insufficient_scope", "Insufficient permissions. Required scope(s): users:write", "(403)"],
    [409, "last_admin", "alice is the last active admin. Promote another user first.", "(409 last_admin)"],
    [
      409,
      "service_account_name_taken",
      "The name 'ci' belongs to another user's service account. Choose another name.",
      "(409 service_account_name_taken)",
    ],
    [401, "service_account_owner_disabled", "The account's owner is disabled.", "(401 service_account_owner_disabled)"],
  ])("prints an auth refusal (%i %s) with its status and id", (status, errorId, detail, suffix) => {
    const err = new APIError(status, detail, undefined, undefined, { errorId });
    expect(() => handleError(err)).toThrow("__exit__");
    expect(stderr()).toBe(`Error: ${detail} ${suffix}\n`);
    expect(process.exitCode).toBe(1);
  });

  it.each([
    [404, "role_not_found", "No role 'nope'. List roles with `ixora roles list`."],
    [409, "role_exists", "Role 'ops' exists. Change it with `ixora roles edit ops`."],
    [400, "invalid_role_name", "Invalid role name 'Ops': 1-32 characters of a-z, 0-9, '_' and '-', starting with a letter."],
    [400, "invalid_scope", "Unknown scope(s): agnets:run. List the scopes with `ixora roles scopes`."],
    [400, "scope_reserved", "users:write belong to the admin role only."],
    [409, "role_locked", "The admin role is locked: it always holds agent_os:admin."],
    [409, "role_default", "'member' is the default role for invites."],
    [409, "role_in_use", "Role 'ops' is held by 2 user(s) and 1 service account(s)."],
    [409, "role_not_builtin", "Only the built-in roles admin and member can be reset."],
    [400, "role_required", "No default role is set. Pass a role."],
    [403, "role_exceeds_owner", "Role 'ops' grants scopes devuser's role does not: sessions:delete."],
  ])("prints a role refusal (%i %s) with its status and id", (status, errorId, detail) => {
    const err = new APIError(status, detail, undefined, undefined, { errorId });
    expect(() => handleError(err)).toThrow("__exit__");
    expect(stderr()).toBe(`Error: ${detail} (${status} ${errorId})\n`);
    expect(process.exitCode).toBe(1);
  });

  it.each([
    [400, "privileged_scopes", "Role 'member' grants privileged scope(s): agents:delete. Pass allow_privileged (`--allow-privileged`)."],
    [409, "service_account_exists", "An active service account named 'ci' exists. Rotate it with `ixora sa rotate ci`, or revoke it first."],
    [404, "service_account_not_found", "No active service account 'ci' of yours. Run `ixora sa list`."],
    [403, "service_account_lifetime", "A member's service account must expire within 90 days."],
    [403, "service_account_mint_moved", "Mint service accounts with a role: POST /auth/service-accounts (`ixora sa create <name> --role <role>`)."],
    [401, "service_account_exceeds_role", "Service account 'ci' holds scopes its owner's role or its own role no longer grants."],
    [403, "schedule_owner_denied", "Schedule owner 'devuser' no longer holds agents:run for POST /agents/x/runs."],
    [403, "authz_read_only", "agno's /authz API is read-only here. Change roles with `ixora roles`."],
    [403, "no_role", "`devuser` holds no role. An admin sets one: `ixora users role devuser <role>`."],
  ])("prints a service-account or role-plane refusal (%i %s) with its status and id", (status, errorId, detail) => {
    const err = new APIError(status, detail, undefined, undefined, { errorId });
    expect(() => handleError(err)).toThrow("__exit__");
    expect(stderr()).toBe(`Error: ${detail} (${status} ${errorId})\n`);
    expect(process.exitCode).toBe(1);
  });

  it("service_account_exceeds_owner is no longer an auth id: its detail prints bare", () => {
    const detail = "Service account 'ci' holds scopes its owner no longer has.";
    const err = new APIError(401, detail, undefined, undefined, { errorId: "service_account_exceeds_owner" });
    expect(describeError(err).message).toBe(detail);
  });

  it("session_revoked names the instance and the sign-in command", () => {
    const err = new AuthenticationError("Session revoked", undefined, undefined, {
      errorId: "session_revoked",
    });
    expect(() => handleError(err, { instanceId: "prod" })).toThrow("__exit__");
    expect(stderr()).toBe(
      "Error: Your sign-in on prod was revoked. Sign in again with `ixora login -i prod`. (401 session_revoked)\n",
    );
  });

  it("invalid_code passes the server's message through", () => {
    const err = new AuthRequestError(400, "invalid_code", "Invalid code", {});
    expect(() => handleError(err)).toThrow("__exit__");
    expect(stderr()).toBe(
      "Error: Invalid code (400 invalid_code)\n",
    );
  });

  it("authentication_required points at ixora login", () => {
    const err = new AuthenticationError("Authentication required.", undefined, undefined, {
      errorId: "authentication_required",
    });
    expect(() => handleError(err, { instanceId: "prod" })).toThrow("__exit__");
    expect(stderr()).toContain("Sign in with `ixora login -i prod`");
    expect(stderr()).toContain("(401 authentication_required)");
  });

  it("agno's missing-credential 401 points at ixora login", () => {
    const err = new AuthenticationError("Authorization header missing");
    expect(() => handleError(err, { instanceId: "prod" })).toThrow("__exit__");
    expect(stderr()).toBe(
      "Error: Authorization header missing. Sign in with `ixora login -i prod`, or pass a service-account token with --key-stdin or IXORA_KEY. (401)\n",
    );
    expect(process.exitCode).toBe(1);
  });

  it("a 401 with a non-auth error_id prints the server's detail, not a sign-in hint", () => {
    const detail = "Invalid API key for the model provider";
    const err = new AuthenticationError(detail, undefined, undefined, {
      errorId: "model_authentication_error",
    });
    expect(() => handleError(err, { instanceId: "prod" })).toThrow("__exit__");
    expect(stderr()).toBe(`Error: ${detail}\n`);
  });

  it("a 403 with another error_id prints the server's detail bare", () => {
    const detail = "Only the agent's owner or an admin can change its default model.";
    const err = new APIError(403, detail, undefined, undefined, { errorId: "not_agent_owner" });
    expect(() => handleError(err)).toThrow("__exit__");
    expect(stderr()).toBe(`Error: ${detail}\n`);
  });

  it.each([
    [
      "tool_needs_approval",
      "Tool run_cl pauses for approval; :call runs no tool that asks first.",
      "This tool pauses for approval. Run it through the agent: ixora agents run <agent> '<message>'",
    ],
    [
      "source_connection_gone",
      "Agent order-holds: source system's connection was removed.",
      "Apply the agent's manifest again and name a connection: ixora agents apply <manifest> --connection <source>=<name>",
    ],
  ])("%s prints the server's detail and the fix", (errorId, detail, hint) => {
    const err = new ConflictError(detail, undefined, undefined, { errorId });

    expect(() => handleError(err)).toThrow("__exit__");

    expect(stderr()).toBe(`Error: ${detail}\n  ${hint}\n`);
    expect(stderr()).not.toMatch(/agents bind|connections default/);
    expect(process.exitCode).toBe(1);
  });

  // The server's sentence already says what to do, so these print it alone.
  it.each([
    [
      403,
      "override_not_allowed",
      "Agent order-holds does not allow its connections to be overridden (its manifest does not set allow_override: true).",
    ],
    [
      403,
      "override_people_only",
      "Only a signed-in person can run an agent on other connections: not a service account, a schedule or a chat interface.",
    ],
    // A cloud-identity source type, at manifest level and at connection level.
    [
      403,
      "source_admin_only",
      "sources.gcp: only an admin may declare a bigquery source. This type signs in as the instance's own cloud identity, not as a login the source names.",
    ],
    [
      403,
      "source_admin_only",
      "Connection 'warehouse' is a bigquery source: only an admin adds, changes, checks or explores one, because it signs in as the instance's own cloud identity.",
    ],
    [
      403,
      "run_owner_required",
      "This run has no owner: a schedule or task must belong to a user or service account to run an agent or team.",
    ],
  ])("%i %s prints the server's detail alone", (status, errorId, detail) => {
    const err = new APIError(status, detail, undefined, undefined, { errorId });

    expect(() => handleError(err, { resource: "Agent", identifier: "order-holds" })).toThrow("__exit__");

    expect(stderr()).toBe(`Error: ${detail}\n`);
    expect(process.exitCode).toBe(1);
  });

  // `agents run --connection` (ixora-tb phase 2, S5): the hint texts are PLAN.md 7.4's.
  it.each([
    [
      400,
      "override_type_mismatch",
      "Source shop of agent order-holds is a postgres source and connection my_support is a mysql connection.",
      "See the agent's sources and their types: ixora agents sources order-holds",
    ],
    [
      400,
      "override_unknown_source",
      "Agent order-holds has no source 'nope'. Its sources: shop, shop_rw.",
      "See the agent's sources and their types: ixora agents sources order-holds",
    ],
    [
      409,
      "override_personal_toolkit",
      "Agent order-holds uses the personal toolkit github, so its connections cannot be overridden.",
      "Override is off while the agent uses a personal toolkit",
    ],
    [
      409,
      "override_connection_gone",
      "Run r1 of agent order-holds was started on a connection that is gone.",
      "The connection this run was started on is gone. Start the run again",
    ],
  ])("%i %s prints the server's detail and the fix", (status, errorId, detail, hint) => {
    const err = new APIError(status, detail, undefined, undefined, { errorId });

    expect(() => handleError(err, { resource: "Agent", identifier: "order-holds" })).toThrow("__exit__");

    expect(stderr()).toBe(`Error: ${detail}\n  ${hint}\n`);
    expect(process.exitCode).toBe(1);
  });

  it.each([
    "Every one of the 24 Toolbox processes is busy. Try again in a few seconds.",
    "Every one of the 16 call slots of the Toolbox process of postgres-sales is busy; nothing ran. Try again in a few seconds.",
  ])("503 toolbox_at_capacity prints the server's sentence alone, exit 2: %s", (detail) => {
    const err = new APIError(503, detail, undefined, undefined, { errorId: "toolbox_at_capacity" });

    expect(() => handleError(err, { resource: "Agent", identifier: "postgres-sales" })).toThrow("__exit__");

    expect(stderr()).toBe(`Error: ${detail}\n`);
    expect(process.exitCode).toBe(2);
  });

  it("400 explore_ibmi_only names the connection it is given, else a placeholder", () => {
    const err = new APIError(400, "explore describe runs on an ibmi connection only", undefined, undefined, {
      errorId: "explore_ibmi_only",
    });
    expect(describeSourceRefusal(err, "shop_ro")?.message).toBe(
      "explore describe runs on an ibmi connection only\n  Where this connection's type has execute_sql, use: ixora explore -c shop_ro sql '<statement>'",
    );
    expect(describeSourceRefusal(err)?.message).toContain("ixora explore -c <connection> sql '<statement>'");
  });

  it("400 override_not_supported prints the server's detail bare, not as an invalid request", () => {
    const detail = "A continue takes no connections: a paused run continues on the connections it paused on.";
    const err = new BadRequestError(detail, undefined, undefined, { errorId: "override_not_supported" });

    expect(() => handleError(err, { resource: "Agent", identifier: "order-holds" })).toThrow("__exit__");

    expect(stderr()).toBe(`Error: ${detail}\n`);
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
    const detail = "The stored password of alice@acmedev cannot be decrypted.";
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

// Every 4xx/5xx body the CLI prints goes through one formatter: a JSON body is
// reduced to its detail (validation items to field and message, never the
// echoed `input` or `ctx`), and control characters are removed.
describe("sanitizeServerMessage and the error paths that use it", () => {
  const PASSWORD = "correct-horse-battery-staple";
  const validationBody = JSON.stringify({
    detail: [
      { loc: ["body", "password"], msg: "String too long", input: PASSWORD, ctx: { value: PASSWORD } },
    ],
  });

  it("keeps only field and message of a validation list", () => {
    expect(sanitizeServerMessage(validationBody)).toBe("password: String too long");
  });

  it("drops a JSON body without a detail and keeps long text whole", () => {
    expect(sanitizeServerMessage(JSON.stringify({ input: PASSWORD }))).toBe("(the response had no detail)");
    const sentence = `${"The source changed. ".repeat(30)}Run ixora teams apply.`;
    expect(sanitizeServerMessage(JSON.stringify({ detail: sentence }))).toBe(sentence);
  });

  it("removes control characters but keeps tab and newline", () => {
    expect(sanitizeServerMessage("a\u001b[31mred\u0007\u009b b\tc\nd")).toBe("a[31mred b\tc\nd");
    expect(sanitizeServerMessage(JSON.stringify({ detail: "x\u001b]0;title\u0007y" }))).toBe("x]0;titley");
  });

  it.each([
    ["422", new UnprocessableEntityError(validationBody)],
    ["400", new BadRequestError(validationBody)],
    ["500", new InternalServerError(validationBody)],
    ["418", new APIError(418, validationBody)],
  ])("a %s never prints the echoed input", (_what, err) => {
    const { message } = describeError(err);
    expect(message).not.toContain(PASSWORD);
    expect(message).toContain("password");
  });
});

// A continue on a run the caller cannot see (another user's run, or a wrong
// run or session id) answers 404 "No runs found for run ID <id>". It must
// name the run and the owner rule, not report the agent as missing.
describe("continueErrorContext", () => {
  const ctx = (err: unknown) =>
    continueErrorContext(err, "Agent", "ibmi-agent", "ixora agents list", "run-1");

  it("names the run, keeps the server's words and states the owner rule", () => {
    const err = new NotFoundError("No runs found for run ID run-1");
    const { message, exitCode } = describeError(err, ctx(err));
    expect(message).toContain("Run 'run-1' not found.");
    expect(message).toContain("No runs found for run ID run-1");
    expect(message).toContain("Only the user a run belongs to can continue it");
    expect(message).not.toContain("Agent 'ibmi-agent'");
    expect(exitCode).toBe(1);
  });

  it("still reports a missing agent as the agent", () => {
    const err = new NotFoundError("Agent not found");
    const { message } = describeError(err, ctx(err));
    expect(message).toBe(
      "Agent 'ibmi-agent' not found. Run `ixora agents list` to see available IDs.",
    );
  });
});

describe("describeError — 429", () => {
  it("keeps the message of a 429 that carries an error_id (run_continue_limit)", () => {
    const detail =
      "You are continuing 8 runs at once, the most one person can. Retry when one of them finishes: nothing of this run was continued.";
    const err = new RateLimitError(detail, undefined, undefined, { errorId: "run_continue_limit" });
    expect(describeError(err)).toEqual({ message: `${detail} (429 run_continue_limit)`, exitCode: 2 });
  });

  it("keeps the generic text for a 429 without an error_id", () => {
    const err = new RateLimitError("Too Many Requests");
    expect(describeError(err)).toEqual({ message: "Rate limited. Wait and retry.", exitCode: 2 });
  });
});

// agent_needs_conversion carries the apply hint.
describe("describeError — agent_needs_conversion", () => {
  it("409 agent_needs_conversion adds the apply hint", () => {
    expect(
      describeError(new APIError(409, "refused", undefined, undefined, { errorId: "agent_needs_conversion" })),
    ).toEqual({
      message:
        "refused\n  Write the agent as an ixora/v3 manifest with a sources: block and apply it: ixora agents apply <manifest>",
      exitCode: 1,
    });
  });
});

// A stored team's run, continue or apply when the caller may not run a
// member: the server's sentence names the member and the scope, and the hint
// says how an admin grants that scope.
describe("describeError — 403 member_run_denied", () => {
  const hint = (scope: string) =>
    `  Ask an admin for a role that holds ${scope}: ixora roles edit <role> --add ${scope}`;

  it.each([
    "Team shop-team runs agent sales-analyst, which you may not run: running the team needs agents:sales-analyst:run as well as the team's run scope.",
    "Team shop-team names agent sales-analyst, which you may not run: a team's members need agents:sales-analyst:run, as its runs do.",
  ])("prints the server's sentence bare with the scope hint: %s", (detail) => {
    const err = new APIError(403, detail, undefined, undefined, { errorId: "member_run_denied" });
    expect(describeError(err, { resource: "Team", identifier: "shop-team" })).toEqual({
      message: `${detail}\n${hint("agents:sales-analyst:run")}`,
      exitCode: 1,
    });
  });

  it("prints no hint when the sentence names no scope", () => {
    const err = new APIError(403, "refused", undefined, undefined, { errorId: "member_run_denied" });
    expect(describeError(err)).toEqual({ message: "refused", exitCode: 1 });
  });
});
