import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// schedules update / create:
//   * the cron goes out as `cron`, agno's name for it since 3.3.1
//   * an instance that does not store the cron (agno before 3.3.1) is an error
//   * zero values reach the server (`--max-retries 0` resets retries)
//   * update --method has create's choices (rejected client-side, no request)
//   * --retry-delay-seconds 0 is rejected client-side (the server needs >= 1)
//   * --endpoint is described as a path starting with '/'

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

const BASE = ["--url", "http://test", "-o", "json"];

async function run(args: string[]): Promise<void> {
  const program = createProgram();
  program.exitOverride();
  program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
  program.commands.forEach(function quiet(c) {
    c.exitOverride();
    c.configureOutput({ writeErr: () => {}, writeOut: () => {} });
    c.commands.forEach(quiet);
  });
  await program.parseAsync(["node", "ixora", "schedules", ...args, ...BASE]);
}

describe("schedules update/create options", () => {
  beforeEach(() => {
    process.env.IXORA_FEATURE_SCHEDULES = "1";
    vi.clearAllMocks();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    requestFn.mockResolvedValue({ id: "sch-1" });
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    delete process.env.IXORA_FEATURE_SCHEDULES;
    vi.restoreAllMocks();
  });

  const sent = (): [string, string, unknown] => {
    const [method, path, options] = requestFn.mock.calls[0] as [string, string, { body: unknown }];
    return [method, path, options.body];
  };

  it("update sends --max-retries 0", async () => {
    await run(["update", "sch-1", "--max-retries", "0"]);
    expect(sent()).toEqual(["PATCH", "/schedules/sch-1", { max_retries: 0 }]);
  });

  it("update sends only the flags given", async () => {
    await run(["update", "sch-1", "--method", "GET", "--timeout-seconds", "30"]);
    expect(sent()).toEqual(["PATCH", "/schedules/sch-1", { method: "GET", timeout_seconds: 30 }]);
  });

  it("update sends --cron as cron", async () => {
    requestFn.mockResolvedValue({ id: "sch-1", cron: "*/15 * * * *" });
    await run(["update", "sch-1", "--cron", "*/15 * * * *"]);
    expect(sent()).toEqual(["PATCH", "/schedules/sch-1", { cron: "*/15 * * * *" }]);
    expect(process.exitCode).toBe(0);
  });

  it("update --cron fails when the instance does not store the cron", async () => {
    // agno 3.3.0 drops the unknown `cron` field and returns the row unchanged.
    requestFn.mockResolvedValue({ id: "sch-1", cron_expr: "0 2 * * *" });
    await run(["update", "sch-1", "--cron", "*/15 * * * *"]);
    expect(process.exitCode).toBe(1);
    const err = vi.mocked(process.stderr.write).mock.calls.map((c) => String(c[0])).join("");
    expect(err).toContain("older than 3.3.1");
    expect(vi.mocked(process.stdout.write)).not.toHaveBeenCalled();
  });

  it("update --cron '' accepts the null cron of an on-demand schedule", async () => {
    requestFn.mockResolvedValue({ id: "sch-1", cron: null });
    await run(["update", "sch-1", "--cron", ""]);
    expect(process.exitCode).toBe(0);
  });

  it("create fails when the instance does not store the cron", async () => {
    requestFn.mockResolvedValue({ id: "sch-1", cron_expr: "" });
    await run([
      "create",
      "--name",
      "nightly",
      "--cron",
      "0 2 * * *",
      "--endpoint",
      "/agents/x/runs",
      "--method",
      "POST",
    ]);
    expect(process.exitCode).toBe(1);
    const err = vi.mocked(process.stderr.write).mock.calls.map((c) => String(c[0])).join("");
    expect(err).toContain("older than 3.3.1");
    expect(err).toContain("runs only on demand");
  });

  it("create sends the cron as cron and leaves unset options to the server", async () => {
    requestFn.mockResolvedValue({ id: "sch-1", cron: "0 2 * * *" });
    await run([
      "create",
      "--name",
      "nightly",
      "--cron",
      "0 2 * * *",
      "--endpoint",
      "/agents/x/runs",
      "--method",
      "POST",
      "--max-retries",
      "0",
    ]);
    expect(sent()).toEqual([
      "POST",
      "/schedules",
      { name: "nightly", cron: "0 2 * * *", endpoint: "/agents/x/runs", method: "POST", max_retries: 0 },
    ]);
  });

  it("says on create and update that an accepted run is not retried when its result cannot be read", () => {
    const schedules = createProgram().commands.find((c) => c.name() === "schedules");
    for (const name of ["create", "update"]) {
      const sub = schedules?.commands.find((c) => c.name() === name);
      const retries = sub?.options.find((o) => o.long === "--max-retries");
      expect(retries?.description).toContain(
        "A run the instance already accepted is not retried when its result cannot be read",
      );
    }
  });

  it("update rejects a --method outside the server's set", async () => {
    await expect(
      run(["update", "sch-1", "--method", "FETCH"]),
    ).rejects.toThrow(/Allowed choices are GET, POST, PUT, PATCH, DELETE/);
    expect(requestFn).not.toHaveBeenCalled();
  });

  it("update rejects --retry-delay-seconds 0", async () => {
    await expect(
      run(["update", "sch-1", "--retry-delay-seconds", "0"]),
    ).rejects.toThrow();
    expect(requestFn).not.toHaveBeenCalled();
  });

  it("describes --endpoint as a path on both create and update", () => {
    const schedules = createProgram().commands.find(
      (c) => c.name() === "schedules",
    );
    for (const name of ["create", "update"]) {
      const sub = schedules?.commands.find((c) => c.name() === name);
      const endpoint = sub?.options.find((o) => o.long === "--endpoint");
      expect(endpoint?.flags).toBe("--endpoint <path>");
      expect(endpoint?.description).toContain("starting with /");
    }
  });
});
