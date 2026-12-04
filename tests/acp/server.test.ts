import {
  client,
  type ClientContext,
  type RequestPermissionRequest,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";
import type { AgentStream, StreamEvent } from "@ibm/agentos-sdk";
import { describe, expect, it, vi } from "vitest";
import type { ContinueRunOptions } from "../../src/lib/chat/hitl.js";
import { type Backend, createAcpAgent } from "../../src/lib/acp/server.js";
import { ALLOW_ONCE, ALLOW_SESSION, REJECT_ONCE, REJECTION_NOTE, type StoredRun } from "../../src/lib/acp/translate.js";

// Drives the adapter in process: the SDK's own client app talks to the agent
// app over no transport, and a fake Backend stands in for the instance.

const ev = (event: string, fields: Record<string, unknown> = {}): StreamEvent =>
  ({ event, created_at: 0, ...fields }) as StreamEvent;

/** A stream of fixed events; with `hang`, it waits after them until aborted. */
function fakeStream(events: StreamEvent[], hang = false): AgentStream {
  let aborted = false;
  let wake = () => {};
  return {
    get aborted() {
      return aborted;
    },
    abort() {
      aborted = true;
      wake();
    },
    async *[Symbol.asyncIterator]() {
      for (const e of events) {
        if (aborted) return;
        yield e;
      }
      if (hang && !aborted) await new Promise<void>((r) => (wake = r));
    },
  } as unknown as AgentStream;
}

const RUN_CL = {
  tool_call_id: "c1",
  tool_name: "run_cl",
  tool_args: { command: "CRTLIB LIB(ACMEDEV)" },
  requires_confirmation: true,
  confirmed: null,
  confirmation_note: null,
};

function pausedTurn(runId: string, sessionId: string, tool = RUN_CL): StreamEvent[] {
  return [
    ev("RunStarted", { run_id: runId, session_id: sessionId }),
    ev("RunContent", { run_id: runId, content: "I will create it." }),
    ev("RunPaused", { run_id: runId, session_id: sessionId, tools: [tool] }),
  ];
}

function finishedTurn(runId: string, text: string): StreamEvent[] {
  return [ev("RunContent", { run_id: runId, content: text }), ev("RunCompleted", { run_id: runId })];
}

function fakeBackend(overrides: Partial<Backend> = {}): Backend & { continues: ContinueRunOptions[] } {
  const continues: ContinueRunOptions[] = [];
  return {
    continues,
    run: vi.fn(async ({ sessionId }) =>
      fakeStream([
        ev("RunStarted", { run_id: "r1", session_id: sessionId }),
        ev("RunContent", { run_id: "r1", content: "Hello" }),
        ev("RunCompleted", { run_id: "r1" }),
      ]),
    ),
    continueRun: vi.fn(async (runId: string, options: ContinueRunOptions) => {
      continues.push(options);
      return fakeStream(finishedTurn(runId, " Done."));
    }),
    cancel: vi.fn(async () => {}),
    sessionRuns: vi.fn(async () => []),
    listSessions: vi.fn(async () => []),
    models: vi.fn(async () => ["anthropic:claude-sonnet-5-5"]),
    ...overrides,
  };
}

interface Harness {
  updates: SessionUpdate[];
  asks: RequestPermissionRequest[];
  answers: string[];
}

async function withClient<T>(backend: Backend, op: (agent: ClientContext, h: Harness) => Promise<T>): Promise<T> {
  const h: Harness = { updates: [], asks: [], answers: [] };
  const app = createAcpAgent({ kind: "agent", id: "ibmi-agent", title: "IBM i Agent", version: "test", backend });
  const editor = client({ name: "test-editor" })
    .onNotification("session/update", ({ params }) => {
      h.updates.push(params.update);
    })
    .onRequest("session/request_permission", ({ params }) => {
      h.asks.push(params);
      const optionId = h.answers.shift();
      return optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } };
    });
  return editor.connectWith(app, async (agent) => {
    await agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    return op(agent, h);
  });
}

async function newSession(agent: ClientContext): Promise<string> {
  return (await agent.request("session/new", { cwd: "/work", mcpServers: [] })).sessionId;
}

