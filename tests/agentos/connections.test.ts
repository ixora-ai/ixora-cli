import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `ixora connections` drives the instance's /connections routes through
// client.request. Asserts:
//   * add: probe → certificate shown → trust (prompt, --trust match, --yes)
//     → password (masked prompt or --password-stdin) → POST, then the
//     sign-on summary; no password source fails before any request, and
//     without a terminal an unconfirmed certificate is shown, then refused
//     naming its --trust value
//   * list/get/check/update/remove: routes, bodies, table rows, and the
//     refusal paths (400 sign-on, 409 in use with the bound agents)
//   * default: show / set / --clear the caller's default connection
//     (/connections:default); add, list and get mark it
//   * mutations name the instance (host of --url)

const requestFn = vi.fn();
const passwordFn = vi.fn();
const confirmFn = vi.fn();

vi.mock("@inquirer/prompts", async () => {
  const actual =
    await vi.importActual<typeof import("@inquirer/prompts")>(
      "@inquirer/prompts",
    );
  return { ...actual, password: passwordFn, confirm: confirmFn };
});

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
/** A server refusal: `{"detail": message, "error_id": errorId}`. */
const refusal = (status: number, message: string, errorId: string) =>
  new APIError(status, message, undefined, undefined, { errorId });
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import(
  "../../src/lib/agentos-context.js"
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
const CONN = {
  id: "5f0b8a52-6a3e-4a0c-9d5e-2f1c0d9e8a71",
  owner: "adam",
  name: "adam@acmedev",
  host: "acmedev.example.com",
  port: 8076,
  user: "ADAM",
  system_name: "ACMEDEV",
  release: "7.5",
  special_authorities: ["*ALLOBJ", "*JOBCTL"],
  group_profile: null,
  options: { access: "read call" },
  tls_fingerprint: CERT.fingerprint,
  credential_version: 1,
  created_at: "2026-09-23T10:22:05.123456Z",
  updated_at: "2026-09-23T10:22:05.123456Z",
  last_checked_at: "2026-09-23T11:00:00Z",
  last_used_at: null,
  is_default: false,
  bound_agents: ["order-holds"],
};

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const realStdin = process.stdin;

/** Replace stdin with a pipe carrying `text` (not a TTY). */
function pipeStdin(text: string): void {
  Object.defineProperty(process, "stdin", {
    value: Readable.from([text]),
    configurable: true,
  });
}

function setStdinTTY(isTTY: boolean): void {
  Object.defineProperty(process.stdin, "isTTY", {
    value: isTTY ? true : undefined,
    configurable: true,
  });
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
  let exitSpy: ReturnType<typeof vi.spyOn>;

  const stdout = () => strip(outSpy.mock.calls.map((c) => String(c[0])).join(""));
  const stderr = () => strip(errSpy.mock.calls.map((c) => String(c[0])).join(""));
  const bodyOf = (call: number) =>
    (requestFn.mock.calls[call]?.[2] as { body: unknown }).body;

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
    Object.defineProperty(process, "stdin", {
      value: realStdin,
      configurable: true,
    });
    setStdinTTY(false);
    process.exitCode = 0;
  });

  it("mounts connections, secrets, whoami and the access commands in the Management help group", () => {
    const program = createProgram();
    for (const name of ["connections", "secrets", "whoami", "login", "logout", "ui", "users", "service-accounts"]) {
      const cmd = program.commands.find((c) => c.name() === name);
      expect(cmd?.helpGroup(), name).toBe("Management:");
    }
  });

  describe("add", () => {
    it("shows the certificate, confirms it, prompts for the password, and prints the sign-on", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce(CERT).mockResolvedValueOnce(CONN);
      confirmFn.mockResolvedValueOnce(true);
      passwordFn.mockResolvedValueOnce("pw");

      await run([
        "connections",
        "add",
        "--host",
        "acmedev.example.com",
        "--user",
        "adam",
        "-o",
        "table",
      ]);

      expect(requestFn).toHaveBeenNthCalledWith(
        1,
        "POST",
        "/connections/probe",
        expect.objectContaining({
          body: { host: "acmedev.example.com", port: 8076 },
        }),
      );
      expect(requestFn).toHaveBeenNthCalledWith(
        2,
        "POST",
        "/connections",
        expect.objectContaining({
          body: {
            host: "acmedev.example.com",
            port: 8076,
            user: "ADAM",
            password: "pw",
            fingerprint: CERT.fingerprint,
          },
        }),
      );
      // Prompts render on stderr so a piped stdout stays parseable.
      expect(passwordFn).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "Password for ADAM on acmedev.example.com:",
          mask: "*",
        }),
        { output: process.stderr },
      );
      expect(stderr()).toContain("Subject      CN=acmedev.example.com");
      expect(stderr()).toContain("CN=acmedev.example.com (self-signed)");
      expect(stderr()).toContain(`Fingerprint  sha256:${HEX}`);
      expect(stdout()).toBe(
        [
          "Signed on to ACMEDEV (7.5) as ADAM",
          "  Special authorities  *ALLOBJ *JOBCTL",
          "  Group profile        (none)",
          "Added connection adam@acmedev on test",
          "",
        ].join("\n"),
      );
      expect(process.exitCode).toBe(0);
    });

    it("says when the new connection became the owner's default", async () => {
      pipeStdin("pw\n");
      requestFn.mockResolvedValueOnce(CERT).mockResolvedValueOnce({ ...CONN, is_default: true });

      await run([
        "connections",
        "add",
        "--host",
        "acmedev.example.com",
        "--user",
        "ADAM",
        "--password-stdin",
        "--yes",
        "-o",
        "table",
      ]);

      expect(stdout()).toContain(
        "Added connection adam@acmedev on test\nDefault connection: adam@acmedev\n",
      );
    });

    it("stores nothing when the certificate is not trusted", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce(CERT);
      confirmFn.mockResolvedValueOnce(false);

      await run(["connections", "add", "--host", "h", "--user", "ADAM"]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(passwordFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Certificate not trusted");
      expect(process.exitCode).toBe(1);
    });

    it("takes the password from stdin and a matching --trust without prompting", async () => {
      pipeStdin("s3cret \n");
      requestFn.mockResolvedValueOnce(CERT).mockResolvedValueOnce(CONN);

      await run([
        "connections",
        "add",
        "--host",
        "acmedev.example.com",
        "--user",
        "ADAM",
        "--port",
        "9471",
        "--name",
        "dev",
        "--option",
        "access=read only",
        "--option",
        "naming=system",
        "--password-stdin",
        // openssl's colon-separated upper-case form matches too.
        "--trust",
        `SHA256:${HEX.toUpperCase().match(/../g)?.join(":")}`,
      ]);

      expect(confirmFn).not.toHaveBeenCalled();
      expect(passwordFn).not.toHaveBeenCalled();
      expect(bodyOf(0)).toEqual({ host: "acmedev.example.com", port: 9471 });
      expect(bodyOf(1)).toEqual({
        host: "acmedev.example.com",
        port: 9471,
        user: "ADAM",
        // One trailing newline dropped; everything else kept.
        password: "s3cret ",
        fingerprint: CERT.fingerprint,
        name: "dev",
        options: { access: "read only", naming: "system" },
      });
      // Piped stdout → JSON: the created connection, never the password.
      expect(JSON.parse(stdout())).toEqual(CONN);
    });

    it("refuses a certificate that does not match --trust", async () => {
      pipeStdin("pw\n");
      requestFn.mockResolvedValueOnce(CERT);

      await run([
        "connections",
        "add",
        "--host",
        "h",
        "--user",
        "ADAM",
        "--password-stdin",
        "--trust",
        `sha256:${"cd".repeat(32)}`,
      ]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(stderr()).toContain(`fingerprint is sha256:${HEX}`);
      expect(process.exitCode).toBe(1);
    });

    it("accepts the certificate with --yes", async () => {
      pipeStdin("pw");
      requestFn.mockResolvedValueOnce(CERT).mockResolvedValueOnce(CONN);

      await run(["connections", "add", "--host", "h", "--user", "ADAM", "--password-stdin", "--yes"]);

      expect(requestFn).toHaveBeenCalledTimes(2);
      expect(bodyOf(1)).toMatchObject({ password: "pw", fingerprint: CERT.fingerprint });
    });

    it("fails before any request without a terminal or --password-stdin", async () => {
      pipeStdin("pw\n");

      await run(["connections", "add", "--host", "h", "--user", "ADAM"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("--password-stdin");
      expect(process.exitCode).toBe(1);
    });

    it("without a terminal, shows the certificate and names its --trust value", async () => {
      pipeStdin("pw\n");
      requestFn.mockResolvedValueOnce(CERT);

      await run(["connections", "add", "--host", "h", "--user", "ADAM", "--password-stdin"]);

      // Only the probe: nothing is stored.
      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(confirmFn).not.toHaveBeenCalled();
      const err = stderr();
      expect(err).toContain("Subject      CN=acmedev.example.com");
      expect(err).toContain("Expires      2030-01-01T00:00:00Z");
      expect(err).toContain(`Fingerprint  sha256:${HEX}`);
      expect(err).toContain(`Error: Cannot confirm the certificate without a terminal`);
      expect(err).toContain(`pass --trust sha256:${HEX} (or --yes)`);
      // The block comes before the error.
      expect(err.indexOf("Fingerprint")).toBeLessThan(err.indexOf("Error:"));
      expect(process.exitCode).toBe(1);
    });

    it.each([
      [["--option", "naming"], "Expected key=value"],
      [["--option", "access=write"], "access must be one of"],
      [["--user", "not-a-profile"], "IBM i user profile"],
      [["--port", "70000"], "port number"],
      [["--trust", "sha256:abc"], "SHA-256"],
    ])("rejects %j before any request", async (flags, message) => {
      await run(["connections", "add", "--host", "h", "--user", "ADAM", ...flags]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain(message);
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it("prints the server's reason when the sign-on is refused", async () => {
      pipeStdin("wrong\n");
      requestFn
        .mockResolvedValueOnce(CERT)
        .mockRejectedValueOnce(
          refusal(400, "Sign-on failed: CPF2234 Password not correct", "signon_failed"),
        );

      await run(["connections", "add", "--host", "h", "--user", "ADAM", "--password-stdin", "--yes"]);

      expect(stderr()).toContain("Error: Sign-on failed: CPF2234 Password not correct");
      expect(stderr()).not.toContain("wrong");
      expect(process.exitCode).toBe(1);
    });

    it("prints the server's reason when the name is taken", async () => {
      pipeStdin("pw\n");
      requestFn
        .mockResolvedValueOnce(CERT)
        .mockRejectedValueOnce(
          refusal(409, "You already have a connection named adam@acmedev", "connection_name_taken"),
        );

      await run(["connections", "add", "--host", "h", "--user", "ADAM", "--password-stdin", "--yes"]);

      expect(stderr()).toContain("Error: You already have a connection named adam@acmedev");
      expect(stderr()).not.toContain("API error");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("list", () => {
    it("renders one row per connection, with OWNER under --all", async () => {
      requestFn.mockResolvedValueOnce([
        CONN,
        {
          ...CONN,
          owner: "ops",
          name: "ohinspect@acmeprod",
          host: "acmeprod.example.com",
          port: 9471,
          user: "OHINSPECT",
          system_name: "ACMEPROD",
          special_authorities: [],
          options: { access: "read only" },
          is_default: true,
          bound_agents: [],
        },
      ]);

      await run(["connections", "list", "--all", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith("GET", "/connections?all=true");
      const out = stdout();
      for (const header of ["OWNER", "NAME", "SYSTEM", "HOST", "USER", "SPECIAL", "ACCESS", "AGENTS", "DEFAULT"]) {
        expect(out).toContain(header);
      }
      // DEFAULT is the last column: only ohinspect's row ends in its "*".
      expect(out).toMatch(/ohinspect@acmeprod.*\s\*$/m);
      expect(out).not.toMatch(/adam@acmedev.*\s\*$/m);
      // A list cell shows its first item and a count of the rest.
      expect(out).toContain("*ALLOBJ +1");
      expect(out).toContain("order-holds");
      expect(out).toContain("acmeprod.example.com:9471");
      expect(out).toContain("(none)");
    });

    it("passes the payload through as {data} in JSON mode", async () => {
      requestFn.mockResolvedValueOnce([CONN]);

      await run(["connections", "list"]);

      expect(requestFn).toHaveBeenCalledWith("GET", "/connections");
      expect(JSON.parse(stdout())).toEqual({ data: [CONN] });
    });
  });

  describe("get", () => {
    it("shows the connection and encodes an admin's <owner>/<name> ref", async () => {
      requestFn.mockResolvedValueOnce(CONN);

      await run(["connections", "get", "adam/adam@acmedev", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith(
        "GET",
        "/connections/adam%2Fadam%40acmedev",
      );
      const out = stdout();
      expect(out).toMatch(/Default:\s+no/);
      expect(out).toMatch(/Special authorities:\s+\*ALLOBJ \*JOBCTL/);
      expect(out).toMatch(/Group profile:\s+\(none\)/);
      expect(out).toMatch(/JDBC options:\s+access=read call/);
      expect(out).toMatch(/Bound agents:\s+order-holds/);
      expect(out).toMatch(/Created:\s+2026-09-23T10:22:05Z/);
      expect(out).toMatch(/Last used:\s+never/);
    });

    it("points at `connections list` when the connection is unknown", async () => {
      requestFn.mockRejectedValueOnce(new NotFoundError("not found"));

      await run(["connections", "get", "ghost"]);

      expect(stderr()).toContain("Connection 'ghost' not found");
      expect(stderr()).toContain("ixora connections list");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("check", () => {
    it("signs on again and prints the refreshed authorities", async () => {
      requestFn.mockResolvedValueOnce({ ...CONN, special_authorities: [] });

      await run(["connections", "check", "adam@acmedev", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith("POST", "/connections/adam%40acmedev/check");
      expect(stdout()).toContain("Special authorities  (none)");
      expect(stdout()).toContain("Checked connection adam@acmedev");
    });

    it("exits 1 and suggests re-pinning when the certificate changed", async () => {
      requestFn.mockRejectedValueOnce(
        refusal(400, "The certificate changed", "certificate_mismatch"),
      );

      await run(["connections", "check", "adam@acmedev"]);

      expect(stderr()).toContain("Error: The certificate changed");
      expect(stderr()).toContain(
        "ixora connections update adam@acmedev --trust-new-certificate",
      );
      expect(process.exitCode).toBe(1);
    });

    it("prints the server's reason when the stored password no longer decrypts", async () => {
      const detail = "The stored password of adam@acmedev cannot be decrypted.";
      requestFn.mockRejectedValueOnce(refusal(409, detail, "credential_unreadable"));

      await run(["connections", "check", "adam@acmedev"]);

      expect(stderr()).toBe(`Error: ${detail}\n`);
      expect(exitSpy).toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });
  });

  describe("update", () => {
    it("with no flags prompts for the new stored password", async () => {
      setStdinTTY(true);
      passwordFn.mockResolvedValueOnce("new-pw");
      requestFn.mockResolvedValueOnce(CONN);

      await run(["connections", "update", "adam@acmedev", "-o", "table"]);

      expect(passwordFn).toHaveBeenCalledWith(
        expect.objectContaining({ message: "New stored password for adam@acmedev:" }),
        { output: process.stderr },
      );
      expect(requestFn).toHaveBeenCalledWith(
        "PATCH",
        "/connections/adam%40acmedev",
        expect.objectContaining({ body: { password: "new-pw" } }),
      );
      expect(stderr()).toContain("Updated connection adam@acmedev on test: stored password");
    });

    it("with no flags and no terminal fails before any request", async () => {
      await run(["connections", "update", "adam@acmedev"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Nothing to update");
      expect(process.exitCode).toBe(1);
    });

    it("sets and unsets JDBC options without asking for a password", async () => {
      const updated = { ...CONN, options: { access: "read call", libraries: "ORDLIB,QGPL" } };
      requestFn.mockResolvedValueOnce(CONN).mockResolvedValueOnce(updated);

      await run([
        "connections",
        "update",
        "adam@acmedev",
        "--option",
        "libraries=ORDLIB,QGPL",
        "--unset-option",
        "naming",
      ]);

      expect(passwordFn).not.toHaveBeenCalled();
      expect(requestFn).toHaveBeenNthCalledWith(1, "GET", "/connections/adam%40acmedev");
      expect(bodyOf(1)).toEqual({
        options: { libraries: "ORDLIB,QGPL" },
        unset_options: ["naming"],
      });
      expect(JSON.parse(stdout())).toEqual(updated);
      expect(stderr()).not.toContain("Warning");
    });

    it("says nothing changed when the options already match", async () => {
      requestFn.mockResolvedValueOnce(CONN).mockResolvedValueOnce(CONN);

      await run([
        "connections",
        "update",
        "adam@acmedev",
        "--option",
        "access=read call",
        "-o",
        "table",
      ]);

      expect(stderr()).toContain("The JDBC options are unchanged: adam@acmedev already has them.");
      expect(stderr()).not.toContain("Updated connection");
      expect(process.exitCode).toBe(0);
    });

    it("reports only the password when the options already match", async () => {
      pipeStdin("rotated\n");
      requestFn.mockResolvedValueOnce(CONN).mockResolvedValueOnce(CONN);

      await run([
        "connections",
        "update",
        "adam@acmedev",
        "--password-stdin",
        "--option",
        "access=read call",
        "-o",
        "table",
      ]);

      expect(stderr()).toContain("Updated connection adam@acmedev on test: stored password\n");
    });

    it("warns that access=all opens writes", async () => {
      requestFn
        .mockResolvedValueOnce(CONN)
        .mockResolvedValueOnce({ ...CONN, options: { access: "all" } });

      await run(["connections", "update", "adam@acmedev", "--option", "access=all"]);

      expect(bodyOf(1)).toEqual({ options: { access: "all" } });
      expect(stderr()).toContain("Warning: access=all opens writes");
    });

    it("reads the new stored password from stdin", async () => {
      pipeStdin("rotated\r\n");
      requestFn.mockResolvedValueOnce(CONN);

      await run(["connections", "update", "adam@acmedev", "--password-stdin"]);

      expect(bodyOf(0)).toEqual({ password: "rotated" });
    });

    it("re-pins a changed certificate with --trust-new-certificate --yes", async () => {
      const next = { ...CERT, fingerprint: `sha256:${"cd".repeat(32)}` };
      requestFn
        .mockResolvedValueOnce({ ...CONN, port: 9471 })
        .mockResolvedValueOnce(next)
        .mockResolvedValueOnce(CONN);

      await run(["connections", "update", "adam@acmedev", "--trust-new-certificate", "--yes"]);

      expect(requestFn).toHaveBeenNthCalledWith(1, "GET", "/connections/adam%40acmedev");
      expect(bodyOf(1)).toEqual({ host: "acmedev.example.com", port: 9471 });
      expect(requestFn).toHaveBeenNthCalledWith(
        3,
        "PATCH",
        "/connections/adam%40acmedev",
        expect.objectContaining({ body: { fingerprint: next.fingerprint } }),
      );
    });

    it("without a terminal, shows a changed certificate and names its --trust value", async () => {
      const next = { ...CERT, fingerprint: `sha256:${"cd".repeat(32)}` };
      requestFn.mockResolvedValueOnce(CONN).mockResolvedValueOnce(next);

      await run(["connections", "update", "adam@acmedev", "--trust-new-certificate"]);

      expect(requestFn).toHaveBeenCalledTimes(2);
      expect(stderr()).toContain(`Fingerprint  ${next.fingerprint}`);
      expect(stderr()).toContain(`pass --trust ${next.fingerprint}`);
      expect(process.exitCode).toBe(1);
    });

    it("sends nothing when the certificate is unchanged", async () => {
      requestFn.mockResolvedValueOnce(CONN).mockResolvedValueOnce(CERT);

      await run(["connections", "update", "adam@acmedev", "--trust-new-certificate", "--yes"]);

      expect(requestFn).toHaveBeenCalledTimes(2);
      expect(stderr()).toContain("The certificate is unchanged");
      expect(process.exitCode).toBe(0);
    });

    it("rejects --yes without --trust-new-certificate", async () => {
      await run(["connections", "update", "adam@acmedev", "--yes", "--option", "naming=sql"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("apply only with --trust-new-certificate");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("remove", () => {
    it("removes each named connection", async () => {
      requestFn.mockResolvedValue(undefined);

      await run(["connections", "remove", "a@x", "b@x", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith("DELETE", "/connections/a%40x");
      expect(requestFn).toHaveBeenCalledWith("DELETE", "/connections/b%40x");
      expect(stderr()).toContain("Removed connection a@x on test");
      expect(stderr()).toContain("Removed connection b@x on test");
      expect(process.exitCode).toBe(0);
    });

    it("names the bound agents on 409, keeps going, and exits 1", async () => {
      requestFn.mockImplementation(async (method: string, path: string) => {
        if (method === "DELETE" && path === "/connections/in-use") {
          throw refusal(409, "Connection is bound to agent(s): order-holds, audit", "connection_in_use");
        }
        if (method === "GET") return { ...CONN, bound_agents: ["order-holds", "audit"] };
        if (method === "DELETE" && path === "/connections/ghost") {
          throw refusal(404, "No connection 'ghost'", "connection_not_found");
        }
        return undefined;
      });

      await run(["connections", "remove", "in-use", "ghost", "free"]);

      expect(requestFn).toHaveBeenCalledWith("DELETE", "/connections/free");
      expect(JSON.parse(stdout())).toEqual({
        removed: ["free"],
        failed: [
          {
            name: "in-use",
            error: expect.stringContaining("bound to order-holds, audit"),
            agents: ["order-holds", "audit"],
          },
          { name: "ghost", error: expect.stringContaining("not found") },
        ],
      });
      expect(stderr()).toContain("Connection 'in-use' is bound to order-holds, audit");
      expect(stderr()).toContain("Connection 'ghost' not found");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("default", () => {
    it("shows the caller's default connection", async () => {
      requestFn.mockResolvedValueOnce({ ...CONN, is_default: true });

      await run(["connections", "default", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith("GET", "/connections:default");
      expect(stdout()).toBe("Default connection on test: adam@acmedev (ADAM on ACMEDEV)\n");
    });

    it("passes the connection through in JSON mode", async () => {
      requestFn.mockResolvedValueOnce({ ...CONN, is_default: true });

      await run(["connections", "default"]);

      expect(JSON.parse(stdout())).toEqual({ ...CONN, is_default: true });
    });

    it("exits 1 and says how to set one when there is none", async () => {
      requestFn.mockRejectedValueOnce(
        refusal(404, "You have no default connection", "no_default_connection"),
      );

      await run(["connections", "default"]);

      expect(stdout()).toBe("");
      expect(stderr()).toBe(
        "Error: You have no default connection on test. Set one: ixora connections default <name>\n",
      );
      expect(process.exitCode).toBe(1);
    });

    it("sets the default and names the instance", async () => {
      requestFn.mockResolvedValueOnce({ ...CONN, is_default: true });

      await run(["connections", "default", "adam@acmedev", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith(
        "PUT",
        "/connections:default",
        expect.objectContaining({ body: { connection: "adam@acmedev" } }),
      );
      expect(stderr()).toContain("Success: Your default connection on test is now adam@acmedev");
      expect(process.exitCode).toBe(0);
    });

    it("prints the server's reason for another owner's connection", async () => {
      const detail = "Connection bob/bob@acmedev belongs to bob: a default must be your own.";
      requestFn.mockRejectedValueOnce(refusal(403, detail, "connection_not_owned"));

      await run(["connections", "default", "bob/bob@acmedev"]);

      expect(stderr()).toBe(`Error: ${detail}\n`);
      expect(process.exitCode).toBe(1);
    });

    it("points at `connections list` for an unknown connection", async () => {
      requestFn.mockRejectedValueOnce(new NotFoundError("not found"));

      await run(["connections", "default", "ghost"]);

      expect(stderr()).toContain("Connection 'ghost' not found");
      expect(stderr()).toContain("ixora connections list");
      expect(process.exitCode).toBe(1);
    });

    it("clears the default", async () => {
      requestFn.mockResolvedValueOnce(undefined);

      await run(["connections", "default", "--clear", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith("DELETE", "/connections:default");
      expect(stderr()).toContain("Success: Cleared your default connection on test");
    });

    it("refuses a name together with --clear before any request", async () => {
      await run(["connections", "default", "adam@acmedev", "--clear"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Pass a connection or --clear, not both.");
      expect(process.exitCode).toBe(1);
    });
  });
});
