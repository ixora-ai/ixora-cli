import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Regression coverage for #74 (and its sibling #28): every mutation verb must
// honor `-o json`. Before the fix these called `writeSuccess(...)`
// unconditionally — which writes the `Success:` line to STDERR, leaving stdout
// empty and breaking any `... -o json | jq` pipeline. Each case below asserts:
//   * `-o json` emits a parseable JSON object on stdout (never empty), carrying
//     an `action` verb and the resource identifier(s), and NEVER "Success:".
//   * `-o table` still writes the human-readable "Success:" line to stderr and
//     emits no JSON action object on stdout.

const requestFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    agents = { get: vi.fn().mockResolvedValue({ id: "demo-agent" }) };
    sessions = {
      get: vi.fn().mockResolvedValue({ session_id: "sess-1" }),
      update: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
      deleteAll: vi.fn().mockResolvedValue(undefined),
    };
    memories = {
      get: vi.fn().mockResolvedValue({ memory_id: "mem-1", memory: "old", topics: [], user_id: "devuser" }),
      delete: vi.fn().mockResolvedValue(undefined),
      deleteAll: vi.fn().mockResolvedValue(undefined),
    };
    knowledge = {
      delete: vi.fn().mockResolvedValue(undefined),
      deleteAll: vi.fn().mockResolvedValue(undefined),
    };
    components = {
      delete: vi.fn().mockResolvedValue(undefined),
      deleteConfigVersion: vi.fn().mockResolvedValue(undefined),
    };
    schedules = {
      delete: vi.fn().mockResolvedValue(undefined),
      disable: vi.fn().mockResolvedValue(undefined),
      enable: vi.fn().mockResolvedValue(undefined),
    };
  }
  class StubError extends Error {}
  class APIError extends Error {
    status: number;
    constructor(status: number, message = "") {
      super(message);
      this.status = status;
    }
  }
  return {
    AgentOSClient,
    APIError,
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

// [name, argv, expected JSON object emitted under `-o json`]
const CASES: ReadonlyArray<
  readonly [string, readonly string[], Record<string, unknown>]
> = [
  ["agents delete", ["agents", "delete", "demo-agent"], {
    agent_id: "demo-agent",
    action: "archived",
  }],
  ["sessions update", ["sessions", "update", "sess-1", "--name", "new"], {
    session_id: "sess-1",
    action: "updated",
  }],
  ["sessions delete", ["sessions", "delete", "sess-1"], {
    session_id: "sess-1",
    action: "deleted",
  }],
  [
    "sessions delete-all",
    ["sessions", "delete-all", "--ids", "s1,s2", "--types", "agent,agent"],
    { session_ids: ["s1", "s2"], action: "deleted" },
  ],
  ["memories update", ["memories", "update", "mem-1", "--memory", "x"], {
    memory_id: "mem-1",
    action: "updated",
  }],
  ["memories delete", ["memories", "delete", "mem-1"], {
    memory_id: "mem-1",
    action: "deleted",
  }],
  ["memories delete-all", ["memories", "delete-all", "--ids", "m1,m2"], {
    memory_ids: ["m1", "m2"],
    action: "deleted",
  }],
  ["knowledge delete", ["knowledge", "delete", "content-1"], {
    content_id: "content-1",
    action: "deleted",
  }],
  ["knowledge delete-all", ["knowledge", "delete-all"], {
    knowledge_id: null,
    action: "deleted",
    scope: "all",
  }],
  ["components delete", ["components", "delete", "comp-1"], {
    component_id: "comp-1",
    action: "archived",
  }],
  [
    "components config delete",
    ["components", "config", "delete", "comp-1", "3"],
    { component_id: "comp-1", version: 3, action: "deleted" },
  ],
  ["schedules delete", ["schedules", "delete", "sched-1"], {
    schedule_id: "sched-1",
    action: "deleted",
  }],
  ["schedules pause", ["schedules", "pause", "sched-1"], {
    schedule_id: "sched-1",
    action: "paused",
  }],
  ["schedules resume", ["schedules", "resume", "sched-1"], {
    schedule_id: "sched-1",
    action: "resumed",
  }],
];

describe("mutation verbs honor `-o json` (never downgrade to plain text)", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // `schedules` is feature-gated (disabled by default in CI); enable it so
    // the schedules subcommands mount.
    process.env.IXORA_FEATURE_SCHEDULES = "1";
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    requestFn.mockReset();
    requestFn.mockResolvedValue({ action: "deleted" });
    stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
  });

  afterEach(() => {
    delete process.env.IXORA_FEATURE_SCHEDULES;
    vi.restoreAllMocks();
  });

  it.each(CASES)(
    "`%s -o json` emits a parseable JSON action object on stdout",
    async (_name, argv, expected) => {
      const program = createProgram();
      await program.parseAsync([
        "node",
        "ixora",
        ...argv,
        "-o",
        "json",
        ...BASE,
      ]);

      const stdout = stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
      const stderr = stderrSpy.mock.calls.map((c) => String(c[0])).join("");

      expect(process.exitCode).toBe(0);
      // The whole regression: stdout must be a non-empty, parseable object,
      // and the `Success:` line must never appear on stdout.
      expect(stdout).not.toMatch(/Success:/);
      expect(JSON.parse(stdout)).toEqual(expected);
    },
  );

  it.each(CASES)(
    "`%s -o table` still writes the Success line to stderr, no JSON on stdout",
    async (_name, argv) => {
      const program = createProgram();
      await program.parseAsync([
        "node",
        "ixora",
        ...argv,
        "-o",
        "table",
        ...BASE,
      ]);

      const stdout = stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
      const stderr = stderrSpy.mock.calls.map((c) => String(c[0])).join("");

      expect(process.exitCode).toBe(0);
      expect(stderr).toMatch(/Success:/);
      expect(stdout).not.toMatch(/"action":/);
    },
  );
});