const say = (agent: ClientContext, sessionId: string, text: string) =>
  agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });

const decisions = (c: ContinueRunOptions) =>
  (JSON.parse(c.tools) as Array<{ confirmed: boolean | null; confirmation_note: string | null }>).map((t) => [
    t.confirmed,
    t.confirmation_note,
  ]);

describe("ixora acp server", () => {
  it("advertises load, list and embedded context, and a model selector", async () => {
    const backend = fakeBackend();
    const app = createAcpAgent({ kind: "agent", id: "ibmi-agent", title: "IBM i Agent", version: "1", backend });
    await client().connectWith(app, async (agent) => {
      const init = await agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      expect(init.agentCapabilities).toMatchObject({
        loadSession: true,
        promptCapabilities: { embeddedContext: true },
        sessionCapabilities: { list: {} },
      });
      expect(init.agentInfo).toMatchObject({ title: "IBM i Agent" });
      const created = await agent.request("session/new", { cwd: "/work", mcpServers: [] });
      const selector = created.configOptions?.[0];
      expect(selector).toMatchObject({ id: "model", category: "model", currentValue: "default" });
    });
  });

  it("streams a run and ends the turn", async () => {
    const backend = fakeBackend();
    await withClient(backend, async (agent, h) => {
      const sessionId = await newSession(agent);
      expect(await say(agent, sessionId, "hi")).toEqual({ stopReason: "end_turn" });
      expect(h.updates).toContainEqual({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } });
      expect(backend.run).toHaveBeenCalledWith({ message: "hi", sessionId });
    });
  });

  it("sends the chosen model with the run", async () => {
    const backend = fakeBackend();
    await withClient(backend, async (agent) => {
      const sessionId = await newSession(agent);
      await agent.request("session/set_config_option", {
        sessionId,
        configId: "model",
        value: "anthropic:claude-sonnet-5-5",
      });
      await say(agent, sessionId, "hi");
      expect(backend.run).toHaveBeenCalledWith({ message: "hi", sessionId, model: "anthropic:claude-sonnet-5-5" });
      await expect(
        agent.request("session/set_config_option", { sessionId, configId: "model", value: "nope:model" }),
      ).rejects.toThrow(/model catalog/);
    });
  });

  it("asks before a write runs and continues with the approval", async () => {
    const backend = fakeBackend({ run: vi.fn(async ({ sessionId }) => fakeStream(pausedTurn("r1", sessionId))) });
    await withClient(backend, async (agent, h) => {
      const sessionId = await newSession(agent);
      h.answers.push(ALLOW_ONCE);
      expect(await say(agent, sessionId, "create ACMEDEV")).toEqual({ stopReason: "end_turn" });
      expect(h.asks).toHaveLength(1);
      expect(h.asks[0]?.options.map((o) => o.kind)).toEqual(["allow_once", "allow_always", "reject_once"]);
      // A policy client (acpx) matches rules against the request itself.
      expect(h.asks[0]?.toolCall).toEqual(
        expect.objectContaining({ toolCallId: "c1", title: expect.stringMatching(/^\w+: /), kind: "execute" }),
      );
      expect(h.updates).toContainEqual(
        expect.objectContaining({ sessionUpdate: "tool_call", toolCallId: "c1", kind: "execute", status: "pending" }),
      );
      expect(backend.continueRun).toHaveBeenCalledWith("r1", expect.objectContaining({ sessionId }));
      expect(decisions(backend.continues[0]!)).toEqual([[true, null]]);
    });
  });

  it("sends a rejection back so the run never strands", async () => {
    const backend = fakeBackend({ run: vi.fn(async ({ sessionId }) => fakeStream(pausedTurn("r1", sessionId))) });
    await withClient(backend, async (agent, h) => {
      const sessionId = await newSession(agent);
      h.answers.push(REJECT_ONCE);
      await say(agent, sessionId, "create ACMEDEV");
      expect(decisions(backend.continues[0]!)).toEqual([[false, REJECTION_NOTE]]);
      expect(h.updates).toContainEqual({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "failed" });
    });
  });

  it("stops asking about a tool allowed for the session", async () => {
    let n = 0;
    const backend = fakeBackend({
      run: vi.fn(async ({ sessionId }) => {
        n += 1;
        return fakeStream(pausedTurn(`r${n}`, sessionId, { ...RUN_CL, tool_call_id: `c${n}` }));
      }),
    });
    await withClient(backend, async (agent, h) => {
      const sessionId = await newSession(agent);
      h.answers.push(ALLOW_SESSION);
      await say(agent, sessionId, "first");
      await say(agent, sessionId, "second");
      expect(h.asks).toHaveLength(1);
      expect(backend.continues.map(decisions)).toEqual([[[true, null]], [[true, null]]]);

      // A new session starts with nothing allowed.
      const other = await newSession(agent);
      h.answers.push(ALLOW_ONCE);
      await say(agent, other, "third");
      expect(h.asks).toHaveLength(2);
    });
  });

  it("leaves the run paused when an administrator must approve", async () => {
    const backend = fakeBackend({
      run: vi.fn(async ({ sessionId }) => fakeStream(pausedTurn("r1", sessionId))),
      continueRun: vi.fn(async () => {
        throw Object.assign(new Error("Forbidden"), { status: 403 });
      }),
    });
    await withClient(backend, async (agent, h) => {
      const sessionId = await newSession(agent);
      h.answers.push(ALLOW_ONCE);
      expect(await say(agent, sessionId, "create ACMEDEV")).toEqual({ stopReason: "end_turn" });
      expect(JSON.stringify(h.updates)).toContain("administrator's approval");
    });
  });

  it("resumes a run left paused before the next message", async () => {
    const stored: StoredRun[] = [
      { run_id: "r0", status: "PAUSED", run_input: "create ACMEDEV", tools: [RUN_CL] },
    ];
    const backend = fakeBackend({ sessionRuns: vi.fn(async () => stored) });
    await withClient(backend, async (agent, h) => {
      const sessionId = await newSession(agent);
      h.answers.push(ALLOW_ONCE);
      await say(agent, sessionId, "hi");
      expect(backend.continueRun).toHaveBeenCalledWith("r0", expect.anything());
      expect(backend.run).toHaveBeenCalledTimes(1);
    });
  });

  it("cancels a running turn on the instance", async () => {
    const backend = fakeBackend({
      run: vi.fn(async ({ sessionId }) =>
        fakeStream([ev("RunStarted", { run_id: "r9", session_id: sessionId })], true),
      ),
    });
    await withClient(backend, async (agent) => {
      const sessionId = await newSession(agent);
      const turn = say(agent, sessionId, "long job");
      await vi.waitFor(() => expect(backend.run).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 10));
      await agent.notify("session/cancel", { sessionId });
      expect(await turn).toEqual({ stopReason: "cancelled" });
      expect(backend.cancel).toHaveBeenCalledWith("r9", sessionId);
    });
  });

  it("replays a stored session on load without asking", async () => {
    const stored: StoredRun[] = [
      { run_id: "r1", status: "COMPLETED", run_input: "list libraries", content: "ACMEDEV" },
      { run_id: "r2", status: "PAUSED", run_input: "create one", tools: [RUN_CL] },
    ];
    const backend = fakeBackend({ sessionRuns: vi.fn(async () => stored) });
    await withClient(backend, async (agent, h) => {
      await agent.request("session/load", { sessionId: "old-session", cwd: "/work", mcpServers: [] });
      expect(h.updates.map((u) => u.sessionUpdate)).toEqual([
        "user_message_chunk",
        "agent_message_chunk",
        "user_message_chunk",
        "tool_call",
      ]);
      expect(h.asks).toHaveLength(0);

      // The next prompt asks about the replayed call as an update, not a new call.
      h.answers.push(ALLOW_ONCE);
      await say(agent, "old-session", "go on");
      const announced = h.updates.filter((u) => u.sessionUpdate === "tool_call" && u.toolCallId === "c1");
      expect(announced).toHaveLength(1);
      expect(backend.continueRun).toHaveBeenCalledWith("r2", expect.anything());
    });
  });
});
