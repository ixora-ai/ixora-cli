import { describe, it, expect, vi, beforeEach } from "vitest";

// Record every PATCH the live-apply helper issues.
interface PatchCall {
  path: string;
  body: Record<string, string>;
}
const patchCalls: PatchCall[] = [];

const fakeClient = {
  agents: { list: vi.fn() },
  teams: { list: vi.fn(), get: vi.fn() },
  request: vi.fn(async (_method: string, path: string, opts: { body: unknown }) => {
    patchCalls.push({ path, body: opts.body as Record<string, string> });
    return {};
  }),
};

vi.mock("@worksofadam/agentos-sdk", () => ({
  AgentOSClient: vi.fn(() => fakeClient),
}));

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

const STACK_CTX = {
  baseUrl: "http://localhost:8000",
  securityKey: undefined,
  timeout: 60,
  instanceId: "default",
  kind: "stack" as const,
};

async function importHelper() {
  return import("../../src/lib/models-live-apply.js");
}

describe("applyModelLive", () => {
  beforeEach(() => {
    patchCalls.length = 0;
    resolveMock.mockReset();
    fakeClient.agents.list.mockReset();
    fakeClient.teams.list.mockReset();
    fakeClient.teams.get.mockReset();
    fakeClient.request.mockClear();
  });

  it("returns applied:false when no stack is resolvable (never throws)", async () => {
    resolveMock.mockRejectedValue(new Error("no-systems"));
    const { applyModelLive } = await importHelper();

    const result = await applyModelLive("agent");

    expect(result.applied).toBe(false);
    expect(patchCalls).toHaveLength(0);
  });

  it("skips external/workspace instances (only a managed stack reads .env)", async () => {
    resolveMock.mockResolvedValue({ ...STACK_CTX, kind: "external" });
    const { applyModelLive } = await importHelper();

    const result = await applyModelLive("agent");

    expect(result.applied).toBe(false);
    expect(patchCalls).toHaveLength(0);
  });

  it("scope=leader patches every team leader only", async () => {
    resolveMock.mockResolvedValue(STACK_CTX);
    fakeClient.teams.list.mockResolvedValue([{ id: "t1" }, { id: "t2" }]);
    const { applyModelLive } = await importHelper();

    const result = await applyModelLive("leader");

    expect(result).toMatchObject({ applied: true, agents: 0, leaders: 2, members: 0 });
    expect(patchCalls).toEqual([
      { path: "/teams/t1/model", body: { model: "anthropic:leader" } },
      { path: "/teams/t2/model", body: { model: "anthropic:leader" } },
    ]);
    expect(fakeClient.agents.list).not.toHaveBeenCalled();
  });

  it("scope=team patches every team member only", async () => {
    resolveMock.mockResolvedValue(STACK_CTX);
    fakeClient.teams.list.mockResolvedValue([{ id: "t1" }]);
    fakeClient.teams.get.mockResolvedValue({
      members: [{ id: "m1" }, { id: "m2" }],
    });
    const { applyModelLive } = await importHelper();

    const result = await applyModelLive("team");

    expect(result).toMatchObject({ applied: true, agents: 0, leaders: 0, members: 2 });
    expect(patchCalls).toEqual([
      { path: "/teams/t1/model", body: { model: "anthropic:member", member_id: "m1" } },
      { path: "/teams/t1/model", body: { model: "anthropic:member", member_id: "m2" } },
    ]);
  });

  it("scope=agent patches standalone agents, leaders, and members", async () => {
    resolveMock.mockResolvedValue(STACK_CTX);
    fakeClient.agents.list.mockResolvedValue([{ id: "a1" }]);
    fakeClient.teams.list.mockResolvedValue([{ id: "t1" }]);
    fakeClient.teams.get.mockResolvedValue({ members: [{ id: "m1" }] });
    const { applyModelLive } = await importHelper();

    const result = await applyModelLive("agent");

    expect(result).toMatchObject({ applied: true, agents: 1, leaders: 1, members: 1 });
    expect(patchCalls).toContainEqual({
      path: "/agents/a1/model",
      body: { model: "anthropic:base" },
    });
    expect(patchCalls).toContainEqual({
      path: "/teams/t1/model",
      body: { model: "anthropic:leader" },
    });
    expect(patchCalls).toContainEqual({
      path: "/teams/t1/model",
      body: { model: "anthropic:member", member_id: "m1" },
    });
  });
});
