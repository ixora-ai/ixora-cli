import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ixora-cli#137: `teams run --stream` (and `workflows run --stream`) ignored
// the kind's pause event — `handleStreamRun` only mapped the agent's
// `RunPaused`, so a `TeamRunPaused` / `WorkflowPaused` produced no hint,
// exit 0, and never handed off to the `--bypass-confirmations` watch loop.
// A streamed pause must now surface exactly like a polled PAUSED run.

const mergePausedRunSpy = vi.fn();
vi.mock("../../src/lib/agentos-paused-runs.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/agentos-paused-runs.js")
  >("../../src/lib/agentos-paused-runs.js");
  return {
    ...actual,
    mergePausedRun: (state: unknown) => mergePausedRunSpy(state),
    writePausedRun: vi.fn(),
    readPausedRun: vi.fn().mockReturnValue(null),
    listPausedRuns: vi.fn().mockReturnValue([]),
    deletePausedRun: vi.fn(),
  };
});

const requestFn = vi.fn();
const teamRunStreamFn = vi.fn();
const teamContinueFn = vi.fn();
const agentContinueFn = vi.fn();

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    agents = {
      get: vi.fn(),
      run: vi.fn(),
      runStream: vi.fn(),
      continue: agentContinueFn,
    };
    teams = {
      get: vi.fn(),
      run: vi.fn(),
      runStream: teamRunStreamFn,
      continue: teamContinueFn,
    };
    workflows = {
      get: vi.fn(),
      run: vi.fn(),
      runStream: vi.fn(),
      continue: vi.fn(),
    };
  }
  return { AgentOSClient };
});

const { handleStreamRun, EXIT_CODE_PAUSED } = await import(
  "../../src/lib/agentos-stream.js"
);
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import(
  "../../src/lib/agentos-context.js"
);
const { Command } = await import("commander");

const PENDING_TOOL = {
  tool_call_id: "tc-t1",
  tool_name: "validate_and_run_sql",
  tool_args: { statement: "SELECT 1 FROM SYSIBM.SYSDUMMY1" },
  requires_confirmation: true,
  confirmed: null,
  confirmation_note: null,
};

const TEAM_REQUIREMENTS = [
  {
    id: "req-t1",
    created_at: "2026-09-04T20:01:34.912618+00:00",
    tool_execution: PENDING_TOOL,
  },
];

// The wire shape agno emits (see the issue's evidence): TeamRunStarted
// carries the session, TeamRunPaused carries tools[] + requirements[].
const TEAM_STREAM = [
  {
    event: "TeamRunStarted",
    run_id: "run-T1",
    session_id: "sess-T1",
    team_id: "ibmi-team",
  },
  {
    event: "TeamRunContent",
    run_id: "run-T1",
    session_id: "sess-T1",
    team_id: "ibmi-team",
    content: "",
  },
  {
    event: "TeamRunPaused",
    run_id: "run-T1",
    session_id: "sess-T1",
    team_id: "ibmi-team",
    content:
      "Team run paused. The following require input:\n- team: validate_and_run_sql requires confirmation",
    tools: [PENDING_TOOL],
    requirements: TEAM_REQUIREMENTS,
  },
];

const WORKFLOW_STREAM = [
  {
    event: "WorkflowStarted",
    run_id: "run-W1",
    session_id: "sess-W1",
    workflow_id: "wf-1",
  },
  {
    event: "WorkflowPaused",
    run_id: "run-W1",
    session_id: "sess-W1",
    workflow_id: "wf-1",
    status: "PAUSED",
    paused_step_name: "apply",
    pause_kind: "confirmation",
    step_requirements: [
      {
        step_id: "step-apply",
        step_name: "apply",
        requires_confirmation: true,
        confirmation_message: "Apply the change?",
        confirmed: null,
      },
    ],
  },
];

const AGENT_STREAM = [
  { event: "RunStarted", run_id: "run-A1", session_id: "sess-A1" },
  { event: "RunPaused", run_id: "run-A1", tools: [PENDING_TOOL] },
];

// Polled run results the watch loop sees after the streamed pause.
const POLLED_PAUSED_TEAM = {
  run_id: "run-T1",
  session_id: "sess-T1",
  status: "PAUSED",
  requirements: TEAM_REQUIREMENTS,
};
const POLLED_COMPLETED_TEAM = {
  run_id: "run-T1",
  session_id: "sess-T1",
  status: "COMPLETED",
  content: "The query returned 1.",
};

function fakeStream(events: Array<Record<string, unknown>>) {
  async function* gen() {
    for (const event of events) yield event;
  }
  return Object.assign(gen(), { abort: () => {} });
}

