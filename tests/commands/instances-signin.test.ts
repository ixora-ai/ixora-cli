import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `ixora instances add` signs in after registering: with --invite (and
// --password-stdin when scripted), or at the "Sign in now?" prompt in a
// terminal. fetch is stubbed; ~/.ixora is a temp dir.

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/constants.js")>(
    "../../src/lib/constants.js",
  );
  const dir = mkdtempSync(join(tmpdir(), "ixora-instances-signin-"));
  return {
    ...actual,
    IXORA_DIR: dir,
    ENV_FILE: join(dir, ".env"),
    COMPOSE_FILE: join(dir, "docker-compose.yml"),
    SYSTEMS_CONFIG: join(dir, "ixora-systems.yaml"),
  };
});

const confirmFn = vi.fn();
const inputFn = vi.fn();
const passwordFn = vi.fn();
vi.mock("@inquirer/prompts", () => ({
  confirm: confirmFn,
  input: inputFn,
  password: passwordFn,
  select: vi.fn(),
  checkbox: vi.fn(),
}));

const stdinSecretFn = vi.fn();
vi.mock("../../src/lib/agentos-admin.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/agentos-admin.js")>(
    "../../src/lib/agentos-admin.js",
  );
  return { ...actual, readStdinSecret: stdinSecretFn };
});

const { ENV_FILE, IXORA_DIR, IXORA_DIR_DISPLAY, SYSTEMS_CONFIG } = await import("../../src/lib/constants.js");
const { cmdInstancesAdd } = await import("../../src/commands/instances.js");
const { readSystems } = await import("../../src/lib/systems.js");

