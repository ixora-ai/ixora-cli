import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// schedules update / create:
//   * zero values reach the server (`--max-retries 0` resets retries)
//   * update --method has create's choices (rejected client-side, no request)
//   * --retry-delay-seconds 0 is rejected client-side (the server needs >= 1)
//   * --endpoint is described as a path starting with '/'

const updateFn = vi.fn();
const createFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    schedules = { update: updateFn, create: createFn };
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
    updateFn.mockResolvedValue({ id: "sch-1" });
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    delete process.env.IXORA_FEATURE_SCHEDULES;
    vi.restoreAllMocks();
  });

  it("update sends --max-retries 0", async () => {
    await run(["update", "sch-1", "--max-retries", "0"]);
    expect(updateFn).toHaveBeenCalledWith("sch-1", { maxRetries: 0 });
  });

  it("update sends only the flags given", async () => {
    await run(["update", "sch-1", "--method", "GET", "--timeout-seconds", "30"]);
    expect(updateFn).toHaveBeenCalledWith("sch-1", {
      method: "GET",
      timeoutSeconds: 30,
    });
  });

  it("update rejects a --method outside the server's set", async () => {
    await expect(
      run(["update", "sch-1", "--method", "FETCH"]),
    ).rejects.toThrow(/Allowed choices are GET, POST, PUT, PATCH, DELETE/);
    expect(updateFn).not.toHaveBeenCalled();
  });

  it("update rejects --retry-delay-seconds 0", async () => {
    await expect(
      run(["update", "sch-1", "--retry-delay-seconds", "0"]),
    ).rejects.toThrow();
    expect(updateFn).not.toHaveBeenCalled();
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
