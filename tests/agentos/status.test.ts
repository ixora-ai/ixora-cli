import { describe, it, expect, vi, beforeEach } from "vitest";

// `ixora status` renders the MODELS section from `/config.available_models`,
// which agno 3.0 changed from a list of names to `{id, provider}` objects.

const CONFIG_WITH_MODELS = {
  os_id: "test-os",
  available_models: [
    { id: "claude-sonnet-4-6", provider: "Anthropic" },
    { id: "gpt-4o", provider: "OpenAI" },
  ],
  agents: [{ id: "sql-agent", name: "SQL Services" }],
};

const CONFIG_WITHOUT_MODELS = {
  os_id: "test-os",
  agents: [{ id: "sql-agent", name: "SQL Services" }],
};

const getConfig = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    getConfig = getConfig;
  }
  return { AgentOSClient };
});

const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");

async function runStatus(config: unknown, format = "table"): Promise<string> {
  getConfig.mockResolvedValue(config);
  const stdoutSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation(() => true);
  try {
    const program = createProgram();
    await program.parseAsync([
      "node",
      "ixora",
      "status",
      "-o",
      format,
      "--url",
      "http://test",
    ]);
    return stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
  } finally {
    stdoutSpy.mockRestore();
  }
}

describe("status MODELS section", () => {
  beforeEach(() => {
    resetClient();
    clearAgentOSContext();
    getConfig.mockReset();
  });

  it("renders available_models with ID and PROVIDER columns before AGENTS", async () => {
    const out = await runStatus(CONFIG_WITH_MODELS);

    expect(out).toContain("MODELS (2)");
    expect(out).toContain("PROVIDER");
    expect(out).toContain("claude-sonnet-4-6");
    expect(out).toContain("Anthropic");
    expect(out).toContain("gpt-4o");
    expect(out.indexOf("MODELS (2)")).toBeLessThan(out.indexOf("AGENTS (1)"));
  });

  it("omits the MODELS section when available_models is absent", async () => {
    const out = await runStatus(CONFIG_WITHOUT_MODELS);

    expect(out).not.toContain("MODELS");
    expect(out).toContain("AGENTS (1)");
  });
});

describe("status descriptions", () => {
  const LONG = `Answers questions about ${"system health ".repeat(10)}end.`;

  beforeEach(() => {
    resetClient();
    clearAgentOSContext();
    getConfig.mockReset();
  });

  it("caps descriptions in a table and shows them whole under -o wide", async () => {
    const config = {
      os_id: "test-os",
      agents: [{ id: "sql-agent", name: "SQL Services", description: LONG }],
      teams: [{ id: "ops-team", name: "Ops", description: LONG }],
    };

    expect(await runStatus(config, "table")).not.toContain(LONG);
    const wide = await runStatus(config, "wide");
    expect(wide.split(LONG).length - 1).toBe(2);
  });
});
