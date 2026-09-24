import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// `traces search` and `traces stats` are paginated: `-o json` must carry the
// server's meta in the {data, meta} envelope, like every other list verb.

const PAGE = {
  data: [{ trace_id: "t1", name: "run", extra: "x" }],
  meta: { page: 2, limit: 1, total_pages: 3, total_count: 3 },
};

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    traces = {
      search: vi.fn().mockResolvedValue(PAGE),
      getStats: vi.fn().mockResolvedValue(PAGE),
    };
  }
  return { AgentOSClient };
});

const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");

describe("traces paginated JSON", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetClient();
    clearAgentOSContext();
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["traces search", ["traces", "search"]],
    ["traces search --group-by session", ["traces", "search", "--group-by", "session"]],
    ["traces stats", ["traces", "stats"]],
  ])("`%s -o json` emits the full page with meta", async (_name, argv) => {
    await createProgram().parseAsync([
      "node", "ixora", ...argv, "-o", "json", "--url", "http://test",
    ]);

    const written = stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(JSON.parse(written)).toEqual(PAGE);
  });
});
