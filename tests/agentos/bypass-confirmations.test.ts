import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Verifies --bypass-confirmations: the watchRun auto-confirm loop drives a
// paused run to completion (and stops at exit 4 without bypass), and a
// foreground `run --bypass-confirmations` wires into the same loop.

const requestFn = vi.fn();
const continueFn = vi.fn();
const teamContinueFn = vi.fn();
const workflowContinueFn = vi.fn();
const runFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    agents = { run: runFn, continue: continueFn };
    teams = { continue: teamContinueFn };
    workflows = { continue: workflowContinueFn };
  }
  return { AgentOSClient };
});

const tmpHome = mkdtempSync(join(tmpdir(), "ixora-bypass-"));
mkdirSync(join(tmpHome, ".ixora"), { recursive: true });

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/constants.js")
  >("../../src/lib/constants.js");
  return { ...actual, IXORA_DIR: join(tmpHome, ".ixora") };
});

const { watchRun } = await import("../../src/lib/agentos-runs-command.js");
const { buildConfirmStepRequirementsPayload } = await import(
  "../../src/lib/agentos-continue.js"
);
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import(
  "../../src/lib/agentos-context.js"
);
const { AgentOSClient } = await import("@worksofadam/agentos-sdk");
const { Command } = await import("commander");
const { writeBackgroundRun, listBackgroundRuns, deleteBackgroundRun } =
  await import("../../src/lib/agentos-background-runs.js");

const PAUSED = {
  run_id: "run-1",
  session_id: "sess-1",
  status: "PAUSED",
  tools: [
    {
      tool_call_id: "tc-1",
      tool_name: "drop_table",
      tool_args: {},
      requires_confirmation: true,
      confirmed: null,
    },
  ],
};
const COMPLETED = {
  run_id: "run-1",
  session_id: "sess-1",
  status: "COMPLETED",
  content: "done",
};

// Team pause as the run route returns it: requirements[] carries one entry
// already resolved in an earlier round and one still awaiting confirmation.
const PAUSED_TEAM = {
  run_id: "run-1",
  session_id: "sess-1",
  status: "PAUSED",
  requirements: [
    {
      id: "req-done",
      created_at: "2026-09-04T10:00:00Z",
      tool_execution: {
        tool_call_id: "tc-done",
        tool_name: "list_schemas",
        tool_args: {},
        requires_confirmation: false,
        confirmed: true,
        confirmation_note: null,
      },
    },
    {
      id: "req-pending",
      created_at: "2026-09-04T10:00:01Z",
      member_agent_id: "ibmi-agent",
      tool_execution: {
        tool_call_id: "tc-pending",
        tool_name: "validate_and_run_sql",
        tool_args: { statement: "SELECT 1 FROM SYSIBM.SYSDUMMY1" },
        requires_confirmation: true,
        confirmed: null,
        confirmation_note: null,
      },
    },
  ],
};

// Workflow pause: step_requirements[] is history + the active (last) entry.
const PAUSED_WORKFLOW = {
  run_id: "run-1",
  session_id: "sess-1",
  status: "PAUSED",
  step_requirements: [
    {
      step_id: "step-plan",
      step_name: "plan",
      requires_confirmation: true,
      confirmed: true,
    },
    {
      step_id: "step-apply",
      step_name: "apply",
      requires_confirmation: true,
      confirmation_message: "Apply the change?",
      confirmed: null,
    },
  ],
};