const KEY = "ixp_9HsNewKeyExampleExampleExampleExampleExa0bC4zZ";
const LOGIN = {
  access_token: "jwt-login",
  token_type: "bearer",
  expires_in: 900,
  sign_in_key: KEY,
  sign_in_key_id: "4f0c2b1e-8a4d-4c7e-9b1f-2d6e0a7c5b90",
  sign_in_key_expires_at: "2026-12-22T14:12:00Z",
  user: { name: "alice", role: "admin" },
};

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("instances add: sign in", () => {
  let bodies: unknown[];
  let logs: string[];
  let errors: string[];
  let ttyDesc: PropertyDescriptor | undefined;

  function setTTY(value: boolean): void {
    Object.defineProperty(process.stdin, "isTTY", { value, configurable: true });
  }

  function stubLogin(...responses: Response[]): void {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        expect(url).toBe("https://ixora-api.example.com/auth/login");
        bodies.push(JSON.parse(String(init?.body)));
        return responses.shift()!;
      }),
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    bodies = [];
    logs = [];
    errors = [];
    rmSync(join(IXORA_DIR, "cache"), { recursive: true, force: true });
    rmSync(SYSTEMS_CONFIG, { force: true });
    writeFileSync(ENV_FILE, "");
    ttyDesc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    setTTY(false);
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(strip(args.map(String).join(" ")));
    });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(strip(args.map(String).join(" ")));
    });
    vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
  });

  afterEach(() => {
    if (ttyDesc) Object.defineProperty(process.stdin, "isTTY", ttyDesc);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const add = (extra: Record<string, unknown> = {}) =>
    cmdInstancesAdd({ id: "prod", name: "Prod", url: "https://ixora-api.example.com", ...extra });

  it("--invite with --password-stdin registers, then signs in without a prompt", async () => {
    stdinSecretFn.mockResolvedValueOnce("correct horse battery");
    stubLogin(reply(200, LOGIN));

    await add({ invite: "ixc_9Hs1", passwordStdin: true });

    expect(bodies).toEqual([
      expect.objectContaining({ code: "ixc_9Hs1", password: "correct horse battery", client: "cli" }),
    ]);
    expect(readSystems().find((s) => s.id === "prod")).toMatchObject({ url: "https://ixora-api.example.com" });
    expect(readFileSync(ENV_FILE, "utf-8")).toContain(`SYSTEM_PROD_AGENTOS_KEY='${KEY}'`);
    expect(logs).toContain("==> Added instance prod (remote) → https://ixora-api.example.com");
    expect(logs).toContain(
      `==> Signed in to prod as alice (admin). Sign-in key SYSTEM_PROD_AGENTOS_KEY (expires 2026-12-22) stored in ${IXORA_DIR_DISPLAY}/.env (plaintext, mode 0600: no OS keyring is usable).`,
    );
    expect(confirmFn).not.toHaveBeenCalled();
  });

  it("in a terminal offers to sign in, then redeems the invite code with a chosen password", async () => {
    setTTY(true);
    confirmFn.mockResolvedValueOnce(true);
    passwordFn.mockResolvedValueOnce("ixc_9Hs1").mockResolvedValue("correct horse battery");
    stubLogin(
      reply(400, {
        detail: "Choose a password to redeem this code.",
        error_id: "password_required",
        name: "alice",
        role: "admin",
        purpose: "invite",
      }),
      reply(200, LOGIN),
    );

    await add();

    expect(confirmFn.mock.calls[0]?.[0]).toMatchObject({ message: "Sign in now?", default: true });
    // The code is typed at a masked prompt.
    expect(passwordFn.mock.calls[0]?.[0]).toMatchObject({
      message: "Invite code (blank to sign in with a password):",
      mask: "*",
    });
    expect(bodies).toEqual([
      expect.not.objectContaining({ password: expect.anything() }),
      expect.objectContaining({ code: "ixc_9Hs1", password: "correct horse battery" }),
    ]);
    expect(readFileSync(ENV_FILE, "utf-8")).toContain(KEY);
  });

  it("a blank invite code signs in with a user name and password", async () => {
    setTTY(true);
    confirmFn.mockResolvedValueOnce(true);
    passwordFn.mockResolvedValueOnce("").mockResolvedValueOnce("correct horse battery");
    inputFn.mockResolvedValueOnce("alice");
    stubLogin(reply(200, LOGIN));

    await add();

    expect(bodies).toEqual([expect.objectContaining({ name: "alice", password: "correct horse battery" })]);
  });

  it("declining the offer registers the instance with no credential", async () => {
    setTTY(true);
    confirmFn.mockResolvedValueOnce(false);
    stubLogin();

    await add();

    expect(bodies).toEqual([]);
    expect(readFileSync(ENV_FILE, "utf-8")).not.toContain("SYSTEM_PROD_AGENTOS_KEY");
  });

  it("--agentos-key-stdin stores the piped credential and does not offer to sign in", async () => {
    stdinSecretFn.mockResolvedValueOnce("agno_pat_piped\n");
    stubLogin();

    await add({ keyStdin: true });

    expect(stdinSecretFn).toHaveBeenCalledWith("--agentos-key-stdin");
    expect(readFileSync(ENV_FILE, "utf-8")).toContain("SYSTEM_PROD_AGENTOS_KEY='agno_pat_piped'");
    expect(logs).toContain(
      `  Credential SYSTEM_PROD_AGENTOS_KEY stored in ${IXORA_DIR_DISPLAY}/.env (plaintext, mode 0600: no OS keyring is usable)`,
    );
    expect(bodies).toEqual([]);
  });

  it("a bare --agentos-key prompts for the credential, masked", async () => {
    setTTY(true);
    passwordFn.mockResolvedValueOnce("agno_pat_typed");
    stubLogin();

    await add({ key: true });

    expect(passwordFn.mock.calls[0]?.[0]).toMatchObject({ mask: "*" });
    expect(readFileSync(ENV_FILE, "utf-8")).toContain("SYSTEM_PROD_AGENTOS_KEY='agno_pat_typed'");
    expect(confirmFn).not.toHaveBeenCalled();
  });

  it("a bare --agentos-key without a terminal says to pipe it", async () => {
    await expect(add({ key: true })).rejects.toThrow("exit 1");

    expect(errors.join("\n")).toContain("Pipe it with --agentos-key-stdin");
    expect(readSystems()).toEqual([]);
  });

  it("--password-stdin without --invite is refused before anything is written", async () => {
    await expect(add({ passwordStdin: true })).rejects.toThrow("exit 1");

    expect(errors.join("\n")).toContain("--password-stdin sets the new password for --invite");
    expect(readSystems().find((s) => s.id === "prod")).toBeUndefined();
  });

  it("a failed sign-in keeps the instance and says how to sign in later", async () => {
    stdinSecretFn.mockResolvedValueOnce("correct horse battery");
    stubLogin(reply(400, { detail: "Invalid code", error_id: "invalid_code" }));

    await expect(add({ invite: "ixc_used", passwordStdin: true })).rejects.toThrow("exit 1");

    expect(errors.join("\n")).toContain(
      "Error: The code is invalid, used, or expired. Ask an admin for a new one. (400 invalid_code)\n  The instance is added. Sign in with: ixora login -i prod",
    );
    expect(readSystems().find((s) => s.id === "prod")).toBeDefined();
  });
});
