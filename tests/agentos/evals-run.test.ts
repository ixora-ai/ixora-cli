import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Asserts the `evals run` subcommand:
//   * mutex/required validation runs at the CLI layer (no SDK call on failure)
//     and reports with the CLI-wide `Error:` prefix + exit 1 (#138)
//   * happy path POSTs to /eval-runs via client.request with a snake_case JSON body
//     (we bypass client.evals.create() because the SDK double-stringifies)
//   * --expected-tool-calls CSV splits to an array
//   * --json projection passes through to the detail output
//   * run/get read Input/Output/Expected Output/Score from eval_input and
//     eval_data (the API has no top-level keys for them) and show the owner

const requestFn = vi.fn();
const evalsGetFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    evals = { get: evalsGetFn };
  }
  // handleError does `err instanceof <SdkError>` checks; provide stubs so the
  // module loads even when our tests never hit those branches.
  class StubError extends Error {}
  return {
    AgentOSClient,
    APIError: StubError,
    AuthenticationError: StubError,
    BadRequestError: StubError,
    InternalServerError: StubError,
    NotFoundError: StubError,
    RateLimitError: StubError,
    RemoteServerUnavailableError: StubError,
    UnprocessableEntityError: StubError,
  };
});

const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import(
  "../../src/lib/agentos-context.js"
);

const BASE = ["--url", "http://test"];
const FIXTURE_RESULT = {
  id: "eval-1",
  name: "demo",
  eval_type: "reliability",
  agent_id: "ag-1",
  eval_data: {
    eval_status: "PASSED",
    passed_tool_calls: ["multiply"],
    failed_tool_calls: [],
  },
  created_at: "2026-01-01T00:00:00Z",
};

