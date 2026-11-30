import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A run without --stream answers only when the run finishes, so `run` and
// `continue` wait RUN_TIMEOUT_SECONDS, not the shared 60 s default, unless
// --timeout bounds them. When the wait runs out, the run may still be going
// on the server: the CLI says where to look instead of `API error (0)`.

const timeouts: Array<number | undefined> = [];
const requestFn = vi.fn();
const agentGet = vi.fn();
const agentRun = vi.fn();
const teamRun = vi.fn();
const workflowRun = vi.fn();
const agentContinue = vi.fn();
const teamContinue = vi.fn();
const workflowContinue = vi.fn();

vi.mock("@worksofadam/agentos-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@worksofadam/agentos-sdk")>();
  class AgentOSClient {
    request = requestFn;
    agents = { get: agentGet, run: agentRun, continue: agentContinue };
    teams = { get: vi.fn(), run: teamRun, continue: teamContinue };
    workflows = { get: vi.fn(), run: workflowRun, continue: workflowContinue };
    constructor(opts: { timeout?: number }) {
      timeouts.push(opts.timeout);
    }
  }
  return { ...actual, AgentOSClient };
});

vi.mock("../../src/lib/constants.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/constants.js")>();
  const dir = mkdtempSync(join(tmpdir(), "ixora-run-timeout-"));
  return { ...actual, IXORA_DIR: dir, ENV_FILE: join(dir, ".env") };
});

const { APIError } = await import("@worksofadam/agentos-sdk");
const { createProgram } = await import("../../src/cli.js");
const { RUN_TIMEOUT_SECONDS, resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");
const { CLI_NAME } = await import("../../src/lib/constants.js");

const timedOut = () => new APIError(0, `Request timed out after ${RUN_TIMEOUT_SECONDS * 1000}ms`);

async function run(...args: string[]): Promise<void> {
  await createProgram().parseAsync(["node", "ixora", ...args, "--url", "http://test"]);
}

describe("run timeouts", () => {
  let stderr: string[];
  let originalExitCode: number | string | undefined;

  beforeEach(() => {
    process.env.IXORA_FEATURE_WORKFLOWS = "1";
    resetClient();
    clearAgentOSContext();
    timeouts.length = 0;
    requestFn.mockReset();
    for (const fn of [agentRun, teamRun, workflowRun, agentContinue, teamContinue, workflowContinue]) {
      fn.mockReset().mockResolvedValue({ run_id: "r1", content: "ok", status: "COMPLETED" });
    }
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
    delete process.env.IXORA_FEATURE_WORKFLOWS;
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
  });

  it.each([
    ["agents", agentRun],
    ["teams", teamRun],
    ["workflows", workflowRun],
  ] as const)("%s run waits RUN_TIMEOUT_SECONDS for the run", async (plural, fn) => {
    await run(plural, "run", "c-1", "hi", "-o", "json");
    expect(fn).toHaveBeenCalledOnce();
    expect(timeouts).toContain(RUN_TIMEOUT_SECONDS * 1000);
    expect(RUN_TIMEOUT_SECONDS).toBeGreaterThan(60);
  });

  it("--timeout bounds the run instead", async () => {
    await run("agents", "run", "c-1", "hi", "-o", "json", "--timeout", "30");
    expect(agentRun).toHaveBeenCalledOnce();
    expect(timeouts).not.toContain(RUN_TIMEOUT_SECONDS * 1000);
  });

  it.each([
    ["agents", "agent", agentRun],
    ["teams", "team", teamRun],
    ["workflows", "workflow", workflowRun],
  ] as const)("%s run: a timeout says the run may still be going and how to find it", async (plural, kind, fn) => {
    fn.mockRejectedValue(timedOut());
    await run(plural, "run", "c-1", "hi", "-o", "json");
    const text = stderr.join("");
    expect(text).toContain("may still be running on the server");
    expect(text).toContain(`${CLI_NAME} sessions list --type ${kind} --component-id c-1`);
    expect(text).not.toContain("API error");
    expect(process.exitCode).toBe(1);
  });

  it("names the session when --session-id was given", async () => {
    agentRun.mockRejectedValue(timedOut());
    await run("agents", "run", "c-1", "hi", "--session-id", "s-1", "-o", "json");
    expect(stderr.join("")).toContain(`${CLI_NAME} sessions runs s-1`);
  });

  it.each([
    ["teams", teamContinue, ["--requirements", "[]"]],
    ["workflows", workflowContinue, ["[]"]],
  ] as const)("%s continue: waits RUN_TIMEOUT_SECONDS and reports a timeout", async (plural, fn, extra) => {
    fn.mockRejectedValue(timedOut());
    await run(plural, "continue", "c-1", "r-1", ...extra, "--session-id", "s-1", "-o", "json");
    expect(timeouts).toContain(RUN_TIMEOUT_SECONDS * 1000);
    expect(stderr.join("")).toContain(`${CLI_NAME} sessions runs s-1`);
    expect(process.exitCode).toBe(1);
  });

  it("agents continue: waits RUN_TIMEOUT_SECONDS and reports a timeout", async () => {
    agentContinue.mockRejectedValue(timedOut());
    await run("agents", "continue", "c-1", "r-1", "[]", "--session-id", "s-1", "-o", "json");
    expect(timeouts).toContain(RUN_TIMEOUT_SECONDS * 1000);
    expect(stderr.join("")).toContain(`${CLI_NAME} sessions runs s-1`);
    expect(process.exitCode).toBe(1);
  });

  it("run --bypass-confirmations: the approval's continue waits RUN_TIMEOUT_SECONDS and reports a timeout", async () => {
    const paused = {
      run_id: "r-1",
      session_id: "s-1",
      status: "PAUSED",
      tools: [{ tool_call_id: "tc-1", tool_name: "drop_table", tool_args: {}, requires_confirmation: true, confirmed: null }],
    };
    agentRun.mockResolvedValue(paused);
    requestFn.mockResolvedValue(paused);
    agentContinue.mockRejectedValue(timedOut());
    await run("agents", "run", "c-1", "hi", "--bypass-confirmations", "-o", "json");
    expect(agentContinue).toHaveBeenCalledOnce();
    expect(stderr.join("")).toContain(`${CLI_NAME} sessions runs s-1`);
    expect(stderr.join("")).not.toContain("API error");
    expect(process.exitCode).toBe(1);
  });

  it("a timeout on a read before the run is not reported as a run still going", async () => {
    agentGet.mockRejectedValueOnce(timedOut());
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
    await expect(run("agents", "run", "c-1", "hi", "--dry-run")).rejects.toThrow("__exit__");
    expect(stderr.join("")).not.toContain("may still be running");
  });
});
