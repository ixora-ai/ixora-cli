import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `sessions browse` / `traces browse` are terminal-only: without a TTY (or
// with JSON output asked for) they point at the list command and exit 1,
// before any API call.

const sessionsList = vi.fn();
const tracesList = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    sessions = { list: sessionsList };
    traces = { list: tracesList };
  }
  return { AgentOSClient };
});

const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");

describe("browse without a terminal", () => {
  let stderr: string[];
  const tty = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };

  beforeEach(() => {
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    stderr = [];
    vi.spyOn(process.stderr, "write").mockImplementation((s) => {
      stderr.push(String(s));
      return true;
    });
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    process.stdin.isTTY = tty.stdin;
    process.stdout.isTTY = tty.stdout;
    process.exitCode = 0;
    vi.restoreAllMocks();
  });

  it.each([
    ["sessions", false, true],
    ["traces", true, false],
  ])("%s browse (stdin tty %s, stdout tty %s) says to use the list command", async (group, stdin, stdout) => {
    process.stdin.isTTY = stdin;
    process.stdout.isTTY = stdout;
    await createProgram().parseAsync(["node", "ixora", group, "browse", "--url", "http://test"]);
    expect(stderr.join("")).toContain(`browse needs a terminal; use 'ixora ${group} list -o json'`);
    expect(process.exitCode).toBe(1);
    expect(sessionsList).not.toHaveBeenCalled();
    expect(tracesList).not.toHaveBeenCalled();
  });

  it("refuses -o table when stdout is piped", async () => {
    process.stdin.isTTY = true;
    process.stdout.isTTY = false;
    await createProgram().parseAsync(["node", "ixora", "sessions", "browse", "-o", "table", "--url", "http://test"]);
    expect(stderr.join("")).toContain("browse needs a terminal");
    expect(process.exitCode).toBe(1);
    expect(sessionsList).not.toHaveBeenCalled();
  });

  it("refuses -o json even in a terminal", async () => {
    process.stdin.isTTY = true;
    process.stdout.isTTY = true;
    await createProgram().parseAsync(["node", "ixora", "sessions", "browse", "-o", "json", "--url", "http://test"]);
    expect(stderr.join("")).toContain("browse needs a terminal");
    expect(process.exitCode).toBe(1);
    expect(sessionsList).not.toHaveBeenCalled();
  });
});
