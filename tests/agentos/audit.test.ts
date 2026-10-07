import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `ixora audit` reads agno's two audit trails through client.request: the
// change trail (`/authz/audit`) and the decision trail (`/authz/decisions`).
// These tests cover the single request each run makes, the option checks, the
// client-side `--since` cut and its "More rows" footer, the CHANGE and TOKEN
// columns, JSON output, and the admin-only and not-available refusals.

const requestFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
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

const { APIError } = await import("@worksofadam/agentos-sdk");
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");

const BASE = ["--url", "http://test"];
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

/** The clock the tests run at. */
const NOW = new Date("2026-10-01T12:00:00Z");
const nowSec = NOW.getTime() / 1000;
const ago = (seconds: number) => nowSec - seconds;
const HOUR = 3600;
const DAY = 86_400;

const allow = (scope: string) => ({ scope, effect: "allow" });

const META = { page: 1, limit: 20, total_pages: 3, total_count: 50, search_time_ms: 1.2 };

const CHANGES = [
  { created_at: ago(120), actor: "admin", action: "user.assigned", target: "devuser", before: ["role:member"], after: ["role:ops"] },
  { created_at: ago(HOUR), actor: "admin", action: "user.assigned", target: "newhire", before: [], after: ["role:member"] },
  { created_at: ago(2 * HOUR), actor: "admin", action: "user.unassigned", target: "olduser", before: ["role:ops"], after: [] },
  { created_at: ago(3 * HOUR), actor: "devuser", action: "service_account.assigned", target: "sa:ci-nightly", before: [], after: ["role:ops"] },
  {
    created_at: ago(4 * HOUR),
    actor: "admin",
    action: "role.set_scopes",
    target: "role:ops",
    before: [allow("agents:read"), allow("vault:read")],
    after: [allow("agents:read"), allow("agents:run")],
  },
  {
    created_at: ago(5 * HOUR),
    actor: "boot",
    action: "role.set_scopes",
    target: "role:member",
    before: [],
    after: [allow("agents:read"), allow("agents:run"), allow("sessions:read")],
  },
  {
    created_at: ago(6 * HOUR),
    actor: "admin",
    action: "role.set_scopes",
    target: "role:wide",
    before: [allow("agents:read")],
    after: ["agents:read", "agents:run", "teams:run", "workflows:run", "sessions:read", "memories:read", "knowledge:read"].map(allow),
  },
  {
    created_at: ago(7 * HOUR),
    actor: "admin",
    action: "role.updated",
    target: "role:ops",
    before: ["ops · Runs agents"],
    after: ["ops · Runs agents on IBM i · default"],
  },
  { created_at: ago(8 * HOUR), actor: "admin", action: "role.removed", target: "role:old", before: ["agents:read", "agents:run"], after: null },
];

const JWT_REF = "3f0c2b1e-8a4d-4c7e-9b1f-2d6e0a7c5b90.a1b2c3d4e5f6";

const DECISIONS = [
  {
    created_at: ago(15),
    actor: "devuser",
    action: "access.allowed",
    target: "GET /connections",
    metadata: { required: ["connections:read"], token: JWT_REF, scopes: null },
  },
  {
    created_at: ago(30),
    actor: "devuser",
    action: "access.denied",
    target: "GET /secrets (insufficient_scope)",
    metadata: { required: ["secrets:read", "secrets:write"], token: JWT_REF, scopes: [] },
  },
  {
    created_at: ago(HOUR),
    actor: "sa:ci-nightly",
    action: "access.denied",
    target: "GET /agents",
    metadata: { required: [], token: "deadbeef0123", scopes: ["sessions:read"] },
  },
  { created_at: ago(2 * HOUR), actor: null, action: "access.allowed", target: "GET /health", metadata: null },
];

const refusal = (status: number, detail: string, errorId?: string) =>
  new APIError(status, detail, undefined, undefined, errorId ? { errorId } : undefined);

