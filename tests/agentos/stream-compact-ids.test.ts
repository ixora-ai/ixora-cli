import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The -o compact stream summary takes run_id and session_id from the run's
// own events when the started event is missing, as in a partial replay
// (`agents resume --last-event-index <n>`).

const { handleStreamRun } = await import("../../src/lib/agentos-stream.js");
const { Command } = await import("commander");

function fakeStream(events: Array<Record<string, unknown>>) {
  async function* gen() {
    for (const event of events) yield event;
  }
  // biome-ignore lint/suspicious/noExplicitAny: test fixture stream shape
  return Object.assign(gen(), { abort: () => {} }) as any;
}

function cmdWithOutput(format: string) {
  const program = new Command().option("-o, --output <format>");
  const sub = program.command("run");
  program.parse(["node", "ixora", "run", "-o", format]);
  return sub;
}

describe("compact stream summary ids", () => {
  let stdout: string[];

  beforeEach(() => {
    stdout = [];
    vi.spyOn(process.stdout, "write").mockImplementation((s) => {
      stdout.push(String(s));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reads the ids from a partial replay without RunStarted", async () => {
    await handleStreamRun(
      cmdWithOutput("compact"),
      fakeStream([
        { event: "replay", run_id: "run-1" },
        { event: "RunContent", run_id: "run-1", session_id: "sess-1", content: "PO" },
        { event: "RunContent", run_id: "run-1", session_id: "sess-1", content: "NG" },
        {
          event: "RunCompleted",
          run_id: "run-1",
          session_id: "sess-1",
          content: "PONG",
        },
      ]),
      "agent",
      { resourceId: "a-1" },
    );

    expect(JSON.parse(stdout.join(""))).toMatchObject({
      status: "COMPLETED",
      run_id: "run-1",
      session_id: "sess-1",
      content: "PONG",
    });
  });
});
