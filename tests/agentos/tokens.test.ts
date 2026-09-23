import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `ixora tokens` and `ixora whoami` drive /auth/tokens and /auth/me through
// client.request. Asserts the request bodies (expiry flags included), that a
// new token is printed once on stdout with the details on stderr, the list
// table's status column, and client-side validation before any request.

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

const { APIError, NotFoundError } = await import("@worksofadam/agentos-sdk");
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import(
  "../../src/lib/agentos-context.js"
);

const BASE = ["--url", "http://test"];
const TOKEN_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const ISSUED = {
  token: "ixp_4Fz9ExampleExampleExampleExample0aB3xY",
  id: TOKEN_ID,
  user: "alice",
  role: "member",
  prefix: "ixp_4Fz9Exam",
  expires_at: "2026-12-22T10:00:00Z",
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

describe("tokens and whoami commands", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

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
    exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  describe("tokens create", () => {
    it("POSTs the user, role, label, and expiry; prints the token alone on stdout", async () => {
      requestFn.mockResolvedValueOnce(ISSUED);

      await run([
        "tokens",
        "create",
        "--user",
        "alice",
        "--role",
        "member",
        "--label",
        "laptop",
        "--expires-in-days",
        "30",
        "-o",
        "table",
      ]);

      expect(requestFn).toHaveBeenCalledWith(
        "POST",
        "/auth/tokens",
        expect.objectContaining({
          body: { user: "alice", role: "member", label: "laptop", expires_in_days: 30 },
        }),
      );
      expect(stdout()).toBe(`${ISSUED.token}\n`);
      expect(stderr()).toContain(
        `Created token ${TOKEN_ID} for alice (member) on test, expires 2026-12-22T10:00:00Z`,
      );
      expect(stderr()).toContain("shown only once");
    });

    it("sends only the user by default and the full response in JSON mode", async () => {
      requestFn.mockResolvedValueOnce(ISSUED);

      await run(["tokens", "create", "--user", "alice"]);

      expect(requestFn).toHaveBeenCalledWith(
        "POST",
        "/auth/tokens",
        expect.objectContaining({ body: { user: "alice" } }),
      );
      expect(JSON.parse(stdout())).toEqual(ISSUED);
    });

    it("--no-expiry sends expires_in_days: null", async () => {
      requestFn.mockResolvedValueOnce({ ...ISSUED, expires_at: null });

      await run(["tokens", "create", "--user", "ci.bot", "--no-expiry", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith(
        "POST",
        "/auth/tokens",
        expect.objectContaining({ body: { user: "ci.bot", expires_in_days: null } }),
      );
      expect(stderr()).toContain("expires never");
    });

    it("prints the server's reason when --role conflicts with the user's role", async () => {
      requestFn.mockRejectedValueOnce(
        new APIError(409, "User 'alice' exists with role member, not admin", undefined, undefined, {
          errorId: "principal_conflict",
        }),
      );

      await run(["tokens", "create", "--user", "alice", "--role", "admin"]);

      expect(stderr()).toContain("Error: User 'alice' exists with role member, not admin");
      expect(stderr()).not.toContain("API error");
      expect(process.exitCode).toBe(1);
    });

    it.each([
      [["--user", "Alice"], "lowercase"],
      [["--user", "alice", "--role", "owner"], "Allowed choices are member, admin"],
      [["--user", "alice", "--expires-in-days", "0"], "positive integer"],
      [["--user", "alice", "--expires-in-days", "5", "--no-expiry"], "cannot be used with"],
    ])("rejects %j before any request", async (flags, message) => {
      await run(["tokens", "create", ...flags]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain(message);
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });

  describe("tokens list", () => {
    it("filters by user and shows each token's status", async () => {
      requestFn.mockResolvedValueOnce([
        {
          id: TOKEN_ID,
          user: "alice",
          role: "member",
          label: "cli",
          prefix: "ixp_4Fz9Exam",
          created_at: "2026-09-23T10:00:00Z",
          expires_at: "2099-01-01T00:00:00Z",
          last_used_at: null,
          revoked_at: null,
        },
        {
          id: "0f8fad5b-d9cb-469f-a165-70867728950e",
          user: "alice",
          role: "member",
          label: "old",
          prefix: "ixp_9QwErtyx",
          created_at: "2026-01-01T00:00:00Z",
          expires_at: "2026-02-01T00:00:00Z",
          last_used_at: "2026-01-15T08:30:00.5Z",
          revoked_at: null,
        },
        {
          id: "1c9e6679-7425-40de-944b-e07fc1f90ae8",
          user: "alice",
          role: "member",
          label: "lost",
          prefix: "ixp_ZzZzZzZz",
          created_at: "2026-09-01T00:00:00Z",
          expires_at: null,
          last_used_at: null,
          revoked_at: "2026-09-02T00:00:00Z",
        },
      ]);

      await run(["tokens", "list", "--user", "alice", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith("GET", "/auth/tokens?user=alice");
      const out = stdout();
      for (const header of ["ID", "USER", "ROLE", "LABEL", "PREFIX", "STATUS", "EXPIRES", "LAST USED"]) {
        expect(out).toContain(header);
      }
      expect(out).toContain("active");
      expect(out).toContain("expired");
      expect(out).toContain("revoked");
      expect(out).toContain("2026-01-15T08:30:00Z");
    });

    it("lists every token without --user", async () => {
      requestFn.mockResolvedValueOnce([]);

      await run(["tokens", "list"]);

      expect(requestFn).toHaveBeenCalledWith("GET", "/auth/tokens");
      expect(JSON.parse(stdout())).toEqual({ data: [] });
    });
  });

  describe("tokens revoke", () => {
    it("DELETEs the token", async () => {
      requestFn.mockResolvedValueOnce(undefined);

      await run(["tokens", "revoke", TOKEN_ID, "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith("DELETE", `/auth/tokens/${TOKEN_ID}`);
      expect(stderr()).toContain(`Revoked token ${TOKEN_ID} on test`);
    });

    it("rejects something that is not a token ID before any request", async () => {
      await run(["tokens", "revoke", "ixp_4Fz9Exam"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Expected a token ID");
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it("points at `tokens list` for an unknown token", async () => {
      requestFn.mockRejectedValueOnce(new NotFoundError("not found"));

      await run(["tokens", "revoke", TOKEN_ID]);

      expect(stderr()).toContain(`Token '${TOKEN_ID}' not found`);
      expect(stderr()).toContain("ixora tokens list");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("whoami", () => {
    const ME = {
      name: "alice",
      role: "member",
      default_connection: "alice@acmedev",
      token: { id: TOKEN_ID, label: "laptop", prefix: "ixp_4Fz9Exam", expires_at: null },
    };

    it("shows the user, role, default connection, and token", async () => {
      requestFn.mockResolvedValueOnce(ME);

      await run(["whoami", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith("GET", "/auth/me");
      const out = stdout();
      expect(out).toMatch(/User:\s+alice/);
      expect(out).toMatch(/Role:\s+member/);
      expect(out).toMatch(/Default connection:\s+alice@acmedev/);
      expect(out).toMatch(/Token:\s+laptop \(ixp_4Fz9Exam…\)/);
      expect(out).toMatch(new RegExp(`Token ID:\\s+${TOKEN_ID}`));
      expect(out).toMatch(/Expires:\s+never/);
    });

    it("says so when the instance runs without tokens or the user has no default", async () => {
      requestFn.mockResolvedValueOnce({
        name: "local",
        role: "admin",
        default_connection: null,
        token: null,
      });

      await run(["whoami", "-o", "table"]);

      expect(stdout()).toMatch(
        /Default connection:\s+\(none: set one with `ixora connections default <name>`\)/,
      );
      expect(stdout()).toMatch(/Token:\s+\(none: the instance does not require tokens\)/);
    });

    it("passes /auth/me through in JSON mode", async () => {
      requestFn.mockResolvedValueOnce(ME);

      await run(["whoami"]);

      expect(JSON.parse(stdout())).toEqual(ME);
    });
  });
});
