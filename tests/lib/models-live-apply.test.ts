import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The live-apply helper against the real SDK with fetch stubbed, so the
// credential rule (a sign-in key is exchanged, never sent) applies here too.

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/constants.js")>(
    "../../src/lib/constants.js",
  );
  const dir = mkdtempSync(join(tmpdir(), "ixora-live-apply-"));
  return { ...actual, IXORA_DIR: dir, ENV_FILE: join(dir, ".env") };
});

const resolveMock = vi.fn();
vi.mock("../../src/lib/agentos-resolver.js", () => ({
  resolveAgentOSTarget: (...args: unknown[]) => resolveMock(...args),
}));

// Fixed resolved values so the PATCH bodies are predictable.
vi.mock("../../src/lib/models.js", () => ({
  getActiveAgentModel: () => "anthropic:base",
  getActiveTeamModel: () => "anthropic:member",
  getActiveLeaderModel: () => "anthropic:leader",
}));

const { IXORA_DIR } = await import("../../src/lib/constants.js");
const { applyModelLive } = await import("../../src/lib/models-live-apply.js");

const KEY = "ixp_signinkeyexampleexampleexampleexample0123456";

const STACK_CTX = {
  baseUrl: "http://localhost:8000",
  securityKey: undefined as string | undefined,
  timeout: 60,
  instanceId: "default",
  kind: "stack" as const,
};

interface Call {
  method: string;
  path: string;
  auth: string | undefined;
  body?: Record<string, string>;
}

let calls: Call[];
let getRoutes: Record<string, unknown>;

function reply(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Every PATCH the helper issued, as {path, body}. */
function patches(): { path: string; body?: Record<string, string> }[] {
  return calls.filter((c) => c.method === "PATCH").map(({ path, body }) => ({ path, body }));
}

describe("applyModelLive", () => {
  beforeEach(() => {
    calls = [];
    getRoutes = {};
    resolveMock.mockReset();
    rmSync(join(IXORA_DIR, "cache"), { recursive: true, force: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = url.replace(STACK_CTX.baseUrl, "");
        const method = init?.method ?? "GET";
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ method, path, auth, body });
        if (method === "POST" && path === "/auth/token") {
          return reply(200, { access_token: "jwt-1", token_type: "bearer", expires_in: 900, user: { name: "admin", role: "admin" } });
        }
        if (method === "PATCH") return reply(200, {});
        if (method === "GET" && path in getRoutes) return reply(200, getRoutes[path]);
        return reply(404, { detail: "Not found" });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns applied:false when no stack is resolvable (never throws)", async () => {
    resolveMock.mockRejectedValue(new Error("no-systems"));

    const result = await applyModelLive("agent");

    expect(result.applied).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("skips external/workspace instances (only a managed stack reads .env)", async () => {
    resolveMock.mockResolvedValue({ ...STACK_CTX, kind: "external" });

    const result = await applyModelLive("agent");

    expect(result.applied).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("exchanges the stack's sign-in key and sends the JWT, never the key", async () => {
    resolveMock.mockResolvedValue({ ...STACK_CTX, securityKey: KEY });
    getRoutes["/teams"] = [{ id: "t1" }];

    const result = await applyModelLive("leader");

    expect(result).toMatchObject({ applied: true, leaders: 1 });
    expect(calls.map((c) => [c.method, c.path, c.auth])).toEqual([
      ["POST", "/auth/token", `Bearer ${KEY}`],
      ["GET", "/teams", "Bearer jwt-1"],
      ["PATCH", "/teams/t1/model", "Bearer jwt-1"],
    ]);
  });

  it("scope=leader patches every team leader only", async () => {
    resolveMock.mockResolvedValue(STACK_CTX);
    getRoutes["/teams"] = [{ id: "t1" }, { id: "t2" }];

    const result = await applyModelLive("leader");

    expect(result).toMatchObject({ applied: true, agents: 0, leaders: 2, members: 0 });
    expect(patches()).toEqual([
      { path: "/teams/t1/model", body: { model: "anthropic:leader" } },
      { path: "/teams/t2/model", body: { model: "anthropic:leader" } },
    ]);
    expect(calls.some((c) => c.path === "/agents")).toBe(false);
  });

  it("scope=team patches every team member only", async () => {
    resolveMock.mockResolvedValue(STACK_CTX);
    getRoutes["/teams"] = [{ id: "t1" }];
    getRoutes["/teams/t1"] = { members: [{ id: "m1" }, { id: "m2" }] };

    const result = await applyModelLive("team");

    expect(result).toMatchObject({ applied: true, agents: 0, leaders: 0, members: 2 });
    expect(patches()).toEqual([
      { path: "/teams/t1/model", body: { model: "anthropic:member", member_id: "m1" } },
      { path: "/teams/t1/model", body: { model: "anthropic:member", member_id: "m2" } },
    ]);
  });

  it("scope=agent patches standalone agents, leaders, and members", async () => {
    resolveMock.mockResolvedValue(STACK_CTX);
    getRoutes["/agents"] = [{ id: "a1" }];
    getRoutes["/teams"] = [{ id: "t1" }];
    getRoutes["/teams/t1"] = { members: [{ id: "m1" }] };

    const result = await applyModelLive("agent");

    expect(result).toMatchObject({ applied: true, agents: 1, leaders: 1, members: 1 });
    expect(patches()).toContainEqual({
      path: "/agents/a1/model",
      body: { model: "anthropic:base" },
    });
    expect(patches()).toContainEqual({
      path: "/teams/t1/model",
      body: { model: "anthropic:leader" },
    });
    expect(patches()).toContainEqual({
      path: "/teams/t1/model",
      body: { model: "anthropic:member", member_id: "m1" },
    });
  });
});
