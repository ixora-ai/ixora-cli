import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// `schedules create --json <fields>` projects the created schedule to the
// requested fields, as `schedules get --json <fields>` does.

const requestFn = vi.fn();

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
  }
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

const CREATED = {
  id: "sch-1",
  user_id: "key-1",
  name: "nightly",
  method: "POST",
  endpoint: "/agents/x/runs",
  cron: "0 2 * * *",
  cron_expr: "0 2 * * *",
  timezone: "UTC",
  enabled: true,
  next_run_at: 1_798_761_600,
  created_at: 1_756_000_000,
};

describe("schedules create --json", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.env.IXORA_FEATURE_SCHEDULES = "1";
    vi.clearAllMocks();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    delete process.env.IXORA_FEATURE_SCHEDULES;
    vi.restoreAllMocks();
  });

  it("prints only the requested fields", async () => {
    requestFn.mockResolvedValue(CREATED);
    const program = createProgram();
    await program.parseAsync([
      "node",
      "ixora",
      "schedules",
      "create",
      "--name",
      "nightly",
      "--cron",
      "0 2 * * *",
      "--endpoint",
      "/agents/x/runs",
      "--method",
      "POST",
      "--json",
      "id,enabled,next_run_at",
      "--url",
      "http://test",
    ]);

    const out = stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(JSON.parse(out)).toEqual({
      id: "sch-1",
      enabled: true,
      next_run_at: 1_798_761_600,
    });
  });

  it("shows the cron in the table", async () => {
    requestFn.mockResolvedValue(CREATED);
    const program = createProgram();
    await program.parseAsync([
      "node",
      "ixora",
      "schedules",
      "create",
      "--name",
      "nightly",
      "--cron",
      "0 2 * * *",
      "--endpoint",
      "/agents/x/runs",
      "--method",
      "POST",
      "--url",
      "http://test",
      "-o",
      "table",
    ]);

    const out = stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(out).toMatch(/Cron:\s+0 2 \* \* \*/);
    expect(out).not.toContain("cron_expr");
  });
});
