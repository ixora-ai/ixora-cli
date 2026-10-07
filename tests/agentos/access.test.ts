import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLI_NAME, IXORA_DIR_DISPLAY } from "../../src/lib/constants.js";

// `ixora login`, `logout`, `whoami` and `ui` against the real SDK with fetch
// stubbed, on an external instance `prod` registered in a temp ~/.ixora.

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/constants.js")>(
    "../../src/lib/constants.js",
  );
  const dir = mkdtempSync(join(tmpdir(), "ixora-access-"));
  return {
    ...actual,
    IXORA_DIR: dir,
    ENV_FILE: join(dir, ".env"),
    COMPOSE_FILE: join(dir, "docker-compose.yml"),
    SYSTEMS_CONFIG: join(dir, "ixora-systems.yaml"),
  };
});

// A 1.x CLI asks the server for its version (GET /info) alongside a runtime
// command; that check has its own test (preaction-version.test.ts) and would
// add a request to every fetch this file asserts on.
vi.mock("../../src/lib/version-gate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/version-gate.js")>()),
  startServerVersionCheck: () => async () => {},
}));

const passwordFn = vi.fn();
const inputFn = vi.fn();
vi.mock("@inquirer/prompts", () => ({
  password: passwordFn,
  input: inputFn,
  confirm: vi.fn(),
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

const execaFn = vi.fn();
vi.mock("execa", () => ({ execa: execaFn }));

// A stack instance resolves from running containers; a test that needs one sets this.
let stackTarget: import("../../src/lib/agentos-context.js").ResolvedAgentOSContext | undefined;
vi.mock("../../src/lib/agentos-resolver.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/agentos-resolver.js")>();
  return {
    ...actual,
    resolveAgentOSTargetOrExit: async (
      ...args: Parameters<typeof actual.resolveAgentOSTargetOrExit>
    ) => stackTarget ?? actual.resolveAgentOSTargetOrExit(...args),
  };
});

const { ENV_FILE, IXORA_DIR, SYSTEMS_CONFIG } = await import("../../src/lib/constants.js");
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");
const { readCachedJwt, writeCachedJwt } = await import("../../src/lib/agentos-auth.js");
const { keyringDelete, resolveRef, sealIfAvailable } = await import("../../src/lib/secrets.js");

const KEY = "ixp_2mWcExampleExampleExampleExampleExample0aB3xY";
const NEW_KEY = "ixp_9HsNewKeyExampleExampleExampleExampleExa0bC4zZ";
const PAT = "agno_pat_5vNq3XkR9tLm2WcY7bP0dJ4hF8sA1gE6uZ3iO5nK7qT";

const MEMBER_SCOPES = [
  "agents:read", "agents:run", "teams:read", "teams:run", "workflows:read", "workflows:run",
  "config:read", "sessions:read", "sessions:write", "sessions:delete", "memories:read",
  "memories:write", "memories:delete", "schedules:read", "schedules:write", "schedules:delete",
  "approvals:read", "approvals:write", "traces:read", "components:read", "components:write",
  "knowledge:read", "learnings:read", "service_accounts:read", "service_accounts:write",
  "service_accounts:delete", "connections:read", "connections:write", "connections:delete",
  "connections:run", "skills:read", "skills:write", "skills:delete",
];

const LOGIN = {
  access_token: "jwt-login",
  token_type: "bearer",
  expires_in: 900,
  sign_in_key: NEW_KEY,
  sign_in_key_id: "4f0c2b1e-8a4d-4c7e-9b1f-2d6e0a7c5b90",
  sign_in_key_expires_at: "2026-12-22T14:12:00Z",
  user: { name: "bob", role: "member" },
};

function reply(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface Call {
  method: string;
  path: string;
  auth?: string;
  body?: unknown;
}

let calls: Call[];

function stubFetch(routes: Record<string, (call: Call) => Response>): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("https://prod.test", "");
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const call: Call = {
        method: init?.method ?? "GET",
        path,
        auth: headers.Authorization,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      };
      calls.push(call);
      const route = routes[`${call.method} ${path}`];
      if (!route) throw new Error(`unexpected ${call.method} ${path}`);
      return route(call);
    }),
  );
}

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

/** A whoami line as outputDetail pads it: the longest label is "Default connection". */
const detail = (label: string, value: string) => `${`${label}:`.padEnd(20)} ${value}`;