describe("streamed pauses for every kind (#137)", () => {
  let stderr: string[];
  let originalExitCode: number | string | undefined;

  beforeEach(() => {
    resetClient();
    clearAgentOSContext();
    mergePausedRunSpy.mockClear();
    requestFn.mockReset();
    teamRunStreamFn.mockReset();
    teamContinueFn.mockReset().mockResolvedValue({});
    agentContinueFn.mockReset();
    originalExitCode = process.exitCode;
    process.exitCode = 0;
    stderr = [];
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation((s) => {
      stderr.push(String(s));
      return true;
    });
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
  });

  it("team: TeamRunPaused sets exit 4, prints the teams-continue hint, and reports the pause", async () => {
    const result = await handleStreamRun(
      new Command(),
      // biome-ignore lint/suspicious/noExplicitAny: test fixture stream shape
      fakeStream(TEAM_STREAM) as any,
      "team",
      { resourceId: "ibmi-team" },
    );

    expect(process.exitCode).toBe(EXIT_CODE_PAUSED);
    expect(result).toEqual({
      paused: true,
      runId: "run-T1",
      sessionId: "sess-T1",
      pendingTools: [
        expect.objectContaining({
          tool_call_id: "tc-t1",
          tool_name: "validate_and_run_sql",
        }),
      ],
    });

    const hint = stderr.join("");
    expect(hint).toContain("[Run Paused -- 1 tool call(s) need confirmation]");
    expect(hint).toContain("validate_and_run_sql");
    expect(hint).toContain(`Args: ${JSON.stringify(PENDING_TOOL.tool_args)}`);
    // A table user has no requirements[] to copy: the hint names commands
    // that read the paused run from the server.
    expect(hint).toContain(
      "Approve: ixora teams continue ibmi-team run-T1 --session-id sess-T1 --confirm",
    );
    expect(hint).toContain(
      "Reject:  ixora teams continue ibmi-team run-T1 --session-id sess-T1 --reject ['<note>']",
    );
    expect(hint).not.toContain("-o json");
    // The agent resume surface must never be suggested for a team.
    expect(hint).not.toContain("agents continue");
    expect(mergePausedRunSpy).not.toHaveBeenCalled();
  });

  it("workflow: WorkflowPaused sets exit 4 and prints the step_requirements hint", async () => {
    const result = await handleStreamRun(
      new Command(),
      // biome-ignore lint/suspicious/noExplicitAny: test fixture stream shape
      fakeStream(WORKFLOW_STREAM) as any,
      "workflow",
      { resourceId: "wf-1" },
    );

    expect(process.exitCode).toBe(EXIT_CODE_PAUSED);
    expect(result).toEqual({
      paused: true,
      runId: "run-W1",
      sessionId: "sess-W1",
      pendingTools: [],
    });
    const hint = stderr.join("");
    expect(hint).toContain("[Run Paused -- step 'apply' needs input]");
    expect(hint).toContain(
      "ixora workflows continue wf-1 run-W1 --session-id sess-W1 '<step_requirements JSON>'",
    );
    expect(mergePausedRunSpy).not.toHaveBeenCalled();
  });

  it("agent: RunPaused still caches the pending tools and prints the confirm/reject hint", async () => {
    const result = await handleStreamRun(
      new Command(),
      // biome-ignore lint/suspicious/noExplicitAny: test fixture stream shape
      fakeStream(AGENT_STREAM) as any,
      "agent",
      { resourceId: "ibmi-agent", prompt: "run SELECT 1" },
    );

    expect(process.exitCode).toBe(EXIT_CODE_PAUSED);
    expect(result.paused).toBe(true);
    expect(result.runId).toBe("run-A1");
    expect(result.sessionId).toBe("sess-A1");
    expect(mergePausedRunSpy).toHaveBeenCalledOnce();
    expect(mergePausedRunSpy.mock.calls[0]?.[0]).toMatchObject({
      agent_id: "ibmi-agent",
      run_id: "run-A1",
      session_id: "sess-A1",
      prompt: "run SELECT 1",
      tools: [expect.objectContaining({ tool_call_id: "tc-t1" })],
    });
    expect(stderr.join("")).toContain(
      "ixora agents continue run-A1 --confirm --stream",
    );
  });

  it("teams run --stream leaves the run paused (exit 4) and issues no continue", async () => {
    teamRunStreamFn.mockResolvedValue(fakeStream(TEAM_STREAM));

    await createProgram().parseAsync([
      "node",
      "ixora",
      "teams",
      "run",
      "ibmi-team",
      "run SELECT 1",
      "--stream",
      "--url",
      "http://test",
    ]);

    expect(process.exitCode).toBe(EXIT_CODE_PAUSED);
    expect(teamContinueFn).not.toHaveBeenCalled();
    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr.join("")).toContain(
      "ixora teams continue ibmi-team run-T1 --session-id sess-T1 --confirm",
    );
  });

  it("teams run --stream --bypass-confirmations drives the streamed pause with `requirements` to COMPLETED", async () => {
    teamRunStreamFn.mockResolvedValue(fakeStream(TEAM_STREAM));
    requestFn
      .mockResolvedValueOnce(POLLED_PAUSED_TEAM)
      .mockResolvedValueOnce(POLLED_COMPLETED_TEAM);

    await createProgram().parseAsync([
      "node",
      "ixora",
      "teams",
      "run",
      "ibmi-team",
      "run SELECT 1",
      "--stream",
      "--bypass-confirmations",
      "--url",
      "http://test",
    ]);

    // The watch loop polled the paused run with the streamed session id ...
    expect(requestFn).toHaveBeenCalledTimes(2);
    expect(requestFn.mock.calls[0]?.[1]).toBe(
      "/teams/ibmi-team/runs/run-T1?session_id=sess-T1",
    );
    // ... approved via the team route's `requirements` (never `tools`) ...
    expect(agentContinueFn).not.toHaveBeenCalled();
    expect(teamContinueFn).toHaveBeenCalledOnce();
    const [teamId, runId, opts] = teamContinueFn.mock.calls[0]!;
    expect(teamId).toBe("ibmi-team");
    expect(runId).toBe("run-T1");
    expect(opts.sessionId).toBe("sess-T1");
    expect("tools" in opts).toBe(false);
    const requirements = JSON.parse(opts.requirements as string) as Array<{
      id: string;
      tool_execution: Record<string, unknown>;
    }>;
    expect(requirements).toHaveLength(1);
    expect(requirements[0]).toMatchObject({
      id: "req-t1",
      tool_execution: { tool_call_id: "tc-t1", confirmed: true },
    });
    // ... and the run finished: the pause's exit 4 is superseded by success.
    expect(process.exitCode).toBe(0);
    expect(stderr.join("")).toContain(
      "auto-confirmed 1 tool(s): validate_and_run_sql",
    );
  });

  describe("teams continue --confirm and --reject", () => {
    const cont = (...args: string[]) =>
      createProgram().parseAsync([
        "node",
        "ixora",
        "teams",
        "continue",
        "ibmi-team",
        "run-T1",
        ...args,
        "--url",
        "http://test",
      ]);

    it("--confirm reads the paused run in its session and resends requirements[] confirmed", async () => {
      requestFn.mockResolvedValueOnce(POLLED_PAUSED_TEAM);
      await cont("--session-id", "sess-T1", "--confirm");
      expect(requestFn.mock.calls[0]?.[1]).toBe("/teams/ibmi-team/runs/run-T1?session_id=sess-T1");
      expect(teamContinueFn).toHaveBeenCalledOnce();
      const [, , opts] = teamContinueFn.mock.calls[0]!;
      expect(opts.sessionId).toBe("sess-T1");
      expect(JSON.parse(opts.requirements as string)).toEqual([
        { ...TEAM_REQUIREMENTS[0], tool_execution: { ...PENDING_TOOL, confirmed: true } },
      ]);
    });

    it("--reject <note> stamps confirmed false and the note on the requirement and its tool execution", async () => {
      requestFn.mockResolvedValueOnce(POLLED_PAUSED_TEAM);
      await cont("--session-id", "sess-T1", "--reject", "not today");
      const [, , opts] = teamContinueFn.mock.calls[0]!;
      expect(JSON.parse(opts.requirements as string)).toEqual([
        {
          ...TEAM_REQUIREMENTS[0],
          confirmation_note: "not today",
          tool_execution: { ...PENDING_TOOL, confirmed: false, confirmation_note: "not today" },
        },
      ]);
    });

    it("leaves an already decided requirement as issued", async () => {
      const decided = { id: "req-t0", tool_execution: { ...PENDING_TOOL, tool_call_id: "tc-t0", confirmed: true } };
      requestFn.mockResolvedValueOnce({ ...POLLED_PAUSED_TEAM, requirements: [decided, ...TEAM_REQUIREMENTS] });
      await cont("--session-id", "sess-T1", "--reject");
      const sent = JSON.parse(teamContinueFn.mock.calls[0]![2].requirements as string);
      expect(sent[0]).toEqual(decided);
      expect(sent[1].tool_execution.confirmed).toBe(false);
      expect("confirmation_note" in sent[1]).toBe(false);
    });

    it("needs --session-id and sends nothing without it", async () => {
      await cont("--confirm");
      expect(process.exitCode).toBe(1);
      expect(requestFn).not.toHaveBeenCalled();
      expect(teamContinueFn).not.toHaveBeenCalled();
      expect(stderr.join("")).toContain(
        "ixora teams continue ibmi-team run-T1 --confirm --session-id <session_id>",
      );
    });

    it("refuses a run that is not waiting for a confirmation", async () => {
      requestFn.mockResolvedValueOnce(POLLED_COMPLETED_TEAM);
      await cont("--session-id", "sess-T1", "--confirm");
      expect(process.exitCode).toBe(1);
      expect(teamContinueFn).not.toHaveBeenCalled();
      expect(stderr.join("")).toContain("Run run-T1 is not waiting for a tool confirmation (status COMPLETED).");
    });

    it("refuses --confirm with --requirements", async () => {
      await cont("--session-id", "sess-T1", "--confirm", "--requirements", "[]");
      expect(process.exitCode).toBe(1);
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr.join("")).toContain("Pass one of --confirm, --reject and --requirements.");
    });
  });
});
