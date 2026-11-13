import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A run under approval mode bypass names, on stderr, the calls that ran
// without confirmation: calls to the tools the run's
// metadata.ixora_approval lists. Streamed (any format) and non-streamed,
// team members included. Nothing is printed under confirm, or when no listed
// tool was called.

vi.mock("../../src/lib/agentos-paused-runs.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/agentos-paused-runs.js")>(
    "../../src/lib/agentos-paused-runs.js",
  );
  return { ...actual, mergePausedRun: vi.fn(), writePausedRun: vi.fn() };
});

const { handleStreamRun, handleNonStreamRun } = await import("../../src/lib/agentos-stream.js");
const { BypassTracker } = await import("../../src/lib/approval-mode.js");
const { Command } = await import("commander");

function fakeStream(events: Array<Record<string, unknown>>) {
  async function* gen() {
    for (const event of events) yield event;
  }
  // biome-ignore lint/suspicious/noExplicitAny: test fixture stream shape
  return Object.assign(gen(), { abort: () => {} }) as any;
}

function cmdWithOutput(format: string) {
  const program = new Command().option("-o, --output <format>");
  const sub = program.command("run");
  program.parse(["node", "ixora", "run", "-o", format]);
  return sub;
}

const MARK = { ixora_approval: { mode: "bypass", rule: "override", tools: ["validate_and_run_sql", "run_cl"] } };

function call(agent: string, tool: string) {
  return { event: "ToolCallCompleted", agent_id: agent, tool: { tool_name: tool } };
}

const BYPASSED_STREAM = [
  { event: "RunStarted", agent_id: "ibmi-agent", run_id: "r1", session_id: "s1" },
  call("ibmi-agent", "list_tables"),
  call("ibmi-agent", "validate_and_run_sql"),
  call("ibmi-agent", "validate_and_run_sql"),
  { event: "RunContent", agent_id: "ibmi-agent", content: "done" },
  { event: "RunCompleted", agent_id: "ibmi-agent", run_id: "r1", content: "done", metadata: MARK },
];

const LINE =
  "ibmi-agent ran 2 calls without confirmation (approval mode bypass, agent setting): validate_and_run_sql ×2";

describe("bypass run line", () => {
  let stderr: string[];
  let stdout: string[];

  beforeEach(() => {
    process.exitCode = 0;
    stderr = [];
    stdout = [];
    vi.spyOn(process.stdout, "write").mockImplementation((s) => {
      stdout.push(String(s));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((s) => {
      stderr.push(String(s));
      return true;
    });
  });

  afterEach(() => {
    process.exitCode = 0;
    vi.restoreAllMocks();
  });

  it.each(["table", "json", "compact"])("a streamed run under bypass names its unconfirmed calls (-o %s)", async (format) => {
    await handleStreamRun(cmdWithOutput(format), fakeStream(BYPASSED_STREAM), "agent", { resourceId: "ibmi-agent" });
    expect(stderr.join("")).toContain(LINE);
    expect(stdout.join("")).not.toContain("without confirmation");
  });

  it("prints nothing for a run without the marker", async () => {
    const events = BYPASSED_STREAM.map((e) => (e.event === "RunCompleted" ? { ...e, metadata: null } : e));
    await handleStreamRun(cmdWithOutput("table"), fakeStream(events), "agent", { resourceId: "ibmi-agent" });
    expect(stderr.join("")).not.toContain("without confirmation");
  });

  it("prints nothing under bypass when no listed tool was called", async () => {
    const events = BYPASSED_STREAM.filter(
      (e) => !(e.event === "ToolCallCompleted" && (e.tool as { tool_name: string }).tool_name !== "list_tables"),
    );
    await handleStreamRun(cmdWithOutput("table"), fakeStream(events), "agent", { resourceId: "ibmi-agent" });
    expect(stderr.join("")).not.toContain("without confirmation");
  });

  it("a non-streamed run under bypass names its unconfirmed calls, JSON on stdout unchanged", async () => {
    const result = {
      status: "COMPLETED",
      agent_id: "ibmi-agent",
      content: "done",
      metadata: { ixora_approval: { mode: "bypass", rule: "default", tools: ["run_cl"] } },
      tools: [{ tool_name: "run_cl" }, { tool_name: "list_tables" }],
    };
    await handleNonStreamRun(cmdWithOutput("json"), { result }, { resourceType: "agent", resourceId: "ibmi-agent" });
    expect(stderr.join("")).toContain(
      "ibmi-agent ran 1 call without confirmation (approval mode bypass, instance default): run_cl",
    );
    expect(JSON.parse(stdout.join(""))).toEqual(result);
  });

  it("a team's members are reported on their own", () => {
    const tracker = new BypassTracker();
    tracker.observeResult({
      team_id: "ibmi-team",
      tools: [{ tool_name: "delegate_task_to_member" }],
      member_responses: [
        { agent_id: "ibmi-agent", metadata: MARK, tools: [{ tool_name: "run_cl" }] },
        { agent_id: "docs-agent", tools: [{ tool_name: "search_knowledge_base" }] },
      ],
    });
    expect(tracker.lines()).toEqual([
      "ibmi-agent ran 1 call without confirmation (approval mode bypass, agent setting): run_cl",
    ]);
  });
});
