import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Verifies the --background / --bypass-confirmations flag guards on
// `agents run` and the `runs` command — each invalid combination must fail
// fast (exit 1) before any network call — and that `--model` reaches the run
// form.

const getFn = vi.fn().mockResolvedValue({ id: "ag-1", name: "Agent" });
const requestFn = vi.fn();
const runFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    agents = { get: getFn, run: runFn, continue: vi.fn() };
    teams = { get: vi.fn(), run: vi.fn(), continue: vi.fn() };
    workflows = { get: vi.fn(), run: vi.fn(), continue: vi.fn() };
  }
  return { AgentOSClient };
});

const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import(
  "../../src/lib/agentos-context.js"
);

describe("agents run / runs flag validation", () => {
  let stdout: string[];
  let originalExitCode: number | string | undefined;

  beforeEach(() => {
    resetClient();
    clearAgentOSContext();
    getFn.mockClear();
    requestFn.mockClear();
    originalExitCode = process.exitCode;
    process.exitCode = 0;
    stdout = [];
    vi.spyOn(process.stdout, "write").mockImplementation((s) => {
      stdout.push(String(s));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
  });

  it("rejects --background combined with --stream", async () => {
    await createProgram().parseAsync([
      "node",
      "ixora",
      "agents",
      "run",
      "ag-1",
      "hi",
      "--background",
      "--stream",
      "--url",
      "http://test",
    ]);
    expect(process.exitCode).toBe(1);
    expect(requestFn).not.toHaveBeenCalled();
  });

  it("--background --dry-run emits a plan and makes no run request", async () => {
    await createProgram().parseAsync([
      "node",
      "ixora",
      "agents",
      "run",
      "ag-1",
      "hi",
      "--background",
      "--dry-run",
      "--url",
      "http://test",
    ]);
    const out = JSON.parse(stdout.join(""));
    expect(out.dry_run).toBe(true);
    expect(out.action).toBe("agents.run.background");
    expect(out.payload.background).toBe(true);
    expect(out.payload.stream).toBe(false);
    expect(getFn).toHaveBeenCalledOnce();
    expect(requestFn).not.toHaveBeenCalled();
  });

  it("--model posts the run form with the model; the SDK's run() has no such field", async () => {
    requestFn.mockResolvedValueOnce({ run_id: "r1", content: "ok", status: "COMPLETED" });

    await createProgram().parseAsync([
      "node", "ixora", "agents", "run", "ag-1", "hi",
      "--model", "anthropic:claude-opus-4-6", "-o", "json", "--url", "http://test",
    ]);

    expect(runFn).not.toHaveBeenCalled();
    const [method, path, options] = requestFn.mock.calls[0] ?? [];
    expect([method, path]).toEqual(["POST", "/agents/ag-1/runs"]);
    const form = (options as { body: FormData }).body;
    expect(Object.fromEntries(form.entries())).toEqual({
      message: "hi",
      stream: "false",
      model: "anthropic:claude-opus-4-6",
    });
  });

  it("without --model the run goes through the SDK unchanged", async () => {
    runFn.mockResolvedValueOnce({ run_id: "r1", content: "ok", status: "COMPLETED" });

    await createProgram().parseAsync([
      "node", "ixora", "agents", "run", "ag-1", "hi", "-o", "json", "--url", "http://test",
    ]);

    expect(runFn).toHaveBeenCalledWith("ag-1", expect.objectContaining({ message: "hi" }));
    expect(requestFn).not.toHaveBeenCalled();
  });

  it("--model rejects a value that is not provider:model-id before any request", async () => {
    const stderr: string[] = [];
    vi.mocked(process.stderr.write).mockImplementation((s) => {
      stderr.push(String(s));
      return true;
    });
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
    await expect(
      createProgram().parseAsync(["node", "ixora", "agents", "run", "ag-1", "hi", "--model", "opus", "--url", "http://test"]),
    ).rejects.toThrow("__exit__");
    expect(stderr.join("")).toContain("Expected provider:model-id");
    expect(requestFn).not.toHaveBeenCalled();
    expect(runFn).not.toHaveBeenCalled();
  });

  it("--dry-run shows the model in the payload", async () => {
    await createProgram().parseAsync([
      "node", "ixora", "agents", "run", "ag-1", "hi",
      "--model", "openai:gpt-4o", "--dry-run", "--url", "http://test",
    ]);
    expect(JSON.parse(stdout.join("")).payload.model).toBe("openai:gpt-4o");
  });
});
