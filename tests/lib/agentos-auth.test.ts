import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The credential rule, against the real SDK with fetch stubbed: a sign-in key
// (ixp_…) is exchanged at /auth/token and the JWT is the bearer; the JWT is
// cached 0600 and reused until 60 s before it expires; a 401 on a call made
// with it re-exchanges and retries exactly once; any other credential is sent
// as is.

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/constants.js")>(
    "../../src/lib/constants.js",
  );
  const dir = mkdtempSync(join(tmpdir(), "ixora-auth-"));
  return { ...actual, IXORA_DIR: dir, ENV_FILE: join(dir, ".env") };
});

const { IXORA_DIR } = await import("../../src/lib/constants.js");
const { getClient, resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext, setAgentOSContext } = await import("../../src/lib/agentos-context.js");
const { postAuth, readCachedJwt, writeCachedJwt } = await import("../../src/lib/agentos-auth.js");

const KEY = "ixp_signinkeyexampleexampleexampleexample0123456";
const PAT = "agno_pat_5vNq3XkR9tLm2WcY7bP0dJ4hF8sA1gE6uZ3iO5nK7qT";

function reply(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface Call {
  url: string;
  auth: string | undefined;
}

let calls: Call[];
let fetchMock: ReturnType<typeof vi.fn>;

function stubFetch(handler: (url: string, auth: string | undefined) => Response): void {
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
    calls.push({ url, auth });
    return handler(url, auth);
  });
  vi.stubGlobal("fetch", fetchMock);
}

function target(credential: string): void {
  setAgentOSContext({
    baseUrl: "https://prod.test",
    securityKey: credential,
    timeout: 60,
    instanceId: "prod",
    kind: "external",
  });
}

