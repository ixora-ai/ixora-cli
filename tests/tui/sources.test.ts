import { describe, expect, it, vi } from "vitest";
import type { AgentOSClient } from "@worksofadam/agentos-sdk";
import {
  firstLine,
  relativeTime,
  seconds,
  sessionsSource,
  summarizeRun,
  traceLines,
  tracesSource,
} from "../../src/tui/sources.js";

const NOW = Date.parse("2026-09-23T12:00:00Z");

describe("formatting", () => {
  it("relativeTime reads ISO strings and epoch seconds", () => {
    expect(relativeTime("2026-09-23T11:59:30Z", NOW)).toBe("30s ago");
    expect(relativeTime("2026-09-23T11:15:00Z", NOW)).toBe("45m ago");
    expect(relativeTime(NOW / 1000 - 3 * 3600, NOW)).toBe("3h ago");
    expect(relativeTime("2026-09-20T12:00:00Z", NOW)).toBe("3d ago");
    expect(relativeTime("2026-01-02T00:00:00Z", NOW)).toBe("2026-01-02");
    expect(relativeTime(undefined, NOW)).toBe("");
  });

  it("firstLine skips blank lines and compacts objects", () => {
    expect(firstLine("\n  hello  \nworld")).toBe("hello");
    expect(firstLine({ a: 1 })).toBe('{"a":1}');
    expect(firstLine(null)).toBe("");
  });

  it("seconds switches to ms under a second", () => {
    expect(seconds(15.074)).toBe("15.07s");
    expect(seconds(0.25)).toBe("250ms");
    expect(seconds(undefined)).toBe("");
  });

  it("summarizeRun takes model and duration from metrics", () => {
    expect(
      summarizeRun({
        run_id: "run-1",
        status: "COMPLETED",
        run_input: "What is up?\nmore",
        content: "\nAll good.",
        metrics: { duration: 2.5, details: { model: [{ id: "m-1" }] } },
      }),
    ).toMatchObject({
      id: "run-1",
      status: "COMPLETED",
      model: "m-1",
      duration: "2.50s",
      input: "What is up?",
      output: "All good.",
    });
  });
});

describe("traceLines", () => {
  it("lists spans depth-first with offsets from the trace start", () => {
    const lines = traceLines({
      trace_id: "t1",
      name: "Agent.run",
      status: "OK",
      start_time: "2026-09-23T12:00:00.000Z",
      tree: [
        {
          name: "Agent.run",
          type: "AGENT",
          duration: "2.00s",
          start_time: "2026-09-23T12:00:00.000Z",
          status: "OK",
          spans: [
            {
              name: "run_tool",
              type: "TOOL",
              duration: "93ms",
              start_time: "2026-09-23T12:00:01.500Z",
              status: "ERROR",
              metadata: { parameters: '{"tool_name": "x"}' },
            },
          ],
        },
      ],
    }).map((l) => l.text);
    const tool = lines.find((l) => l.includes("run_tool"));
    expect(tool).toContain("+1.50s");
    expect(tool).toContain("93ms");
    expect(tool).toContain('{"tool_name": "x"}');
    expect(lines.indexOf(tool!)).toBeGreaterThan(lines.findIndex((l) => l.includes("AGENT")));
  });
});

describe("sources call the same SDK methods as the list commands", () => {
  it("sessions: list with the query and page, runs per session", async () => {
    const list = vi.fn().mockResolvedValue({
      data: [{ session_id: "s-1", agent_id: "a", session_name: "n" }],
      meta: { page: 1, limit: 20, total_pages: 1, total_count: 1 },
    });
    const getRuns = vi.fn().mockResolvedValue([{ run_id: "r-1", status: "COMPLETED" }]);
    const client = { sessions: { list, getRuns } } as unknown as AgentOSClient;
    const source = sessionsSource(client, { type: "agent", limit: 20, dbId: "db" });

    const page = await source.load(2);
    expect(list).toHaveBeenCalledWith({ type: "agent", limit: 20, dbId: "db", page: 2 });
    expect(page.meta?.total_count).toBe(1);

    const enriched = await source.enrich!(page.rows[0]!);
    expect(getRuns).toHaveBeenCalledWith("s-1", { dbId: "db" });
    expect(enriched.runs).toHaveLength(1);

    const lines = (await source.detail(enriched)).map((l) => l.text);
    expect(lines).toContain("Runs (1)");
    expect(getRuns).toHaveBeenCalledTimes(1); // detail reuses the enriched runs
  });

  it("sessions: a failed runs fetch marks the row instead of throwing", async () => {
    const client = {
      sessions: { getRuns: vi.fn().mockRejectedValue(new Error("boom")) },
    } as unknown as AgentOSClient;
    const source = sessionsSource(client, {});
    const row = await source.enrich!({ session: { session_id: "s-1" } });
    expect(row.runsFailed).toBe(true);
    const runs = source.columns.find((c) => c.header === "RUNS")!;
    expect(runs.text(row, false)).toBe("?");
  });

  it("traces: list with the query and page, get for the detail", async () => {
    const list = vi.fn().mockResolvedValue({ data: [{ trace_id: "t-1" }] });
    const get = vi.fn().mockResolvedValue({ trace_id: "t-1", tree: [] });
    const client = { traces: { list, get } } as unknown as AgentOSClient;
    const source = tracesSource(client, { status: "OK", dbId: "db" });

    await source.load(1);
    expect(list).toHaveBeenCalledWith({ status: "OK", dbId: "db", page: 1 });
    await source.detail({ trace_id: "t-1" });
    expect(get).toHaveBeenCalledWith("t-1", { dbId: "db" });
  });
});
