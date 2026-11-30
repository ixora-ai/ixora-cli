import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/constants.js")>(
    "../../src/lib/constants.js",
  );
  const dir = mkdtempSync(join(tmpdir(), "ixora-client-"));
  return { ...actual, IXORA_DIR: dir, ENV_FILE: join(dir, ".env") };
});

const { getClient, instanceLabel, resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext, setAgentOSContext } = await import("../../src/lib/agentos-context.js");

// instanceLabel: what mutating commands print as `… on <instance>`.

describe("instanceLabel", () => {
  afterEach(() => clearAgentOSContext());

  it("names a resolved instance by its id", () => {
    setAgentOSContext({ baseUrl: "http://localhost:18000", timeout: 60, instanceId: "local" });
    expect(instanceLabel()).toBe("local");
  });

  it.each([
    ["http://localhost:28000", "localhost:28000"],
    ["https://ixora.example.com/", "ixora.example.com"],
    ["not a url", "not a url"],
  ])("names a --url target %s by its host:port", (baseUrl, label) => {
    setAgentOSContext({ baseUrl, timeout: 60 });
    expect(instanceLabel()).toBe(label);
  });
});

// Automatic retries: the SDK re-sends a request after a 5xx, a 429 or a
// network error. Only GET and HEAD may be sent again; a POST, PUT, PATCH or
// DELETE is sent once, since the server may already have acted on it.

describe("retries", () => {
  const PAT = "agno_pat_5vNq3XkR9tLm2WcY7bP0dJ4hF8sA1gE6uZ3iO5nK7qT";
  const KEY = "ixp_signinkeyexampleexampleexampleexample0123456";

  function reply(status: number, body: unknown = {}): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  beforeEach(() => {
    // The SDK's backoff waits random() * delay: no wait.
    vi.spyOn(Math, "random").mockReturnValue(0);
    resetClient();
    setAgentOSContext({ baseUrl: "https://prod.test", securityKey: PAT, timeout: 60, instanceId: "prod" });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetClient();
    clearAgentOSContext();
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"] as const)("sends a %s once on a 500", async (method) => {
    const fetchMock = vi.fn(async () => reply(500, { detail: "boom" }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(getClient().request(method, "/agents/a/runs")).rejects.toMatchObject({ status: 500 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("sends a POST once on a network error", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(getClient().request("POST", "/agents/a/runs")).rejects.toThrow(/Network error/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("still retries a GET on a 500 and on a network error", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply(500))
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(reply(200, [{ id: "a" }]));
    vi.stubGlobal("fetch", fetchMock);
    await expect(getClient().request("GET", "/agents")).resolves.toEqual([{ id: "a" }]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("sends the credential on a POST", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => reply(200, { ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    await getClient().request("POST", "/agents/a/runs", { body: { message: "hi" } });
    const init = fetchMock.mock.calls[0]![1]!;
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${PAT}`);
    expect(init.body).toBe(JSON.stringify({ message: "hi" }));
  });

  it("sends a POST with a sign-in key's JWT, once", async () => {
    setAgentOSContext({ baseUrl: "https://prod.test", securityKey: KEY, timeout: 60, instanceId: "prod" });
    const auths: Array<string | undefined> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/auth/token")) {
        return reply(200, { access_token: "jwt-1", token_type: "bearer", expires_in: 900, user: { name: "devuser", role: "member" } });
      }
      auths.push((init?.headers as Record<string, string> | undefined)?.Authorization);
      return reply(500);
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(getClient().request("POST", "/agents/a/runs")).rejects.toMatchObject({ status: 500 });
    expect(auths).toEqual(["Bearer jwt-1"]);
  });
});
