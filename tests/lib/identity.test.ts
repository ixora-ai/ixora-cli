import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import chalk from "chalk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Who the CLI is signed in as, read from the JWT cached for the credential (no
// network call), and the dim line runtime commands print under their output.

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/constants.js")>(
    "../../src/lib/constants.js",
  );
  const dir = mkdtempSync(join(tmpdir(), "ixora-identity-"));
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

const agentsList = vi.fn(async () => []);
vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    agents = { list: agentsList };
    // The table of `agents list` reads GET /agents:runtime: the same stub.
    request = () => agentsList();
  }
  return { AgentOSClient };
});

const { IXORA_DIR, ENV_FILE, SYSTEMS_CONFIG } = await import("../../src/lib/constants.js");
const { cachedIdentity, writeCachedJwt } = await import("../../src/lib/agentos-auth.js");
const { identityCell, identityLine, signedInAs } = await import("../../src/lib/identity.js");
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");

const KEY = "ixp_signinkeyexampleexampleexampleexample0123456";
const PAT = "agno_pat_5vNq3XkR9tLm2WcY7bP0dJ4hF8sA1gE6uZ3iO5nK7qT";

/** An unsigned JWT with these claims: the helper never checks the signature. */
function jwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "HS256", typ: "JWT" })}.${part(claims)}.c2lnbmF0dXJl`;
}

function resetCache(): void {
  rmSync(join(IXORA_DIR, "cache"), { recursive: true, force: true });
}

describe("cachedIdentity", () => {
  beforeEach(resetCache);

  it("reads sub and role from the cached token", () => {
    writeCachedJwt(KEY, jwt({ sub: "devuser", role: "member", scopes: [] }), 900);
    expect(cachedIdentity(KEY)).toEqual({ name: "devuser", role: "member" });
  });

  it("reads an expired token too: it is a display hint", () => {
    writeCachedJwt(KEY, jwt({ sub: "admin", role: "admin" }), -3600);
    expect(cachedIdentity(KEY)).toEqual({ name: "admin", role: "admin" });
  });

  it("returns null for a token that does not decode", () => {
    writeCachedJwt(KEY, "not-a-jwt", 900);
    expect(cachedIdentity(KEY)).toBeNull();
    writeCachedJwt(KEY, "a.bm90IGpzb24.c", 900);
    expect(cachedIdentity(KEY)).toBeNull();
    writeCachedJwt(KEY, jwt({ sub: "devuser" }), 900);
    expect(cachedIdentity(KEY)).toBeNull();
  });

  it("returns null for an unreadable cache file", () => {
    writeCachedJwt(KEY, jwt({ sub: "devuser", role: "member" }), 900);
    const dir = join(IXORA_DIR, "cache", "jwt");
    for (const file of readdirSync(dir)) writeFileSync(join(dir, file), "{");
    expect(cachedIdentity(KEY)).toBeNull();
  });

  it("returns null when nothing is cached", () => {
    expect(cachedIdentity(KEY)).toBeNull();
  });
});

describe("signedInAs and its renderings", () => {
  const level = chalk.level;
  beforeEach(resetCache);
  afterEach(() => {
    chalk.level = level;
  });

  it("classifies the credential", () => {
    writeCachedJwt(KEY, jwt({ sub: "devuser", role: "member" }), 900);
    expect(signedInAs(undefined)).toBeNull();
    expect(signedInAs(KEY)).toEqual({ name: "devuser", role: "member", kind: "user" });
    expect(signedInAs(PAT)).toEqual({ name: null, role: null, kind: "service_account" });
    expect(signedInAs("some-other-key")).toEqual({ name: null, role: null, kind: null });
    resetCache();
    expect(signedInAs(KEY)).toEqual({ name: null, role: null, kind: "user" });
  });

  it("renders the USER cell and the identity line", () => {
    chalk.level = 0;
    const member = { name: "devuser", role: "member", kind: "user" } as const;
    expect(identityCell(member)).toBe("devuser · member");
    expect(identityCell({ name: null, role: null, kind: "service_account" })).toBe("sa token");
    expect(identityCell({ name: null, role: null, kind: "user" })).toBe("signed in");
    expect(identityCell(null)).toBe("not signed in");
    expect(identityLine("prod", member)).toBe("prod · devuser · member");
    expect(identityLine("prod", { name: null, role: null, kind: "service_account" })).toBe(
      "prod · service account token",
    );
    expect(identityLine("prod", { name: null, role: null, kind: "user" })).toBe("prod · signed in");
    expect(identityLine("prod", null)).toBe("prod · not signed in");
  });

  it("styles admin bold yellow and leaves member plain", () => {
    chalk.level = 1;
    const admin = { name: "admin", role: "admin", kind: "user" } as const;
    expect(identityCell(admin)).toBe(`admin · ${chalk.yellow.bold("admin")}`);
    expect(identityLine("prod", admin)).toBe(`${chalk.dim("prod · admin ·")} ${chalk.yellow.bold("admin")}`);
    expect(identityLine("prod", { name: "devuser", role: "member", kind: "user" })).toBe(
      `${chalk.dim("prod · devuser ·")} member`,
    );
  });
});

describe("the identity line on runtime commands", () => {
  const tty = { stdout: process.stdout.isTTY, stderr: process.stderr.isTTY };
  const level = chalk.level;
  let stderr: string[];
  let onExit: (() => void)[];

  /** Run a command, then the exit listeners it registered, as the process would. */
  async function run(...args: string[]): Promise<string> {
    await createProgram().parseAsync(["node", "ixora", ...args]);
    for (const listener of onExit.splice(0)) listener();
    return stderr.join("");
  }

  beforeEach(() => {
    resetCache();
    resetClient();
    clearAgentOSContext();
    chalk.level = 0;
    process.stdout.isTTY = true;
    process.stderr.isTTY = true;
    delete process.env.IXORA_NO_IDENTITY;
    writeFileSync(
      SYSTEMS_CONFIG,
      "systems:\n  - id: prod\n    name: 'Prod'\n    kind: external\n    url: 'http://prod.test'\n",
    );
    writeFileSync(ENV_FILE, `SYSTEM_PROD_AGENTOS_KEY='${KEY}'\n`);
    writeCachedJwt(KEY, jwt({ sub: "devuser", role: "member" }), 900);
    stderr = [];
    vi.spyOn(process.stderr, "write").mockImplementation((s) => {
      stderr.push(String(s));
      return true;
    });
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    onExit = [];
    const once = process.once.bind(process);
    vi.spyOn(process, "once").mockImplementation(((event: string, listener: () => void) => {
      if (event === "exit") onExit.push(listener);
      else once(event, listener);
      return process;
    }) as typeof process.once);
  });

  afterEach(() => {
    process.stdout.isTTY = tty.stdout;
    process.stderr.isTTY = tty.stderr;
    chalk.level = level;
    delete process.env.IXORA_NO_IDENTITY;
    vi.restoreAllMocks();
  });

  it("names the instance, the user, and the role after the output", async () => {
    const order: string[] = [];
    agentsList.mockImplementationOnce(async () => {
      order.push("output");
      return [];
    });
    await createProgram().parseAsync(["node", "ixora", "agents", "list"]);
    expect(stderr.join("")).not.toContain("devuser");
    order.push("exit");
    for (const listener of onExit.splice(0)) listener();
    expect(order).toEqual(["output", "exit"]);
    expect(stderr.at(-1)).toBe("prod · devuser · member\n");
  });

  it("names who ran a command that failed", async () => {
    agentsList.mockRejectedValueOnce(new Error("forbidden"));
    await expect(createProgram().parseAsync(["node", "ixora", "agents", "list"])).rejects.toThrow();
    for (const listener of onExit.splice(0)) listener();
    expect(stderr.at(-1)).toBe("prod · devuser · member\n");
  });

  it("reads the token the command itself cached", async () => {
    resetCache();
    agentsList.mockImplementationOnce(async () => {
      writeCachedJwt(KEY, jwt({ sub: "devuser", role: "admin" }), 900);
      return [];
    });
    expect(await run("agents", "list")).toContain("prod · devuser · admin");
  });

  it("says a service-account token is in use", async () => {
    writeFileSync(ENV_FILE, `SYSTEM_PROD_AGENTOS_KEY='${PAT}'\n`);
    await run("agents", "list");
    expect(stderr.at(-1)).toBe("prod · service account token\n");
  });

  it("says signed in when no token is cached, without a network call of its own", async () => {
    resetCache();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await run("agents", "list");
    expect(stderr.at(-1)).toBe("prod · signed in\n");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("is absent when stdout is piped", async () => {
    process.stdout.isTTY = false;
    expect(await run("agents", "list")).not.toContain("devuser");
  });

  it("is absent with -o json in a terminal", async () => {
    expect(await run("agents", "list", "-o", "json")).not.toContain("devuser");
  });

  it("is absent when stderr is not a terminal", async () => {
    process.stderr.isTTY = false;
    expect(await run("agents", "list")).not.toContain("devuser");
  });

  it("is off with IXORA_NO_IDENTITY=1", async () => {
    process.env.IXORA_NO_IDENTITY = "1";
    expect(await run("agents", "list")).not.toContain("devuser");
  });
});