describe("credential exchange", () => {
  beforeEach(() => {
    calls = [];
    resetClient();
    clearAgentOSContext();
    rmSync(join(IXORA_DIR, "cache"), { recursive: true, force: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetClient();
    clearAgentOSContext();
  });

  it("exchanges a sign-in key and sends the JWT, caching it 0600", async () => {
    stubFetch((url) =>
      url.endsWith("/auth/token")
        ? reply(200, { access_token: "jwt-1", token_type: "bearer", expires_in: 900, user: { name: "bob", role: "member" } })
        : reply(200, []),
    );
    target(KEY);

    await getClient().request("GET", "/agents");

    expect(calls).toEqual([
      { url: "https://prod.test/auth/token", auth: `Bearer ${KEY}` },
      { url: "https://prod.test/agents", auth: "Bearer jwt-1" },
    ]);
    const dir = join(IXORA_DIR, "cache", "jwt");
    const [file] = readdirSync(dir);
    expect(file).toMatch(/^[0-9a-f]{16}\.json$/);
    expect(JSON.parse(readFileSync(join(dir, file!), "utf-8"))).toMatchObject({ access_token: "jwt-1" });
    expect(statSync(join(dir, file!)).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("reuses a cached JWT across clients until 60 s before it expires", async () => {
    writeCachedJwt(KEY, "jwt-cached", 900);
    stubFetch(() => reply(200, []));
    target(KEY);

    await getClient().request("GET", "/agents");
    resetClient();
    await getClient().request("GET", "/teams");

    expect(calls.map((c) => c.auth)).toEqual(["Bearer jwt-cached", "Bearer jwt-cached"]);
    writeCachedJwt(KEY, "jwt-stale", 59);
    expect(readCachedJwt(KEY)).toBeNull();
  });

  it("shares one exchange between clients that start together", async () => {
    stubFetch((url) =>
      url.endsWith("/auth/token")
        ? reply(200, { access_token: "jwt-1", token_type: "bearer", expires_in: 900, user: { name: "bob", role: "member" } })
        : reply(200, []),
    );
    target(KEY);

    const first = getClient().request("GET", "/agents");
    resetClient();
    await Promise.all([first, getClient().request("GET", "/teams")]);

    expect(calls.filter((c) => c.url.endsWith("/auth/token"))).toHaveLength(1);
    expect(calls.filter((c) => !c.url.endsWith("/auth/token")).map((c) => c.auth)).toEqual([
      "Bearer jwt-1",
      "Bearer jwt-1",
    ]);
  });

  it("sends any other credential as the bearer, with no exchange", async () => {
    stubFetch(() => reply(200, []));
    target(PAT);

    await getClient().request("GET", "/agents");

    expect(calls).toEqual([{ url: "https://prod.test/agents", auth: `Bearer ${PAT}` }]);
  });

  it("on a 401 drops the cache, exchanges once more, and retries once", async () => {
    writeCachedJwt(KEY, "jwt-old", 900);
    let agentsCalls = 0;
    stubFetch((url) => {
      if (url.endsWith("/auth/token")) {
        return reply(200, { access_token: "jwt-new", token_type: "bearer", expires_in: 900, user: { name: "bob", role: "member" } });
      }
      agentsCalls += 1;
      return agentsCalls === 1 ? reply(401, { detail: "Token has expired" }) : reply(200, [{ id: "a" }]);
    });
    target(KEY);

    const agents = await getClient().request<unknown[]>("GET", "/agents");

    expect(agents).toEqual([{ id: "a" }]);
    expect(calls.map((c) => [c.url.replace("https://prod.test", ""), c.auth])).toEqual([
      ["/agents", "Bearer jwt-old"],
      ["/auth/token", `Bearer ${KEY}`],
      ["/agents", "Bearer jwt-new"],
    ]);
    expect(readCachedJwt(KEY)).toBe("jwt-new");
  });

  it("retries only once: a second 401 reaches the caller", async () => {
    writeCachedJwt(KEY, "jwt-old", 900);
    stubFetch((url) =>
      url.endsWith("/auth/token")
        ? reply(200, { access_token: "jwt-new", token_type: "bearer", expires_in: 900, user: { name: "bob", role: "member" } })
        : reply(401, { detail: "Token has expired" }),
    );
    target(KEY);

    await expect(getClient().request("GET", "/agents")).rejects.toMatchObject({ status: 401 });
    expect(calls.filter((c) => c.url.endsWith("/agents"))).toHaveLength(2);
  });

  it("does not re-exchange on session_revoked", async () => {
    writeCachedJwt(KEY, "jwt-old", 900);
    stubFetch(() => reply(401, { detail: "Session revoked", error_id: "session_revoked" }));
    target(KEY);

    await expect(getClient().request("GET", "/agents")).rejects.toMatchObject({
      status: 401,
      errorId: "session_revoked",
    });
    expect(calls).toHaveLength(1);
  });

  it("a 401 on the exchange says to sign in again", async () => {
    stubFetch(() => reply(401, { detail: "Invalid credentials", error_id: "invalid_credentials" }));
    target(KEY);

    await expect(getClient().request("GET", "/agents")).rejects.toThrow(
      "Your sign-in on prod is no longer valid. Sign in again: ixora login -i prod",
    );
  });

  it("a 404 on the exchange names a pre-v1 image", async () => {
    stubFetch(() => reply(404, { detail: "Not Found" }));
    target(KEY);

    await expect(getClient().request("GET", "/agents")).rejects.toThrow(
      /^prod runs a pre-v1 image, which this CLI cannot sign in to\. See https:\/\//,
    );
    expect(calls).toHaveLength(1);
  });

  it("sends the key itself to an instance without auth (409 auth_disabled)", async () => {
    stubFetch((url) =>
      url.endsWith("/auth/token")
        ? reply(409, { detail: "Authentication is disabled", error_id: "auth_disabled" })
        : reply(200, []),
    );
    target(KEY);

    await getClient().request("GET", "/agents");

    expect(calls[1]).toEqual({ url: "https://prod.test/agents", auth: `Bearer ${KEY}` });
  });

  it.each([KEY, PAT])("sends nothing over plain http to a remote host (%s)", async (credential) => {
    stubFetch(() => reply(200, []));
    setAgentOSContext({ baseUrl: "http://prod.test", securityKey: credential, timeout: 60, instanceId: "prod", kind: "external" });

    await expect(getClient().request("GET", "/agents")).rejects.toThrow(
      /^Refusing to send credentials to prod\.test over plain HTTP/,
    );
    expect(calls).toEqual([]);
  });

  it("a refusal from an /auth route never carries the echoed input", async () => {
    const password = "correct-horse-battery-staple";
    stubFetch(() =>
      reply(422, { detail: [{ loc: ["body", "password"], msg: "String too long", input: password }] }),
    );

    const err = await postAuth("https://prod.test", "/auth/login", { body: { name: "bob", password } }).catch(
      (e: unknown) => e as Error,
    );

    expect((err as Error).message).toBe("password: String too long");
  });
});
