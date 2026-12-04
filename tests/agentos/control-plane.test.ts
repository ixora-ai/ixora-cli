import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `ixora control-plane` drives /auth/control-plane: connect sends the AgentOS
// id, the key file's PEM and the join mode; status reads it; disconnect
// confirms, and needs --yes off a terminal.

const requestFn = vi.fn();
const confirmFn = vi.fn();
const inputFn = vi.fn();
const selectFn = vi.fn();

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

vi.mock("@inquirer/prompts", () => ({
  confirm: confirmFn,
  password: vi.fn(),
  input: inputFn,
  select: selectFn,
  checkbox: vi.fn(),
}));

const { APIError } = await import("@ibm/agentos-sdk");
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");
const { CLI_NAME } = await import("../../src/lib/constants.js");

const BASE = ["--url", "http://test"];
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const dir = mkdtempSync(join(tmpdir(), "ixora-cp-"));
const KEY = join(dir, "os.pem");
const PEM = "-----BEGIN PUBLIC KEY-----\nMIIBIjAN\n-----END PUBLIC KEY-----\n";
writeFileSync(KEY, PEM);
const NOT_KEY = join(dir, "notes.txt");
writeFileSync(NOT_KEY, "hello");
// A real key pair, as os.agno.com hands it out: a JWKS download.
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const RSA_PEM = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
const JWK = { ...pair.publicKey.export({ format: "jwk" }), alg: "RS256", use: "sig", kid: "k1" };
const JWKS = join(dir, "jwks.json");
writeFileSync(JWKS, JSON.stringify({ keys: [JWK] }));
const ONE_JWK = join(dir, "jwk.json");
writeFileSync(ONE_JWK, JSON.stringify(JWK));
const PRIVATE_JWKS = join(dir, "private.json");
writeFileSync(PRIVATE_JWKS, JSON.stringify({ keys: [pair.privateKey.export({ format: "jwk" })] }));
const TWO_KEYS = join(dir, "two.json");
writeFileSync(TWO_KEYS, JSON.stringify({ keys: [JWK, JWK] }));

const STATUS = {
  connected: true,
  os_id: "7b03ff6e",
  fingerprint: "SHA256:abc",
  join_mode: "invite",
  connected_by: "admin",
  connected_at: "2026-12-04T19:00:00Z",
};

describe("control-plane commands", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let ttyDesc: PropertyDescriptor | undefined;
  let errTtyDesc: PropertyDescriptor | undefined;

  const stdout = () => strip(outSpy.mock.calls.map((c) => String(c[0])).join(""));
  const stderr = () => strip(errSpy.mock.calls.map((c) => String(c[0])).join(""));

  async function run(...args: string[]): Promise<void> {
    const program = createProgram();
    program.exitOverride();
    try {
      await program.parseAsync(["node", "ixora", ...args, ...BASE]);
    } catch (err) {
      if (!(err instanceof Error && err.message === "__exit__")) throw err;
    }
  }

  /** A terminal on stdin and on stderr, where prompts draw; no identity line on exit. */
  function setTTY(value: boolean): void {
    Object.defineProperty(process.stdin, "isTTY", { value, configurable: true });
    Object.defineProperty(process.stderr, "isTTY", { value, configurable: true });
    if (value) process.env.IXORA_NO_IDENTITY = "1";
  }

  beforeEach(() => {
    vi.clearAllMocks();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    ttyDesc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    errTtyDesc = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
    outSpy = vi.spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    errSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    if (ttyDesc) Object.defineProperty(process.stdin, "isTTY", ttyDesc);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
    if (errTtyDesc) Object.defineProperty(process.stderr, "isTTY", errTtyDesc);
    else delete (process.stderr as { isTTY?: boolean }).isTTY;
    delete process.env.IXORA_NO_IDENTITY;
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  it("connect PUTs the id, the key file and the join mode", async () => {
    requestFn.mockResolvedValueOnce(STATUS);

    await run("control-plane", "connect", "--os-id", "7b03ff6e", "--public-key-file", KEY, "-o", "table");

    expect(requestFn).toHaveBeenCalledWith(
      "PUT",
      "/auth/control-plane",
      expect.objectContaining({ body: { os_id: "7b03ff6e", public_key: PEM, join_mode: "invite" } }),
    );
    expect(stderr()).toContain("Connected test to os.agno.com AgentOS 7b03ff6e (key SHA256:abc).");
    expect(stderr()).toContain("Only users with a matching email sign in");
  });

  it("connect --join auto sends auto", async () => {
    requestFn.mockResolvedValueOnce({ ...STATUS, join_mode: "auto" });
    await run("control-plane", "connect", "--os-id", "x", "--public-key-file", KEY, "--join", "auto", "-o", "table");
    expect(requestFn).toHaveBeenCalledWith(
      "PUT",
      "/auth/control-plane",
      expect.objectContaining({ body: expect.objectContaining({ join_mode: "auto" }) }),
    );
    expect(stderr()).toContain("Any member of the os.agno.com org can sign in");
  });

  it("connect refuses a file with no key before any request", async () => {
    await run("control-plane", "connect", "--os-id", "x", "--public-key-file", NOT_KEY);
    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr()).toContain("holds no public key");
  });

  it.each([
    ["a JWKS file", JWKS],
    ["a single JWK", ONE_JWK],
  ])("connect sends %s as the PEM of its key", async (_label, file) => {
    requestFn.mockResolvedValueOnce(STATUS);
    await run("control-plane", "connect", "--os-id", "x", "--public-key-file", file, "-o", "table");
    expect(requestFn).toHaveBeenCalledWith(
      "PUT",
      "/auth/control-plane",
      expect.objectContaining({ body: expect.objectContaining({ public_key: RSA_PEM }) }),
    );
  });

  it.each([
    ["a private key", PRIVATE_JWKS, "holds a private key"],
    ["two keys", TWO_KEYS, "holds 2 keys"],
  ])("connect refuses a JWKS with %s before any request", async (_label, file, message) => {
    await run("control-plane", "connect", "--os-id", "x", "--public-key-file", file);
    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr()).toContain(message);
  });

  it("status shows the connection", async () => {
    requestFn.mockResolvedValueOnce(STATUS);
    await run("control-plane", "status", "-o", "table");
    expect(requestFn).toHaveBeenCalledWith("GET", "/auth/control-plane");
    expect(stdout()).toMatch(/AgentOS id:\s+7b03ff6e/);
    expect(stdout()).toMatch(/Join mode:\s+invite/);
  });

  it("disconnect without a terminal needs --yes and sends nothing", async () => {
    setTTY(false);
    await run("control-plane", "disconnect");
    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr()).toContain("Pass --yes");
  });

  it("disconnect --yes DELETEs and reports the sign-outs", async () => {
    requestFn.mockResolvedValueOnce({ revoked_sign_in_keys: 3 });
    await run("control-plane", "disconnect", "--yes", "-o", "table");
    expect(requestFn).toHaveBeenCalledWith("DELETE", "/auth/control-plane");
    expect(stderr()).toContain("signed out 3 os.agno.com sign-in(s)");
  });
});