function setTTY(value: boolean): () => void {
  const desc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value, configurable: true });
  return () => {
    if (desc) Object.defineProperty(process.stdin, "isTTY", desc);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  };
}

describe("access commands", () => {
  let out: string[];
  let err: string[];
  let restoreTTY: () => void;

  const stdout = () => strip(out.join(""));
  const stderr = () => strip(err.join(""));

  async function run(...args: string[]): Promise<void> {
    try {
      await createProgram().parseAsync(["node", "ixora", ...args]);
    } catch (e) {
      if (!(e instanceof Error && e.message === "__exit__")) throw e;
    }
  }

  beforeEach(() => {
    calls = [];
    out = [];
    err = [];
    stackTarget = undefined;
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    rmSync(join(IXORA_DIR, "cache"), { recursive: true, force: true });
    writeFileSync(
      SYSTEMS_CONFIG,
      "systems:\n  - id: prod\n    name: 'Prod'\n    kind: external\n    url: 'https://prod.test'\n",
    );
    writeFileSync(ENV_FILE, `SYSTEM_PROD_AGENTOS_KEY='${KEY}'\n`);
    vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => {
      out.push(String(s));
      return true;
    }) as never);
    vi.spyOn(process.stderr, "write").mockImplementation(((s: string) => {
      err.push(String(s));
      return true;
    }) as never);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
    restoreTTY = setTTY(false);
  });

  afterEach(() => {
    restoreTTY();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  describe("login", () => {
    it("signs in by password from stdin and stores the sign-in key and its JWT", async () => {
      stdinSecretFn.mockResolvedValueOnce("correct horse battery");
      stubFetch({ "POST /auth/login": () => reply(200, LOGIN) });

      await run("login", "-i", "prod", "--user", "bob", "--password-stdin", "-o", "table");

      expect(calls).toEqual([
        {
          method: "POST",
          path: "/auth/login",
          auth: undefined,
          body: { name: "bob", password: "correct horse battery", client: "cli", label: hostname().slice(0, 64) },
        },
      ]);
      expect(readFileSync(ENV_FILE, "utf-8")).toContain(`SYSTEM_PROD_AGENTOS_KEY='${NEW_KEY}'`);
      expect(readCachedJwt(NEW_KEY)).toBe("jwt-login");
      expect(stderr()).toBe(
        `Success: Signed in to prod as bob (member). Sign-in key SYSTEM_PROD_AGENTOS_KEY (expires 2026-12-22) stored in ${IXORA_DIR_DISPLAY}/.env (plaintext, mode 0600: no OS keyring is usable).\n`,
      );
      expect(stdout()).toBe("");
    });

    it("stores the sign-in key in the OS keyring when one is usable", async () => {
      vi.mocked(sealIfAvailable).mockImplementationOnce((account) => `ref+keyring://${account}`);
      stdinSecretFn.mockResolvedValueOnce("correct horse battery");
      stubFetch({ "POST /auth/login": () => reply(200, LOGIN) });

      await run("login", "-i", "prod", "--user", "bob", "--password-stdin", "-o", "table");

      expect(sealIfAvailable).toHaveBeenCalledWith("SYSTEM_PROD_AGENTOS_KEY", NEW_KEY);
      const env = readFileSync(ENV_FILE, "utf-8");
      expect(env).toContain("SYSTEM_PROD_AGENTOS_KEY='ref+keyring://SYSTEM_PROD_AGENTOS_KEY'");
      expect(env).not.toContain(NEW_KEY);
      expect(stderr()).toContain("Sign-in key SYSTEM_PROD_AGENTOS_KEY (expires 2026-12-22) stored in the OS keyring.");
    });

    it("with -o json reports the sign-in without the key or the JWT", async () => {
      stdinSecretFn.mockResolvedValueOnce("correct horse battery");
      stubFetch({ "POST /auth/login": () => reply(200, LOGIN) });

      await run("login", "-i", "prod", "--user", "bob", "--password-stdin", "--label", "ci", "-o", "json");

      expect(calls[0]?.body).toMatchObject({ label: "ci" });
      expect(JSON.parse(stdout())).toEqual({
        instance: "prod",
        user: { name: "bob", role: "member" },
        sign_in_key_id: LOGIN.sign_in_key_id,
        sign_in_key_expires_at: LOGIN.sign_in_key_expires_at,
        env_key: "SYSTEM_PROD_AGENTOS_KEY",
      });
      expect(stdout()).not.toContain(NEW_KEY);
      expect(stdout()).not.toContain("jwt-login");
    });

    it("redeems an invite code: password_required, then a chosen password", async () => {
      restoreTTY();
      restoreTTY = setTTY(true);
      passwordFn.mockResolvedValue("correct horse battery");
      let attempt = 0;
      stubFetch({
        "POST /auth/login": () =>
          ++attempt === 1
            ? reply(400, {
                detail: "Choose a password to redeem this code.",
                error_id: "password_required",
                name: "alice",
                role: "admin",
                purpose: "invite",
              })
            : reply(200, { ...LOGIN, user: { name: "alice", role: "admin" } }),
      });

      await run("login", "-i", "prod", "--invite", "ixc_code", "-o", "table");

      expect(calls.map((c) => c.body)).toEqual([
        { code: "ixc_code", client: "cli", label: hostname().slice(0, 64) },
        { code: "ixc_code", password: "correct horse battery", client: "cli", label: hostname().slice(0, 64) },
      ]);
      expect(passwordFn.mock.calls.map((c) => c[0].message)).toEqual([
        "Choose a password (12+ characters):",
        "Confirm password:",
      ]);
      const validate = passwordFn.mock.calls[0]?.[0].validate as (v: string) => true | string;
      expect(validate("short")).toBe("Use 12 to 1024 characters.");
      expect(stderr()).toContain("Invited as alice (admin) on prod.\n");
      expect(stderr()).toContain("Signed in to prod as alice (admin).");
    });

    it("a bare --invite asks for the code at a masked prompt", async () => {
      restoreTTY();
      restoreTTY = setTTY(true);
      passwordFn.mockResolvedValueOnce("ixc_code");
      stubFetch({ "POST /auth/login": () => reply(200, LOGIN) });

      await run("login", "-i", "prod", "--invite", "-o", "table");

      expect(passwordFn.mock.calls[0]?.[0]).toMatchObject({ message: "Code (ixc_…):", mask: "*" });
      expect(calls[0]?.body).toMatchObject({ code: "ixc_code" });
    });

    it("--invite-stdin with --password-stdin reads the code, then the password, from stdin", async () => {
      stdinSecretFn.mockResolvedValueOnce("ixc_code\ncorrect horse battery");
      stubFetch({ "POST /auth/login": () => reply(200, LOGIN) });

      await run("login", "-i", "prod", "--invite-stdin", "--password-stdin", "-o", "table");

      expect(stdinSecretFn).toHaveBeenCalledTimes(1);
      expect(calls[0]?.body).toMatchObject({ code: "ixc_code", password: "correct horse battery" });
    });

    it("a confirm that does not match starts over from the first password", async () => {
      restoreTTY();
      restoreTTY = setTTY(true);
      // A typo in the first entry: the confirm can never match it, so both are asked again.
      passwordFn
        .mockResolvedValueOnce("correct horse batterx")
        .mockResolvedValueOnce("correct horse battery")
        .mockResolvedValueOnce("correct horse battery")
        .mockResolvedValueOnce("correct horse battery");
      let attempt = 0;
      stubFetch({
        "POST /auth/login": () =>
          ++attempt === 1
            ? reply(400, {
                detail: "Choose a password to redeem this code.",
                error_id: "password_required",
                name: "bob",
                role: "member",
                purpose: "invite",
              })
            : reply(200, LOGIN),
      });

      await run("login", "-i", "prod", "--invite", "ixc_code", "-o", "table");

      expect(passwordFn.mock.calls.map((c) => c[0].message)).toEqual([
        "Choose a password (12+ characters):",
        "Confirm password:",
        "Choose a password (12+ characters):",
        "Confirm password:",
      ]);
      expect(stderr()).toContain("The passwords do not match. Choose it again.\n");
      expect(calls[1]?.body).toMatchObject({ code: "ixc_code", password: "correct horse battery" });
    });

    it("an invite code with --password-stdin sets the password in one request", async () => {
      stdinSecretFn.mockResolvedValueOnce("correct horse battery");
      stubFetch({ "POST /auth/login": () => reply(200, LOGIN) });

      await run("login", "-i", "prod", "--invite", "ixc_code", "--password-stdin", "-o", "json");

      expect(calls).toHaveLength(1);
      expect(calls[0]?.body).toMatchObject({ code: "ixc_code", password: "correct horse battery" });
    });

    it("a used or expired code says to ask an admin", async () => {
      stubFetch({
        "POST /auth/login": () => reply(400, { detail: "Invalid code", error_id: "invalid_code" }),
      });

      await run("login", "-i", "prod", "--invite", "ixc_used");

      expect(stderr()).toBe(
        "Error: The code is invalid, used, or expired. Ask an admin for a new one. (400 invalid_code)\n",
      );
      expect(process.exitCode).toBe(1);
      expect(readFileSync(ENV_FILE, "utf-8")).toContain(KEY);
    });

    it("refuses a --url target: the key needs an instance to live under", async () => {
      await run("login", "--url", "https://prod.test", "--user", "bob", "--password-stdin");

      expect(stderr()).toContain("pass -i <id> instead of --url");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("credential overrides", () => {
    it("--key-stdin reads the credential from stdin; logout then keeps the stored key", async () => {
      stdinSecretFn.mockResolvedValueOnce(NEW_KEY);
      writeCachedJwt(NEW_KEY, "jwt-new", 900);
      stubFetch({ "POST /auth/logout": () => reply(204) });

      await run("logout", "-i", "prod", "--key-stdin", "-o", "table");

      expect(stdinSecretFn).toHaveBeenCalledWith("--key-stdin");
      expect(calls[0]?.auth).toBe(`Bearer ${NEW_KEY}`);
      expect(readFileSync(ENV_FILE, "utf-8")).toContain(`SYSTEM_PROD_AGENTOS_KEY='${KEY}'`);
      expect(stderr()).toBe("Success: Signed out of prod: sign-in key revoked.\n");
    });

    it("IXORA_KEY supplies the credential when no flag does", async () => {
      vi.stubEnv("IXORA_KEY", PAT);
      stubFetch({
        "GET /auth/me": () =>
          reply(200, { user_id: "sa:ci", name: "bob", kind: "service_account", role: "member", scopes: [], service_account: null, sign_in_key: null, default_connection: null }),
      });

      await run("whoami", "-i", "prod", "-o", "json");
      vi.unstubAllEnvs();

      expect(calls[0]?.auth).toBe(`Bearer ${PAT}`);
    });

    it("refuses --key with --key-stdin", async () => {
      await run("whoami", "-i", "prod", "--key", PAT, "--key-stdin");

      expect(stderr()).toContain("Pass --key or --key-stdin, not both.");
      expect(calls).toEqual([]);
    });
  });

  describe("logout", () => {
    it("revokes the sign-in key, then removes it from .env and the JWT cache", async () => {
      writeCachedJwt(KEY, "jwt-old", 900);
      stubFetch({ "POST /auth/logout": () => reply(204) });

      await run("logout", "-i", "prod", "-o", "table");

      expect(calls).toEqual([{ method: "POST", path: "/auth/logout", auth: `Bearer ${KEY}`, body: undefined }]);
      expect(readFileSync(ENV_FILE, "utf-8")).not.toContain("SYSTEM_PROD_AGENTOS_KEY");
      expect(readCachedJwt(KEY)).toBeNull();
      expect(stderr()).toBe(
        `Success: Signed out of prod: sign-in key revoked and removed.\n`,
      );
    });

    it("deletes the OS keyring entry of a keyring-stored key", async () => {
      writeFileSync(ENV_FILE, "SYSTEM_PROD_AGENTOS_KEY='ref+keyring://SYSTEM_PROD_AGENTOS_KEY'\n");
      vi.mocked(resolveRef).mockImplementation(() => KEY);
      stubFetch({ "POST /auth/logout": () => reply(204) });

      await run("logout", "-i", "prod", "-o", "table");
      vi.mocked(resolveRef).mockReset();

      expect(calls[0]?.auth).toBe(`Bearer ${KEY}`);
      expect(keyringDelete).toHaveBeenCalledWith("SYSTEM_PROD_AGENTOS_KEY");
      expect(readFileSync(ENV_FILE, "utf-8")).not.toContain("SYSTEM_PROD_AGENTOS_KEY");
    });

    it("on a stack instance, says that a restart issues a new admin sign-in key", async () => {
      stackTarget = { baseUrl: "https://prod.test", securityKey: KEY, timeout: 60, instanceId: "default", kind: "stack" };
      writeFileSync(ENV_FILE, `SYSTEM_DEFAULT_AGENTOS_KEY='${KEY}'\n`);
      stubFetch({ "POST /auth/logout": () => reply(204) });

      await run("logout", "-o", "table");

      expect(readFileSync(ENV_FILE, "utf-8")).not.toContain("SYSTEM_DEFAULT_AGENTOS_KEY");
      expect(stderr()).toBe(
        `Success: Signed out of default: sign-in key revoked and removed. \`${CLI_NAME} stack restart\` issues a new admin sign-in key.\n`,
      );
    });

    it("refuses a service-account token", async () => {
      writeFileSync(ENV_FILE, `SYSTEM_PROD_AGENTOS_KEY='${PAT}'\n`);

      await run("logout", "-i", "prod");

      expect(stderr()).toContain("is not a sign-in key");
      expect(calls).toEqual([]);
      expect(process.exitCode).toBe(1);
    });
  });

  describe("whoami", () => {
    it("shows a member signed in with a cli key", async () => {
      stubFetch({
        "POST /auth/token": () =>
          reply(200, { access_token: "jwt-1", token_type: "bearer", expires_in: 900, user: { name: "bob", role: "member" } }),
        "GET /auth/me": () =>
          reply(200, {
            user_id: "bob",
            name: "bob",
            kind: "user",
            role: "member",
            scopes: MEMBER_SCOPES,
            service_account: null,
            sign_in_key: {
              id: "k1",
              kind: "cli",
              label: "bob-thinkpad",
              prefix: "ixp_2mWc",
              expires_at: "2026-12-22T14:12:00Z",
            },
            default_connection: null,
          }),
      });

      await run("whoami", "-i", "prod", "-o", "table");

      expect(calls.find((c) => c.path === "/auth/me")?.auth).toBe("Bearer jwt-1");
      const lines = stdout().split("\n");
      expect(lines).toContain(detail("User", "bob"));
      expect(lines).toContain(detail("Kind", "user"));
      expect(lines).toContain(detail("Role", "member"));
      expect(lines).toContain(detail("Scopes", "33 (agents:read agents:run teams:read … skills:write skills:delete; `--json` lists all)"));
      expect(lines).toContain(detail("Default connection", "(none: set one with `ixora connections default <name>`)"));
      expect(lines).toContain(detail("Signed in with", "cli key ixp_2mWc… (bob-thinkpad), expires 2026-12-22"));
    });

    it("shows an admin's role and the admin scope", async () => {
      stubFetch({
        "POST /auth/token": () =>
          reply(200, { access_token: "jwt-1", token_type: "bearer", expires_in: 900, user: { name: "admin", role: "admin" } }),
        "GET /auth/me": () =>
          reply(200, {
            user_id: "admin",
            name: "admin",
            kind: "user",
            role: "admin",
            scopes: ["agent_os:admin"],
            service_account: null,
            sign_in_key: { id: "k1", kind: "bootstrap", label: "bootstrap", prefix: "ixp_2mWc", expires_at: null },
            default_connection: null,
          }),
      });

      await run("whoami", "-i", "prod", "-o", "table");

      const lines = stdout().split("\n");
      expect(lines).toContain(detail("Role", "admin"));
      expect(lines).toContain(detail("Scopes", "agent_os:admin"));
      expect(lines.some((l) => l.startsWith("Owner role:"))).toBe(false);
    });

    it("shows a service account's role, its owner's role, and its own scopes", async () => {
      stubFetch({
        "GET /auth/me": () =>
          reply(200, {
            user_id: "sa:ci-nightly",
            name: "bob",
            kind: "service_account",
            role: "member",
            scopes: ["agents:run", "sessions:read"],
            service_account: { id: "3f0c", name: "ci-nightly", expires_at: 1792764600, role: "ops" },
            sign_in_key: null,
            default_connection: "prod-ro",
          }),
      });

      await run("--url", "https://prod.test", "--key", PAT, "whoami", "-o", "table");

      expect(calls[0]?.auth).toBe(`Bearer ${PAT}`);
      const lines = stdout().split("\n");
      expect(lines).toEqual([
        detail("User", "sa:ci-nightly"),
        detail("Kind", "service account (owner bob)"),
        detail("Role", "ops"),
        detail("Owner role", "member"),
        detail("Scopes", "agents:run, sessions:read"),
        detail("Default connection", "prod-ro (bob's)"),
        detail("Signed in with", "agno_pat_… (ci-nightly), expires 2026-10-23"),
        "",
      ]);
      expect(lines).toContain(detail("Default connection", "prod-ro (bob's)"));
      expect(lines).toContain(detail("Signed in with", "agno_pat_… (ci-nightly), expires 2026-10-23"));
      expect(stdout()).not.toContain(PAT.slice(9, 12));
    });

    it("says a service account minted before roles holds none", async () => {
      stubFetch({
        "GET /auth/me": () =>
          reply(200, {
            user_id: "sa:ci-nightly",
            name: "bob",
            kind: "service_account",
            role: "member",
            scopes: ["agents:run"],
            service_account: { id: "3f0c", name: "ci-nightly", expires_at: null, role: null },
            sign_in_key: null,
            default_connection: null,
          }),
      });

      await run("--url", "https://prod.test", "--key", PAT, "whoami", "-o", "table");

      const lines = stdout().split("\n");
      expect(lines).toContain(detail("Role", "(none: minted before roles)"));
      expect(lines).toContain(detail("Owner role", "member"));
    });
  });

  describe("ui", () => {
    it("opens a single-use sign-in link", async () => {
      writeCachedJwt(KEY, "jwt-1", 900);
      execaFn.mockResolvedValueOnce({});
      stubFetch({
        "POST /auth/login-links": () => reply(201, { code: "ixc_abc", expires_at: "2026-09-23T14:01:00Z" }),
      });

      await run("ui", "-i", "prod", "--ui-url", "https://ui.test/", "-o", "table");

      const url = "https://ui.test/login#code=ixc_abc&endpoint=https%3A%2F%2Fprod.test";
      expect(execaFn.mock.calls[0]?.[1]).toContain(url);
      expect(stderr()).toBe(
        "Success: Opened https://ui.test/login#code=ixc_…&endpoint=https%3A%2F%2Fprod.test (single use, expires in 60 s)\n",
      );
    });

    it("prints the link when no browser opens", async () => {
      writeCachedJwt(KEY, "jwt-1", 900);
      execaFn.mockRejectedValueOnce(new Error("no opener"));
      stubFetch({
        "POST /auth/login-links": () => reply(201, { code: "ixc_abc", expires_at: "2026-09-23T14:01:00Z" }),
      });

      await run("ui", "-i", "prod", "--ui-url", "https://ui.test", "-o", "table");

      expect(stdout()).toBe("https://ui.test/login#code=ixc_abc&endpoint=https%3A%2F%2Fprod.test\n");
      expect(stderr()).toContain("Could not open a browser");
    });

    it("with -o json shows the link with its code redacted", async () => {
      writeCachedJwt(KEY, "jwt-1", 900);
      execaFn.mockResolvedValueOnce({});
      stubFetch({
        "POST /auth/login-links": () => reply(201, { code: "ixc_abc", expires_at: "2026-09-23T14:01:00Z" }),
      });

      await run("ui", "-i", "prod", "--ui-url", "https://ui.test", "-o", "json");

      expect(JSON.parse(stdout())).toEqual({
        url: "https://ui.test/login#code=ixc_…&endpoint=https%3A%2F%2Fprod.test",
        expires_at: "2026-09-23T14:01:00Z",
        opened: true,
      });
      expect(stdout()).not.toContain("ixc_abc");
    });

    it("--print-url prints the live link and opens no browser", async () => {
      writeCachedJwt(KEY, "jwt-1", 900);
      stubFetch({
        "POST /auth/login-links": () => reply(201, { code: "ixc_abc", expires_at: "2026-09-23T14:01:00Z" }),
      });

      await run("ui", "-i", "prod", "--ui-url", "https://ui.test", "--print-url", "-o", "json");

      expect(execaFn).not.toHaveBeenCalled();
      expect(JSON.parse(stdout())).toMatchObject({
        url: "https://ui.test/login#code=ixc_abc&endpoint=https%3A%2F%2Fprod.test",
        opened: false,
      });
    });

    it("refuses a plain-http UI address on another host", async () => {
      await run("ui", "-i", "prod", "--ui-url", "http://ui.test");

      expect(stderr()).toContain("Refusing to send credentials to ui.test over plain HTTP");
      expect(calls).toEqual([]);
      expect(process.exitCode).toBe(1);
    });

    it("needs --ui-url for an instance that is not a stack", async () => {
      await run("ui", "-i", "prod");

      expect(stderr()).toContain("Pass --ui-url <url>");
      expect(calls).toEqual([]);
      expect(process.exitCode).toBe(1);
    });
  });
});
