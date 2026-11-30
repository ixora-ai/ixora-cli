import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `registries list`: the route's items carry name, type, id and description
// (no version), and it accepts 1 to 100 items per page.

const listFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@worksofadam/agentos-sdk")>();
  class AgentOSClient {
    request = vi.fn();
    registry = { list: listFn };
  }
  return { ...actual, AgentOSClient };
});

const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");

describe("registries list", () => {
  let stdout: string[];
  let stderr: string[];
  let originalExitCode: number | string | undefined;

  beforeEach(() => {
    resetClient();
    clearAgentOSContext();
    listFn.mockReset().mockResolvedValue({
      data: [{ id: "t-1", name: "run_sql", type: "tool", description: "Run one SQL statement" }],
      meta: { page: 1, limit: 20, total_pages: 1, total_count: 1 },
    });
    originalExitCode = process.exitCode;
    process.exitCode = 0;
    stdout = [];
    stderr = [];
    vi.spyOn(process.stdout, "write").mockImplementation((s) => {
      stdout.push(String(s));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((s) => {
      stderr.push(String(s));
      return true;
    });
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
  });

  it("shows each item's description, not an empty version column", async () => {
    await createProgram().parseAsync(["node", "ixora", "registries", "list", "-o", "table", "--url", "http://test"]);
    const table = stdout.join("");
    expect(table).toMatch(/ID\s+NAME\s+TYPE\s+DESCRIPTION/);
    expect(table).not.toContain("VERSION");
    expect(table).toContain("Run one SQL statement");
  });

  it("refuses a --limit above 100 before any request", async () => {
    const program = createProgram();
    program.exitOverride();
    for (const cmd of program.commands) cmd.exitOverride();
    await expect(
      program.parseAsync(["node", "ixora", "registries", "list", "--limit", "101", "--url", "http://test"]),
    ).rejects.toThrow();
    expect(stderr.join("")).toContain("Must be at most 100.");
    expect(listFn).not.toHaveBeenCalled();
  });
});