// Shape of an accuracy run as GET /eval-runs/{id} returns it: input and
// expected_output live in eval_input, the per-iteration results and the
// aggregate avg_score in eval_data. POST /eval-runs omits eval_input.
const ACCURACY_RESULT = {
  id: "eval-2",
  name: "math",
  eval_type: "accuracy",
  agent_id: "ag-1",
  user_id: "key-1",
  eval_input: {
    input: "What is 2+2?",
    expected_output: "4",
    num_iterations: 1,
  },
  eval_data: {
    run_id: "eval-2",
    results: [
      {
        input: "What is 2+2?",
        output: "2+2 is 4.",
        expected_output: "4",
        score: 10,
        reason: "exact",
      },
    ],
    avg_score: 10,
    mean_score: 10,
    min_score: 10,
    max_score: 10,
    std_dev_score: 0,
  },
  created_at: "2026-01-01T00:00:00Z",
};

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("evals run", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // `evals` is a feature-gated command; enable it for these tests.
    process.env.IXORA_FEATURE_EVALS = "1";
    resetClient();
    clearAgentOSContext();
    requestFn.mockReset();
    requestFn.mockResolvedValue(FIXTURE_RESULT);
    stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation((() => {
        throw new Error("__exit__");
      }) as never);
  });

  afterEach(() => {
    delete process.env.IXORA_FEATURE_EVALS;
    vi.restoreAllMocks();
  });

  it("rejects --agent-id and --team-id together", async () => {
    const program = createProgram();
    await expect(
      program.parseAsync([
        "node",
        "ixora",
        "evals",
        "run",
        "--agent-id",
        "a",
        "--team-id",
        "b",
        "--eval-type",
        "accuracy",
        "--input",
        "x",
        ...BASE,
      ]),
    ).rejects.toThrow("__exit__");

    expect(requestFn).not.toHaveBeenCalled();
    const stderr = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).toMatch(/^Error: Exactly one of --agent-id or --team-id/m);
    expect(stderr).toMatch(/\(run with --help for usage\)/);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it("rejects accuracy without --expected-output", async () => {
    const program = createProgram();
    await expect(
      program.parseAsync([
        "node",
        "ixora",
        "evals",
        "run",
        "--agent-id",
        "a",
        "--eval-type",
        "accuracy",
        "--input",
        "x",
        ...BASE,
      ]),
    ).rejects.toThrow("__exit__");

    expect(requestFn).not.toHaveBeenCalled();
    const stderr = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).toMatch(/^Error: --expected-output is required.*accuracy/m);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it("rejects agent_as_judge without --criteria", async () => {
    const program = createProgram();
    await expect(
      program.parseAsync([
        "node",
        "ixora",
        "evals",
        "run",
        "--agent-id",
        "a",
        "--eval-type",
        "agent_as_judge",
        "--input",
        "x",
        ...BASE,
      ]),
    ).rejects.toThrow("__exit__");

    expect(requestFn).not.toHaveBeenCalled();
    const stderr = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).toMatch(/^Error: --criteria is required.*agent_as_judge/m);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it("splits --expected-tool-calls CSV into an array and POSTs to /eval-runs", async () => {
    const program = createProgram();
    await program.parseAsync([
      "node",
      "ixora",
      "evals",
      "run",
      "--agent-id",
      "ag-1",
      "--eval-type",
      "reliability",
      "--input",
      "multiply 2 and 3",
      "--expected-tool-calls",
      "multiply, add ,subtract",
      "--model-id",
      "gpt-4o",
      ...BASE,
    ]);

    expect(requestFn).toHaveBeenCalledTimes(1);
    const [method, path, options] = requestFn.mock.calls[0] ?? [];
    expect(method).toBe("POST");
    expect(path).toBe("/eval-runs");
    expect((options as { body: Record<string, unknown> }).body).toEqual({
      agent_id: "ag-1",
      model_id: "gpt-4o",
      eval_type: "reliability",
      input: "multiply 2 and 3",
      expected_tool_calls: ["multiply", "add", "subtract"],
    });
    expect(
      (options as { headers: Record<string, string> }).headers["Content-Type"],
    ).toBe("application/json");
  });

  it("renders detail output with eval_data flattened", async () => {
    const program = createProgram();
    await program.parseAsync([
      "node",
      "ixora",
      "evals",
      "run",
      "--agent-id",
      "ag-1",
      "--eval-type",
      "reliability",
      "--input",
      "x",
      "--expected-tool-calls",
      "multiply",
      "-o",
      "table",
      ...BASE,
    ]);

    const stdout = stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stdout).toMatch(/Eval Status/);
    expect(stdout).toMatch(/PASSED/);
  });

  it("renders Score from eval_data.avg_score for an accuracy run", async () => {
    // POST /eval-runs omits eval_input, so input/expected_output must come
    // from eval_data.results[0].
    const { eval_input: _omitted, ...posted } = ACCURACY_RESULT;
    requestFn.mockResolvedValue(posted);
    const program = createProgram();
    await program.parseAsync([
      "node",
      "ixora",
      "evals",
      "run",
      "--agent-id",
      "ag-1",
      "--eval-type",
      "accuracy",
      "--input",
      "What is 2+2?",
      "--expected-output",
      "4",
      "-o",
      "table",
      ...BASE,
    ]);

    const stdout = stripAnsi(
      stdoutSpy.mock.calls.map((c) => String(c[0])).join(""),
    );
    expect(stdout).toMatch(/^Input:\s+What is 2\+2\?$/m);
    expect(stdout).toMatch(/^Output:\s+2\+2 is 4\.$/m);
    expect(stdout).toMatch(/^Expected Output:\s+4$/m);
    expect(stdout).toMatch(/^Score:\s+10$/m);
    expect(stdout).toMatch(/^Owner:\s+key-1$/m);
  });

  it("--json id,eval_type projects the detail", async () => {
    const program = createProgram();
    await program.parseAsync([
      "node",
      "ixora",
      "evals",
      "run",
      "--agent-id",
      "ag-1",
      "--eval-type",
      "reliability",
      "--input",
      "x",
      "--expected-tool-calls",
      "multiply",
      "--json",
      "id,eval_type",
      ...BASE,
    ]);

    const stdout = stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stdout).toBe(
      `${JSON.stringify({ id: "eval-1", eval_type: "reliability" }, null, 2)}\n`,
    );
  });
});

describe("evals get", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.env.IXORA_FEATURE_EVALS = "1";
    resetClient();
    clearAgentOSContext();
    evalsGetFn.mockReset();
    evalsGetFn.mockResolvedValue(ACCURACY_RESULT);
    stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    delete process.env.IXORA_FEATURE_EVALS;
    vi.restoreAllMocks();
  });

  it("reads Input/Output/Expected Output/Score from eval_input and eval_data", async () => {
    const program = createProgram();
    await program.parseAsync([
      "node",
      "ixora",
      "evals",
      "get",
      "eval-2",
      "-o",
      "table",
      ...BASE,
    ]);

    expect(evalsGetFn).toHaveBeenCalledWith("eval-2", { dbId: undefined });
    const stdout = stripAnsi(
      stdoutSpy.mock.calls.map((c) => String(c[0])).join(""),
    );
    expect(stdout).toMatch(/^Input:\s+What is 2\+2\?$/m);
    expect(stdout).toMatch(/^Output:\s+2\+2 is 4\.$/m);
    expect(stdout).toMatch(/^Expected Output:\s+4$/m);
    expect(stdout).toMatch(/^Score:\s+10$/m);
    expect(stdout).toMatch(/^Owner:\s+key-1$/m);
  });

  it("-o json is the raw schema", async () => {
    const program = createProgram();
    await program.parseAsync([
      "node",
      "ixora",
      "evals",
      "get",
      "eval-2",
      "-o",
      "json",
      ...BASE,
    ]);

    const stdout = stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(JSON.parse(stdout)).toEqual(ACCURACY_RESULT);
  });
});
