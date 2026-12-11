import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentOSClient, ConflictError } from "@ibm/agentos-sdk";
import {
  buildBackgroundContinueForm,
  isContinueInFlight,
  isQueueOwnedContinueRefusal,
  isRunStream,
  retryAfterMs,
  sendContinue,
} from "../../src/lib/agentos-continue.js";

// agno 3.2's durable queue refuses an inline continue of a run that was
// submitted with background=true (409, "continue it with background=true").
// sendContinue then resends the continue through the queue once.

// agno 3.2's detail text (os/job_queue.py araise_if_ticket_owns_continue).
const QUEUE_DETAIL =
  "Run run-1 was submitted through the durable queue; continue it with background=true (the queue owns its continuations). If background=true cannot find the run, its row is missing while the ticket survives: cancel the run and requeue the ticket from the /queue operations surface.";
const QUEUE_409 = new ConflictError(QUEUE_DETAIL);

// agno 3.3.3's detail while a queue worker still holds the run; it comes with Retry-After.
const WORKER_DETAIL =
  "Run run-1 is executing on a queue worker; poll the run. If that worker was lost, the run is retried or marked failed within 60 seconds of its last sign of life, and can be continued then.";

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
    const busy = new ConflictError(
      "A continuation of run run-1 is already queued or executing; poll the run or attach via a background=true continue",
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
    expect(isQueueOwnedContinueRefusal(new ConflictError("other"))).toBe(false);
    expect(
      isQueueOwnedContinueRefusal(
        Object.assign(new Error(QUEUE_409.message), { status: 400 }),
      ),
    ).toBe(false);
    expect(isQueueOwnedContinueRefusal(null)).toBe(false);
  });

  it("recognizes the queue's in-flight refusals, and only those", () => {
    expect(isContinueInFlight(new ConflictError(WORKER_DETAIL))).toBe(true);
    expect(
      isContinueInFlight(
        new ConflictError(
          "A continuation of run run-1 is already queued or executing; poll the run or attach via a background=true continue",
        ),
      ),
    ).toBe(true);
    expect(
      isContinueInFlight(
        new ConflictError("Run is settling between execution legs; retry in a moment"),
      ),
    ).toBe(true);
    expect(isContinueInFlight(QUEUE_409)).toBe(false);
    expect(isContinueInFlight(null)).toBe(false);
  });

  it("matches agno's 409 detail as the real SDK client reports it", async () => {
    const answers = [
      new Response(JSON.stringify({ detail: QUEUE_DETAIL }), {
        status: 409,
        headers: { "content-type": "application/json" },
      }),
      new Response(
        JSON.stringify({ run_id: "run-1", session_id: "s-1", status: "PENDING" }),
        { status: 202, headers: { "content-type": "application/json" } },
      ),
    ];
    const fetchFn = vi.fn(async () => answers.shift()!);
    vi.stubGlobal("fetch", fetchFn);
    try {
      const client = new AgentOSClient({ baseUrl: "http://test", maxRetries: 0 });
      const result = await sendContinue(
        client,
        "ag-1",
        "run-1",
        { kind: "agent", tools: "[]" },
        { sessionId: "s-1", stream: false },
      );
      expect(result).toEqual({ run_id: "run-1", session_id: "s-1", status: "PENDING" });
      expect(fetchFn).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reads Retry-After from the refusal as the real SDK client reports it", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(JSON.stringify({ detail: WORKER_DETAIL }), {
          status: 409,
          headers: { "content-type": "application/json", "Retry-After": "7" },
        }),
    );
    vi.stubGlobal("fetch", fetchFn);
    try {
      const client = new AgentOSClient({ baseUrl: "http://test", maxRetries: 0 });
      const err = await sendContinue(
        client,
        "ag-1",
        "run-1",
        { kind: "agent", tools: "[]" },
        { sessionId: "s-1", stream: false },
      ).catch((e: unknown) => e);
      expect(isContinueInFlight(err)).toBe(true);
      expect(retryAfterMs(err)).toBe(7000);
      expect(fetchFn).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("retryAfterMs is undefined without a usable header", () => {
    expect(retryAfterMs(new ConflictError(WORKER_DETAIL))).toBeUndefined();
    expect(retryAfterMs(new ConflictError("x", undefined, { "retry-after": "soon" }))).toBeUndefined();
    expect(retryAfterMs(new ConflictError("x", undefined, { "retry-after": "0" }))).toBeUndefined();
    expect(retryAfterMs(null)).toBeUndefined();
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
