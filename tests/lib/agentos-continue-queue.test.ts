import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentOSClient } from "@worksofadam/agentos-sdk";
import {
  buildBackgroundContinueForm,
  isQueueOwnedContinueRefusal,
  isRunStream,
  sendContinue,
} from "../../src/lib/agentos-continue.js";

// agno 3.2's durable queue refuses an inline continue of a run that was
// submitted with background=true (409, "continue it with background=true").
// sendContinue then resends the continue through the queue once.

const QUEUE_409 = Object.assign(
  new Error(
    "Run run-1 was submitted through the durable queue; continue it with background=true (the queue owns its continuations).",
  ),
  { status: 409 },
);

function fakeClient() {
  return {
    request: vi.fn(),
    agents: { continue: vi.fn() },
    teams: { continue: vi.fn() },
    workflows: { continue: vi.fn() },
  };
}

function formOf(call: unknown[]): Record<string, string> {
  const body = (call[2] as { body: FormData }).body;
  return Object.fromEntries(
    [...body.entries()].map(([k, v]) => [k, String(v)]),
  );
}

describe("sendContinue and the durable queue", () => {
  let stderr: string[];

  beforeEach(() => {
    stderr = [];
    vi.spyOn(process.stderr, "write").mockImplementation((s) => {
      stderr.push(String(s));
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps the inline continue when the server accepts it", async () => {
    const client = fakeClient();
    client.agents.continue.mockResolvedValue({ status: "COMPLETED" });
    const result = await sendContinue(
      client as unknown as AgentOSClient,
      "ag-1",
      "run-1",
      { kind: "agent", tools: "[]" },
      { sessionId: "s-1", stream: false },
    );
    expect(result).toEqual({ status: "COMPLETED" });
    expect(client.request).not.toHaveBeenCalled();
  });

  it("resends an agent continue with background=true after the queue's 409", async () => {
    const client = fakeClient();
    client.agents.continue.mockRejectedValue(QUEUE_409);
    client.request.mockResolvedValue({ run_id: "run-1", status: "PENDING" });
    const result = await sendContinue(
      client as unknown as AgentOSClient,
      "ag-1",
      "run-1",
      { kind: "agent", tools: '[{"confirmed":true}]' },
      { sessionId: "s-1", userId: "devuser", stream: true },
    );
    expect(result).toEqual({ run_id: "run-1", status: "PENDING" });
    expect(client.request).toHaveBeenCalledOnce();
    const call = client.request.mock.calls[0]!;
    expect(call.slice(0, 2)).toEqual([
      "POST",
      "/agents/ag-1/runs/run-1/continue",
    ]);
    expect(formOf(call)).toEqual({
      tools: '[{"confirmed":true}]',
      stream: "false",
      background: "true",
      session_id: "s-1",
      user_id: "devuser",
    });
    expect(stderr.join("")).toContain("continuing it in the background");
  });

  it("resends team and workflow continues on their own routes and fields", async () => {
    const client = fakeClient();
    client.teams.continue.mockRejectedValue(QUEUE_409);
    client.workflows.continue.mockRejectedValue(QUEUE_409);
    client.request.mockResolvedValue({ status: "PENDING" });
    await sendContinue(
      client as unknown as AgentOSClient,
      "team-1",
      "run-1",
      { kind: "team", requirements: "[1]", input: "go on" },
      { stream: false },
    );
    await sendContinue(
      client as unknown as AgentOSClient,
      "wf-1",
      "run-2",
      { kind: "workflow", stepRequirements: "[2]" },
      { stream: false },
    );
    const [teamCall, workflowCall] = client.request.mock.calls;
    expect(teamCall![1]).toBe("/teams/team-1/runs/run-1/continue");
    expect(formOf(teamCall!)).toEqual({
      requirements: "[1]",
      input: "go on",
      stream: "false",
      background: "true",
    });
    expect(workflowCall![1]).toBe("/workflows/wf-1/runs/run-2/continue");
    expect(formOf(workflowCall!)).toMatchObject({
      step_requirements: "[2]",
      background: "true",
    });
  });

  it("rethrows any other refusal without a second request", async () => {
    const client = fakeClient();
    const busy = Object.assign(
      new Error("A continuation of run run-1 is already queued or executing"),
      { status: 409 },
    );
    client.agents.continue.mockRejectedValue(busy);
    await expect(
      sendContinue(
        client as unknown as AgentOSClient,
        "ag-1",
        "run-1",
        { kind: "agent", tools: "[]" },
        { stream: false },
      ),
    ).rejects.toBe(busy);
    expect(client.request).not.toHaveBeenCalled();
  });

  it("recognizes only the queue's continue refusal", () => {
    expect(isQueueOwnedContinueRefusal(QUEUE_409)).toBe(true);
    expect(
      isQueueOwnedContinueRefusal(Object.assign(new Error("other"), { status: 409 })),
    ).toBe(false);
    expect(
      isQueueOwnedContinueRefusal(
        Object.assign(new Error(QUEUE_409.message), { status: 400 }),
      ),
    ).toBe(false);
    expect(isQueueOwnedContinueRefusal(null)).toBe(false);
  });

  it("buildBackgroundContinueForm omits absent session and user", () => {
    const form = buildBackgroundContinueForm(
      { kind: "agent", tools: "[]" },
      {},
    );
    expect([...form.keys()]).toEqual(["tools", "stream", "background"]);
  });

  it("isRunStream tells an SSE stream from a JSON body", () => {
    const stream = { async *[Symbol.asyncIterator]() {} };
    expect(isRunStream(stream)).toBe(true);
    expect(isRunStream({ status: "PENDING" })).toBe(false);
    expect(isRunStream(null)).toBe(false);
  });
});