describe("watchRun auto-confirm loop", () => {
  let originalExitCode: number | string | undefined;

  beforeEach(() => {
    resetClient();
    clearAgentOSContext();
    for (const r of listBackgroundRuns()) deleteBackgroundRun(r.run_id);
    requestFn.mockReset();
    continueFn.mockReset().mockResolvedValue({});
    teamContinueFn.mockReset().mockResolvedValue({});
    workflowContinueFn.mockReset().mockResolvedValue({});
    runFn.mockReset();
    originalExitCode = process.exitCode;
    process.exitCode = 0;
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
  });

  it("auto-confirms a paused run and continues until COMPLETED", async () => {
    requestFn.mockResolvedValueOnce(PAUSED).mockResolvedValueOnce(COMPLETED);
    const client = new AgentOSClient({ baseUrl: "http://test" });
    await watchRun(
      client,
      new Command(),
      "agent",
      { resourceId: "ag-1", runId: "run-1", sessionId: "sess-1" },
      { bypass: true, intervalMs: 1 },
    );
    expect(continueFn).toHaveBeenCalledOnce();
    const payload = JSON.parse(
      continueFn.mock.calls[0]?.[2]?.tools as string,
    ) as Array<{ confirmed: boolean }>;
    expect(payload[0]?.confirmed).toBe(true);
    expect(process.exitCode).toBe(0);
  });

  it("team: resends requirements[] as issued with confirmed stamped — never tools", async () => {
    requestFn
      .mockResolvedValueOnce(PAUSED_TEAM)
      .mockResolvedValueOnce(COMPLETED);
    const client = new AgentOSClient({ baseUrl: "http://test" });
    await watchRun(
      client,
      new Command(),
      "team",
      { resourceId: "ibmi-team", runId: "run-1", sessionId: "sess-1" },
      { bypass: true, intervalMs: 1 },
    );
    expect(continueFn).not.toHaveBeenCalled();
    expect(teamContinueFn).toHaveBeenCalledOnce();
    const [teamId, runId, opts] = teamContinueFn.mock.calls[0]!;
    expect(teamId).toBe("ibmi-team");
    expect(runId).toBe("run-1");
    expect(opts.sessionId).toBe("sess-1");
    expect(opts.stream).toBe(false);
    expect("tools" in opts).toBe(false);
    const requirements = JSON.parse(opts.requirements as string) as Array<
      Record<string, unknown> & { tool_execution: Record<string, unknown> }
    >;
    // Every entry resent as issued (ids + tool_call_ids kept, member field
    // untouched); only the pending one gains confirmed:true.
    expect(requirements).toHaveLength(2);
    expect(requirements[0]).toEqual(PAUSED_TEAM.requirements[0]);
    expect(requirements[1]).toMatchObject({
      id: "req-pending",
      member_agent_id: "ibmi-agent",
      tool_execution: {
        tool_call_id: "tc-pending",
        tool_name: "validate_and_run_sql",
        requires_confirmation: true,
        confirmed: true,
      },
    });
    expect(process.exitCode).toBe(0);
  });

  it("workflow: resends the whole step_requirements[] with the LAST entry confirmed", async () => {
    requestFn
      .mockResolvedValueOnce(PAUSED_WORKFLOW)
      .mockResolvedValueOnce(COMPLETED);
    const client = new AgentOSClient({ baseUrl: "http://test" });
    await watchRun(
      client,
      new Command(),
      "workflow",
      { resourceId: "wf-1", runId: "run-1", sessionId: "sess-1" },
      { bypass: true, intervalMs: 1 },
    );
    expect(continueFn).not.toHaveBeenCalled();
    expect(workflowContinueFn).toHaveBeenCalledOnce();
    const [workflowId, runId, opts] = workflowContinueFn.mock.calls[0]!;
    expect(workflowId).toBe("wf-1");
    expect(runId).toBe("run-1");
    expect(opts.sessionId).toBe("sess-1");
    expect("tools" in opts).toBe(false);
    const steps = JSON.parse(opts.stepRequirements as string) as Array<
      Record<string, unknown>
    >;
    expect(steps).toHaveLength(2);
    expect(steps[0]).toEqual(PAUSED_WORKFLOW.step_requirements[0]);
    expect(steps[1]).toEqual({
      ...PAUSED_WORKFLOW.step_requirements[1],
      confirmed: true,
    });
    expect(process.exitCode).toBe(0);
  });

  it("workflow: confirms nested executor tool pauses on the active entry", async () => {
    const paused = {
      ...PAUSED_WORKFLOW,
      step_requirements: [
        {
          step_id: "step-sql",
          step_name: "sql",
          requires_executor_input: true,
          executor_type: "agent",
          executor_requirements: [
            {
              id: "req-x",
              tool_execution: {
                tool_call_id: "tc-x",
                tool_name: "validate_and_run_sql",
                requires_confirmation: true,
                confirmed: null,
              },
            },
          ],
        },
      ],
    };
    requestFn.mockResolvedValueOnce(paused).mockResolvedValueOnce(COMPLETED);
    const client = new AgentOSClient({ baseUrl: "http://test" });
    await watchRun(
      client,
      new Command(),
      "workflow",
      { resourceId: "wf-1", runId: "run-1", sessionId: "sess-1" },
      { bypass: true, intervalMs: 1 },
    );
    const steps = JSON.parse(
      workflowContinueFn.mock.calls[0]![2].stepRequirements as string,
    ) as Array<{
      step_id: string;
      executor_requirements: Array<{ id: string; tool_execution: Record<string, unknown> }>;
    }>;
    expect(steps[0]?.step_id).toBe("step-sql");
    expect(steps[0]?.executor_requirements[0]).toMatchObject({
      id: "req-x",
      tool_execution: { tool_call_id: "tc-x", confirmed: true },
    });
    expect(process.exitCode).toBe(0);
  });

  it("workflow: leaves a user-input pause alone (exit 4) — bypass cannot answer it", async () => {
    requestFn.mockResolvedValueOnce({
      ...PAUSED_WORKFLOW,
      step_requirements: [
        {
          step_id: "step-ask",
          step_name: "ask",
          requires_user_input: true,
          user_input_schema: [{ name: "library", field_type: "str" }],
        },
      ],
    });
    const client = new AgentOSClient({ baseUrl: "http://test" });
    await watchRun(
      client,
      new Command(),
      "workflow",
      { resourceId: "wf-1", runId: "run-1", sessionId: "sess-1" },
      { bypass: true, intervalMs: 1 },
    );
    expect(workflowContinueFn).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(4);
  });

  it("workflow: leaves an error pause alone (exit 4) — the confirmed step failed with on_error=pause", async () => {
    // 'apply' was confirmed in an earlier round (last step_requirements entry
    // resolved), then failed: agno leaves step_requirements untouched and
    // records the pause in error_requirements, which the continue route has
    // no field for. Re-"approving" the unchanged entry would only earn a 400.
    requestFn.mockResolvedValueOnce({
      ...PAUSED_WORKFLOW,
      step_requirements: [
        PAUSED_WORKFLOW.step_requirements[0],
        { ...PAUSED_WORKFLOW.step_requirements[1], confirmed: true },
      ],
      error_requirements: [
        {
          step_id: "step-apply",
          step_name: "apply",
          step_index: 1,
          error_message: "division by zero",
          error_type: "ZeroDivisionError",
          retry_count: 0,
          decision: null,
        },
      ],
    });
    const client = new AgentOSClient({ baseUrl: "http://test" });
    await watchRun(
      client,
      new Command(),
      "workflow",
      { resourceId: "wf-1", runId: "run-1", sessionId: "sess-1" },
      { bypass: true, intervalMs: 1 },
    );
    expect(workflowContinueFn).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(4);
    const stderr = vi
      .mocked(process.stderr.write)
      .mock.calls.map((c) => String(c[0]))
      .join("");
    expect(stderr).not.toMatch(/auto-approved/);
    expect(stderr).toMatch(/step 'apply' failed/);
    expect(stderr).toMatch(/ZeroDivisionError: division by zero/);
    expect(stderr).toMatch(/ixora workflows cancel wf-1 run-1/);
    // The step_requirements resume hint would mislead here: it cannot
    // resolve an error requirement.
    expect(stderr).not.toMatch(/step_requirements JSON/);
  });

  it("buildConfirmStepRequirementsPayload confirms only an entry still awaiting its decision", () => {
    const pending = { step_id: "s", requires_confirmation: true, confirmed: null };
    expect(
      JSON.parse(buildConfirmStepRequirementsPayload([pending]) ?? "null"),
    ).toEqual([{ ...pending, confirmed: true }]);
    // Already decided (confirmed or rejected) or never confirmation-gated:
    // nothing to approve, leave the run paused.
    expect(
      buildConfirmStepRequirementsPayload([{ ...pending, confirmed: true }]),
    ).toBeNull();
    expect(
      buildConfirmStepRequirementsPayload([{ ...pending, confirmed: false }]),
    ).toBeNull();
    expect(
      buildConfirmStepRequirementsPayload([
        { step_id: "s", requires_confirmation: false },
      ]),
    ).toBeNull();
  });

  it("stops at the pause with exit 4 when bypass is off", async () => {
    requestFn.mockResolvedValueOnce(PAUSED);
    const client = new AgentOSClient({ baseUrl: "http://test" });
    await watchRun(
      client,
      new Command(),
      "agent",
      { resourceId: "ag-1", runId: "run-1", sessionId: "sess-1" },
      { bypass: false, intervalMs: 1 },
    );
    expect(continueFn).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(4);
  });

  it("polls through RUNNING until COMPLETED", async () => {
    requestFn
      .mockResolvedValueOnce({ status: "RUNNING" })
      .mockResolvedValueOnce(COMPLETED);
    const client = new AgentOSClient({ baseUrl: "http://test" });
    await watchRun(
      client,
      new Command(),
      "agent",
      { resourceId: "ag-1", runId: "run-1", sessionId: "sess-1" },
      { bypass: true, intervalMs: 1 },
    );
    expect(process.exitCode).toBe(0);
  });

  it("foreground `run --bypass-confirmations` drives a paused run to done", async () => {
    runFn.mockResolvedValue(PAUSED);
    requestFn.mockResolvedValueOnce(PAUSED).mockResolvedValueOnce(COMPLETED);

    await createProgram().parseAsync([
      "node",
      "ixora",
      "agents",
      "run",
      "ag-1",
      "drop the temp tables",
      "--bypass-confirmations",
      "--url",
      "http://test",
    ]);

    expect(runFn).toHaveBeenCalledOnce();
    expect(continueFn).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(0);
  });

  it("`runs --watch` honors the bypass intent recorded at run creation", async () => {
    // The run was started with `run --background --bypass-confirmations`, so
    // the cache carries bypass_confirmations:true — `runs --watch` (which has
    // no --bypass-confirmations flag) must still auto-confirm.
    writeBackgroundRun({
      run_id: "run-1",
      resource_type: "agent",
      resource_id: "ag-1",
      session_id: "sess-1",
      status: "PENDING",
      prompt: "drop the temp tables",
      started_at: new Date().toISOString(),
      bypass_confirmations: true,
    });
    requestFn.mockResolvedValueOnce(PAUSED).mockResolvedValueOnce(COMPLETED);

    await createProgram().parseAsync([
      "node",
      "ixora",
      "agents",
      "runs",
      "run-1",
      "--watch",
      "--url",
      "http://test",
    ]);

    expect(continueFn).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(0);
  });
});
