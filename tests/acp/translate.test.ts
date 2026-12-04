import type { StreamEvent } from "@ibm/agentos-sdk";
import { describe, expect, it } from "vitest";
import {
  RESULT_LIMIT,
  permissionOptions,
  promptText,
  replayUpdates,
  toolKind,
  toolTitle,
  TurnTranslator,
  waitingTools,
} from "../../src/lib/acp/translate.js";

const ev = (event: string, fields: Record<string, unknown> = {}): StreamEvent =>
  ({ event, created_at: 0, ...fields }) as StreamEvent;

describe("toolKind", () => {
  it("never labels a write tool as a read, whatever its name", () => {
    expect(toolKind("run_cl")).toBe("execute");
    expect(toolKind("validate_and_run_sql")).toBe("execute");
    expect(toolKind("list_libraries", true)).toBe("execute");
  });

  it("labels reads and searches by prefix", () => {
    expect(toolKind("list_libraries")).toBe("read");
    expect(toolKind("describe_table")).toBe("read");
    expect(toolKind("search_knowledge")).toBe("search");
    expect(toolKind("think")).toBe("other");
  });
});

describe("toolTitle", () => {
  it("adds the argument that names the call, on one line", () => {
    expect(toolTitle("run_sql", { sql: "SELECT *\n  FROM QSYS2.SYSTABLES" })).toBe(
      "run_sql: SELECT * FROM QSYS2.SYSTABLES",
    );
    expect(toolTitle("think", { thought: "x" })).toBe("think");
  });

  it("cuts a long argument", () => {
    const title = toolTitle("run_sql", { sql: "S".repeat(200) });
    expect(title.length).toBeLessThan(100);
    expect(title.endsWith("…")).toBe(true);
  });
});

describe("permissionOptions", () => {
  it("offers allow once, allow for this session, and reject", () => {
    expect(permissionOptions("run_cl").map((o) => [o.kind, o.name])).toEqual([
      ["allow_once", "Allow once"],
      ["allow_always", "Allow run_cl for this session"],
      ["reject_once", "Reject"],
    ]);
  });
});

describe("promptText", () => {
  it("flattens text, links and embedded files into one message", () => {
    const text = promptText([
      { type: "text", text: "Explain this" },
      { type: "resource_link", name: "a.sql", uri: "file:///w/a.sql" },
      { type: "resource", resource: { uri: "file:///w/b.sql", text: "SELECT 1" } },
    ]);
    expect(text).toBe("Explain this\n\n[a.sql](file:///w/a.sql)\n\nFile file:///w/b.sql:\n```\nSELECT 1\n```");
  });
});

describe("TurnTranslator", () => {
  it("streams agent content as message chunks and reasoning as thoughts", () => {
    const t = new TurnTranslator("agent");
    expect(t.updates(ev("RunStarted", { run_id: "r1", session_id: "s1" }))).toEqual([]);
    expect(t.runId).toBe("r1");
    expect(t.sessionId).toBe("s1");
    expect(t.updates(ev("RunContent", { run_id: "r1", content: "Hello", reasoning_content: "hmm" }))).toEqual([
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } },
    ]);
  });

  it("shows a team member's content as a thought, not the answer", () => {
    const t = new TurnTranslator("team");
    t.updates(ev("TeamRunStarted", { run_id: "team-run", session_id: "s1" }));
    t.updates(ev("RunStarted", { run_id: "member-run" }));
    expect(t.updates(ev("RunContent", { run_id: "member-run", content: "member work" }))[0]?.sessionUpdate).toBe(
      "agent_thought_chunk",
    );
    expect(t.updates(ev("TeamRunContent", { run_id: "team-run", content: "answer" }))[0]?.sessionUpdate).toBe(
      "agent_message_chunk",
    );
  });

  it("announces a tool call once and updates it on completion, cutting long results", () => {
    const t = new TurnTranslator("agent");
    const tool = { tool_call_id: "c1", tool_name: "list_libraries", tool_args: { schema: "QSYS2" } };
    expect(t.updates(ev("ToolCallStarted", { tool }))).toEqual([
      {
        sessionUpdate: "tool_call",
        toolCallId: "c1",
        title: "list_libraries: QSYS2",
        kind: "read",
        status: "in_progress",
        rawInput: { schema: "QSYS2" },
      },
    ]);
    const done = t.updates(ev("ToolCallCompleted", { tool: { ...tool, result: "x".repeat(RESULT_LIMIT + 10) } }));
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" });
    const text = JSON.stringify(done[0]);
    expect(text).toContain("10 more characters");
  });

  it("marks a failed tool call", () => {
    const t = new TurnTranslator("agent");
    const out = t.updates(
      ev("ToolCallError", { tool: { tool_call_id: "c2", tool_name: "run_sql" }, error: "SQL0204" }),
    );
    expect(out.map((u) => u.sessionUpdate)).toEqual(["tool_call", "tool_call_update"]);
    expect(out[1]).toMatchObject({ status: "failed" });
  });

  it("shows a paused tool as a pending execute call with its full arguments", () => {
    const t = new TurnTranslator("agent");
    const update = t.pending({
      tool_call_id: "c3",
      tool_name: "run_cl",
      tool_args: { command: "CRTLIB LIB(ACMEDEV)", timeout: 30 },
      requires_confirmation: true,
      confirmed: null,
      confirmation_note: null,
    });
    expect(update).toMatchObject({ sessionUpdate: "tool_call", kind: "execute", status: "pending" });
    expect(JSON.stringify(update)).toContain("CRTLIB LIB(ACMEDEV)");
    expect(JSON.stringify(update)).toContain("timeout");
  });
});

describe("replayUpdates", () => {
  const runs = [
    {
      run_id: "r1",
      status: "COMPLETED",
      run_input: "list libraries",
      content: "ACMEDEV, QGPL",
      tools: [{ tool_call_id: "c1", tool_name: "list_libraries", tool_args: {}, result: "[...]" }],
    },
    { run_id: "m1", parent_run_id: "r1", run_input: "member", content: "skip me" },
    {
      run_id: "r2",
      status: "PAUSED",
      run_input: "create a library",
      tools: [
        {
          tool_call_id: "c2",
          tool_name: "run_cl",
          tool_args: { command: "CRTLIB LIB(ACMEDEV2)" },
          requires_confirmation: true,
          confirmed: null,
        },
      ],
    },
  ];

  it("replays top-level runs and leaves a waiting tool pending", () => {
    const updates = replayUpdates(runs);
    expect(updates.map((u) => u.sessionUpdate)).toEqual([
      "user_message_chunk",
      "tool_call",
      "agent_message_chunk",
      "user_message_chunk",
      "tool_call",
    ]);
    expect(updates[1]).toMatchObject({ status: "completed", kind: "read" });
    expect(updates[4]).toMatchObject({ status: "pending", kind: "execute" });
    expect(JSON.stringify(updates)).not.toContain("skip me");
  });

  it("finds the tools a paused run still waits on", () => {
    expect(waitingTools(runs[2]!).map((t) => t.tool_call_id)).toEqual(["c2"]);
    expect(waitingTools(runs[0]!)).toEqual([]);
  });
});
