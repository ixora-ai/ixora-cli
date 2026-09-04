import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `teams continue` and `workflows continue` send what their AgentOS routes
// read: teams `requirements` (+ `input` for a follow-up message), workflows
// `step_requirements`. Neither ever sends the agent route's `tools`.

const teamContinueFn = vi.fn();
const workflowContinueFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    request = vi.fn();
    agents = { continue: vi.fn() };
    teams = { continue: teamContinueFn };
    workflows = { continue: workflowContinueFn };
  }
  return { AgentOSClient };
});

const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import(
  "../../src/lib/agentos-context.js"
);

const REQUIREMENTS = JSON.stringify([
  {
    id: "req-1",
    tool_execution: {
      tool_call_id: "tc-1",
      tool_name: "validate_and_run_sql",
      requires_confirmation: true,
      confirmed: true,
    },
  },
]);

const STEP_REQUIREMENTS = JSON.stringify([
  { step_id: "step-plan", requires_confirmation: true, confirmed: true },
  { step_id: "step-apply", requires_confirmation: true, confirmed: true },
]);

async function run(...args: string[]): Promise<void> {
  await createProgram().parseAsync([
    "node",
    "ixora",
    ...args,
    "--url",
    "http://test",
  ]);
}

describe("teams continue / workflows continue payloads", () => {
  let originalExitCode: number | string | undefined;

  beforeEach(() => {
    process.env.IXORA_FEATURE_WORKFLOWS = "1";
    resetClient();
    clearAgentOSContext();
    teamContinueFn.mockReset().mockResolvedValue({ status: "COMPLETED" });
    workflowContinueFn.mockReset().mockResolvedValue({ status: "COMPLETED" });
    originalExitCode = process.exitCode;
    process.exitCode = 0;
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    delete process.env.IXORA_FEATURE_WORKFLOWS;
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
  });

  it("teams continue <message> sends the message as `input`", async () => {
    await run("teams", "continue", "ibmi-team", "run-1", "expand on finding #3");
    expect(teamContinueFn).toHaveBeenCalledOnce();
    const [teamId, runId, opts] = teamContinueFn.mock.calls[0]!;
    expect(teamId).toBe("ibmi-team");
    expect(runId).toBe("run-1");
    expect(opts).toMatchObject({ input: "expand on finding #3", stream: false });
    expect("requirements" in opts).toBe(false);
    expect("tools" in opts).toBe(false);
    expect(process.exitCode).toBe(0);
  });

  it("teams continue --requirements sends the stamped requirements[] verbatim", async () => {
    await run(
      "teams",
      "continue",
      "ibmi-team",
      "run-1",
      "--requirements",
      REQUIREMENTS,
      "--session-id",
      "sess-1",
    );
    const [, , opts] = teamContinueFn.mock.calls[0]!;
    expect(opts.requirements).toBe(REQUIREMENTS);
    expect(opts.sessionId).toBe("sess-1");
    expect("input" in opts).toBe(false);
    expect("tools" in opts).toBe(false);
  });

  it("teams continue accepts both a message and --requirements", async () => {
    await run(
      "teams",
      "continue",
      "ibmi-team",
      "run-1",
      "then summarize",
      "--requirements",
      REQUIREMENTS,
    );
    const [, , opts] = teamContinueFn.mock.calls[0]!;
    expect(opts.requirements).toBe(REQUIREMENTS);
    expect(opts.input).toBe("then summarize");
  });

  it("teams continue with neither a message nor --requirements is an input error", async () => {
    await run("teams", "continue", "ibmi-team", "run-1");
    expect(teamContinueFn).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("teams continue rejects a --requirements value that is not a JSON array", async () => {
    await run("teams", "continue", "ibmi-team", "run-1", "--requirements", "yes");
    expect(teamContinueFn).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("workflows continue sends the step_requirements[] as `stepRequirements`", async () => {
    await run("workflows", "continue", "wf-1", "run-1", STEP_REQUIREMENTS);
    expect(workflowContinueFn).toHaveBeenCalledOnce();
    const [workflowId, runId, opts] = workflowContinueFn.mock.calls[0]!;
    expect(workflowId).toBe("wf-1");
    expect(runId).toBe("run-1");
    expect(opts.stepRequirements).toBe(STEP_REQUIREMENTS);
    expect(opts.stream).toBe(false);
    expect("tools" in opts).toBe(false);
    const steps = JSON.parse(opts.stepRequirements as string) as Array<{
      step_id: string;
    }>;
    expect(steps.map((s) => s.step_id)).toEqual(["step-plan", "step-apply"]);
    expect(process.exitCode).toBe(0);
  });

  it("workflows continue rejects a free-text message (the route has no input field)", async () => {
    await run("workflows", "continue", "wf-1", "run-1", "proceed to step 3");
    expect(workflowContinueFn).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });
});