describe("audit commands", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  const stdout = () => strip(outSpy.mock.calls.map((c) => String(c[0])).join(""));
  const stderr = () => strip(errSpy.mock.calls.map((c) => String(c[0])).join(""));
  /** Table rows as their cells, split where two or more spaces separate columns. */
  const rows = () =>
    stdout()
      .split("\n")
      .filter((l) => l.trim() && !/^\s*─+\s*$/.test(l))
      .map((l) => l.trim().split(/\s{2,}/));

  async function run(...args: string[]): Promise<void> {
    const program = createProgram();
    program.exitOverride();
    try {
      await program.parseAsync(["node", "ixora", ...args, ...BASE]);
    } catch (err) {
      if (!(err instanceof Error && err.message === "__exit__")) throw err;
    }
  }

  const page = (data: unknown[], meta: Record<string, unknown> = META) => ({ data, meta });

  beforeEach(() => {
    vi.clearAllMocks();
    requestFn.mockReset();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    vi.setSystemTime(NOW);
    outSpy = vi.spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    errSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  describe("requests", () => {
    it("audit and audit changes make the same one request: newest first, 20 rows, page 1", async () => {
      requestFn.mockResolvedValue(page(CHANGES));

      await run("audit", "-o", "table");
      await run("audit", "changes", "-o", "table");

      const path = "/authz/audit?limit=20&page=1&sort_by=created_at&sort_order=desc";
      expect(requestFn.mock.calls).toEqual([
        ["GET", path],
        ["GET", path],
      ]);
    });

    it("audit decisions reads the decision trail", async () => {
      requestFn.mockResolvedValue(page(DECISIONS));

      await run("audit", "decisions", "-o", "table");

      expect(requestFn.mock.calls).toEqual([
        ["GET", "/authz/decisions?limit=20&page=1&sort_by=created_at&sort_order=desc"],
      ]);
    });

    it.each([
      ["changes", "audit"],
      ["decisions", "decisions"],
    ])("%s: --limit, --page and --search map to the query of one request", async (sub, route) => {
      requestFn.mockResolvedValue(page([]));

      await run("audit", sub, "--limit", "50", "--page", "2", "--search", "access.denied", "-o", "table");

      expect(requestFn.mock.calls).toEqual([
        ["GET", `/authz/${route}?limit=50&page=2&sort_by=created_at&sort_order=desc&search=access.denied`],
      ]);
    });

    it("the options work on the default subcommand without naming it", async () => {
      requestFn.mockResolvedValue(page([]));

      await run("audit", "--limit", "5", "--search", "devuser", "-o", "table");

      expect(requestFn).toHaveBeenCalledWith(
        "GET",
        "/authz/audit?limit=5&page=1&sort_by=created_at&sort_order=desc&search=devuser",
      );
    });

    it("sends a search with spaces and % as an encoded query value", async () => {
      requestFn.mockResolvedValue(page([]));

      await run("audit", "--search", "100% of_it", "-o", "table");

      const path = requestFn.mock.calls[0]?.[1] as string;
      expect(new URL(`http://x${path}`).searchParams.get("search")).toBe("100% of_it");
    });

    it.each([
      [["--limit", "0"], "--limit <n>"],
      [["--limit", "1001"], "--limit <n>"],
      [["--limit", "ten"], "--limit <n>"],
      [["--page", "0"], "--page <n>"],
      [["--search", "x".repeat(201)], "--search <text>"],
      [["--since", "12"], "--since <when>"],
      [["--since", "yesterday"], "--since <when>"],
      [["--since", "2026-13-45"], "--since <when>"],
    ])("%j is refused before any request", async (flags, option) => {
      await run("audit", ...flags);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain(`Error: option '${option}' argument`);
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it("accepts the most rows a page may hold", async () => {
      requestFn.mockResolvedValue(page([]));

      await run("audit", "--limit", "1000", "-o", "table");

      expect(requestFn).toHaveBeenCalledWith("GET", expect.stringContaining("limit=1000&"));
    });
  });

  describe("--since", () => {
    it.each([
      ["30m", 1],
      ["90m", 2],
      ["2h", 3],
      ["7d", 4],
    ])("%s drops rows older than the cutoff from the page", async (since, kept) => {
      requestFn.mockResolvedValue(
        page([
          { ...DECISIONS[0], created_at: ago(60) },
          { ...DECISIONS[1], created_at: ago(HOUR) },
          { ...DECISIONS[2], created_at: ago(2 * HOUR - 60) },
          { ...DECISIONS[3], created_at: ago(3 * DAY) },
        ]),
      );

      await run("audit", "decisions", "--since", since, "-o", "json");

      expect(JSON.parse(stdout()).data).toHaveLength(kept);
    });

    it("takes an ISO date or time, in UTC when it names no zone offset", async () => {
      const day = Date.UTC(2026, 9, 1) / 1000;
      requestFn.mockResolvedValue(
        page([
          { ...CHANGES[0], created_at: day + 3600 },
          { ...CHANGES[1], created_at: day - 3600 },
        ]),
      );

      await run("audit", "--since", "2026-10-01", "-o", "json");
      expect(JSON.parse(stdout()).data.map((r: { target: string }) => r.target)).toEqual(["devuser"]);

      outSpy.mockClear();
      await run("audit", "--since", "2026-09-30T23:00:00Z", "-o", "json");
      expect(JSON.parse(stdout()).data.map((r: { target: string }) => r.target)).toEqual(["devuser", "newhire"]);
    });

    it("still makes one request, and keeps the server's meta in JSON", async () => {
      requestFn.mockResolvedValue(page([{ ...CHANGES[0], created_at: ago(60) }, { ...CHANGES[1], created_at: ago(DAY) }]));

      await run("audit", "--since", "1h", "-o", "json");

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(stdout())).toEqual({ data: [{ ...CHANGES[0], created_at: ago(60) }], meta: META });
    });

    it("points to the next page when every row is newer and more pages exist", async () => {
      requestFn.mockResolvedValue(page(CHANGES.slice(0, 2)));

      await run("audit", "--since", "7d", "-o", "table");

      expect(stderr()).toContain("More rows: --page 2\n");
    });

    it("the footer follows the page that was read", async () => {
      requestFn.mockResolvedValue(page(CHANGES.slice(0, 2), { ...META, page: 2 }));

      await run("audit", "--since", "7d", "--page", "2", "-o", "table");

      expect(stderr()).toContain("More rows: --page 3\n");
    });

    it.each([
      ["a row was cut", [CHANGES[0], { ...CHANGES[1], created_at: ago(30 * DAY) }], META],
      ["it is the last page", CHANGES.slice(0, 2), { ...META, page: 3 }],
    ])("has no footer when %s", async (_why, data, meta) => {
      requestFn.mockResolvedValue(page(data as unknown[], meta));

      await run("audit", "--since", "7d", "--page", String(meta.page), "-o", "table");

      expect(stderr()).not.toContain("More rows");
    });

    it("has no footer without --since", async () => {
      requestFn.mockResolvedValue(page(CHANGES.slice(0, 2)));

      await run("audit", "-o", "table");

      expect(stderr()).not.toContain("More rows");
    });
  });

  describe("changes table", () => {
    it("has the TIME, ACTOR, ACTION, TARGET and CHANGE columns, newest first as served", async () => {
      requestFn.mockResolvedValue(page(CHANGES.slice(0, 2)));

      await run("audit", "-o", "table");

      expect(rows()).toEqual([
        ["TIME", "ACTOR", "ACTION", "TARGET", "CHANGE"],
        ["2m ago", "admin", "user.assigned", "devuser", "member → ops"],
        ["1h ago", "admin", "user.assigned", "newhire", "– → member"],
      ]);
    });

    it("-o wide shows the full UTC time", async () => {
      requestFn.mockResolvedValue(page(CHANGES.slice(0, 1)));

      await run("audit", "-o", "wide");

      expect(rows()[1]?.[0]).toBe("2026-10-01T11:58:00Z");
    });

    it.each([
      [0, "devuser", "member → ops"],
      [1, "newhire", "– → member"],
      [2, "olduser", "ops → –"],
      [3, "sa:ci-nightly", "– → ops"],
      [4, "ops", "+agents:run −vault:read"],
      [5, "member", "created: 3 scopes"],
      [6, "wide", "+6 −0"],
      [7, "ops", "ops · Runs agents → ops · Runs agents on IBM i · default"],
      [8, "old", "removed (2 scopes)"],
    ])("row %i shows TARGET %s and CHANGE %s", async (index, target, change) => {
      requestFn.mockResolvedValue(page([CHANGES[index]]));

      await run("audit", "-o", "wide");

      const cells = rows()[1] as string[];
      expect(cells.slice(3)).toEqual([target, change]);
    });

    it("says a created role of one scope has 1 scope", async () => {
      requestFn.mockResolvedValue(page([{ ...CHANGES[5], after: [allow("agents:run")] }]));

      await run("audit", "-o", "wide");

      expect(rows()[1]?.[4]).toBe("created: 1 scope");
    });

    it("a rewrite that changes no scope says so", async () => {
      requestFn.mockResolvedValue(page([{ ...CHANGES[4], before: CHANGES[4]?.after }]));

      await run("audit", "-o", "wide");

      expect(rows()[1]?.[4]).toBe("no scope change");
    });

    it("shows an empty actor as -", async () => {
      requestFn.mockResolvedValue(page([{ ...CHANGES[0], actor: null }]));

      await run("audit", "-o", "wide");

      expect(rows()[1]?.[1]).toBe("-");
    });

    it("says there is nothing when the trail is empty", async () => {
      requestFn.mockResolvedValue(page([], { ...META, total_pages: 0, total_count: 0 }));

      await run("audit", "-o", "table");

      expect(stdout()).toBe("");
      expect(stderr()).toBe("No items found.\n");
    });
  });

  describe("decisions table", () => {
    it("has the TIME, ACTOR, DECISION, TARGET, REQUIRED and TOKEN columns", async () => {
      requestFn.mockResolvedValue(page(DECISIONS));

      await run("audit", "decisions", "-o", "table");

      expect(rows()).toEqual([
        ["TIME", "ACTOR", "DECISION", "TARGET", "REQUIRED", "TOKEN"],
        ["15s ago", "devuser", "allowed", "GET /connections", "connections:read", "3f0c2b1e.a1b2c3d4e5f6"],
        ["30s ago", "devuser", "denied", "GET /secrets (insufficient_scope)", "secrets:read, secrets:write", "3f0c2b1e.a1b2c3d4e5f6"],
        ["1h ago", "sa:ci-nightly", "denied", "GET /agents", "-", "deadbeef0123"],
        ["2h ago", "-", "allowed", "GET /health", "-", "-"],
      ]);
    });

    it("shows a JWT's key id as its first 8 characters and the suffix; -o wide shows the full ref", async () => {
      requestFn.mockResolvedValue(page(DECISIONS.slice(0, 1)));

      await run("audit", "decisions", "-o", "wide");

      expect(rows()[1]?.[5]).toBe(JWT_REF);
    });

    it("-o json keeps the full ref", async () => {
      requestFn.mockResolvedValue(page(DECISIONS.slice(0, 1)));

      await run("audit", "decisions", "-o", "json");

      expect(JSON.parse(stdout()).data[0].metadata.token).toBe(JWT_REF);
    });
  });

  describe("JSON", () => {
    it.each([
      ["changes", [] as string[], CHANGES],
      ["decisions", ["decisions"], DECISIONS],
    ])("-o json is the {data, meta} envelope of the rows as served (%s)", async (_name, sub, data) => {
      requestFn.mockResolvedValue(page(data));

      await run("audit", ...sub, "-o", "json");

      expect(JSON.parse(stdout())).toEqual({ data, meta: META });
    });

    it("--json <fields> is a flat array of those fields", async () => {
      requestFn.mockResolvedValue(page(CHANGES.slice(0, 2)));

      await run("audit", "--json", "actor,action");

      expect(JSON.parse(stdout())).toEqual([
        { actor: "admin", action: "user.assigned" },
        { actor: "admin", action: "user.assigned" },
      ]);
    });

    it("is the default when piped", async () => {
      requestFn.mockResolvedValue(page(CHANGES.slice(0, 1)));

      await run("audit");

      expect(JSON.parse(stdout()).data).toHaveLength(1);
    });
  });

  describe("refusals", () => {
    it.each([["audit"], ["audit", "decisions"]])("a 403 on %j says only admins read the trail", async (...argv) => {
      requestFn.mockRejectedValue(
        refusal(403, "Insufficient permissions. Required scope(s): agent_os:admin", "insufficient_scope"),
      );

      await run(...argv);

      expect(stderr()).toBe("Error: Only admins read the audit trail on test.\n");
      expect(process.exitCode).toBe(1);
      expect(stdout()).toBe("");
    });

    it("a 403 without an error id says the same", async () => {
      requestFn.mockRejectedValue(refusal(403, "Insufficient permissions."));

      await run("audit");

      expect(stderr()).toBe("Error: Only admins read the audit trail on test.\n");
      expect(process.exitCode).toBe(1);
    });

    it.each([
      ["audit", "Change audit is not enabled"],
      ["decisions", "Decision audit is not enabled"],
      ["audit", "Not Found"],
      ["audit", JSON.stringify({ detail: "Not Found" })],
    ])("a 404 on %s (%s) says the trail is not available", async (sub, detail) => {
      requestFn.mockRejectedValue(refusal(404, detail));

      await run("audit", sub === "audit" ? "changes" : sub);

      expect(stderr()).toBe(
        "Error: The audit trail is not available on test: it needs IXORA_AUTH=token and an Ixora build with the audit trail.\n",
      );
      expect(process.exitCode).toBe(1);
    });

    it("a 404 with another detail is reported as the server worded it", async () => {
      requestFn.mockRejectedValue(refusal(404, "Something else is missing"));

      await run("audit");

      expect(stderr()).not.toContain("not available");
      expect(stderr()).toContain("Something else is missing");
      expect(exitSpy).toHaveBeenCalled();
    });

    it("a 401 prints the sign-in refusal", async () => {
      requestFn.mockRejectedValue(refusal(401, "Your sign-in was revoked.", "session_revoked"));

      await run("audit");

      expect(stderr()).toContain("(401 session_revoked)");
      expect(process.exitCode).toBe(1);
    });
  });
});
