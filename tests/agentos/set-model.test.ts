import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Asserts the `agents set-model` / `teams set-model` subcommands:
//   * PUT /agents/{id}/model with {model} (a persistent override); --clear → {model: null}
//   * PATCH /teams/{id}/model with {model, member_id} for --member
//   * invalid provider:model-id shapes error client-side (no request)
//   * missing model in non-interactive mode errors (no request)
//   * 404 maps to an actionable error (exit 1)
//   * a missing agent_id / team_id is chosen from GET /agents / GET /teams in a
//     terminal with table output (teams: only those served from code, not
//     is_component); with no terminal or -o json / -o compact the command
//     names the argument without any request or prompt; an empty list says
//     what to do; Ctrl-C at a picker propagates
//   * a manifest team's 409 definition_managed prints the server's sentence alone

const requestFn = vi.fn();
const selectFn = vi.fn();
const agentsListFn = vi.fn();
const teamsListFn = vi.fn();

vi.mock("@inquirer/prompts", async () => {
  const actual =
    await vi.importActual<typeof import("@inquirer/prompts")>(
      "@inquirer/prompts",
    );
  return { ...actual, select: selectFn };
});

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    agents = { list: agentsListFn };
    teams = { list: teamsListFn };
  }
  class StubError extends Error {}
  // The real SDK's signature: (status, message, requestId, headers, {errorId}).
  class APIError extends Error {
    status: number;
    errorId?: string;
    constructor(
      status: number,
      message = "",
      _requestId?: string,
      _headers?: Record<string, string>,
      options?: { errorId?: string },
    ) {
      super(message);
      this.status = status;
      this.errorId = options?.errorId;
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
const { APIError } = await import("@ibm/agentos-sdk");

const BASE = ["--url", "http://test"];
const RESULT = { model: "anthropic:claude-opus-4-6", rule: "override" };

async function run(args: string[]): Promise<void> {
  const program = createProgram();
  program.exitOverride();
  await program.parseAsync(["node", "ixora", ...args, ...BASE]);
}

describe("set-model commands", () => {
  let errSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    errSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((() => true) as never);
  });

  const stderr = () => errSpy.mock.calls.map((c) => String(c[0])).join("");
  /** handleError ends in process.exit(): stub it so the run returns. */
  const stubExit = () => vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

  it("agents set-model PUTs the persistent override", async () => {
    requestFn.mockResolvedValueOnce(RESULT);

    await run([
      "agents",
      "set-model",
      "ibmi-agent",
      "anthropic:claude-opus-4-6",
      "-o",
      "table",
    ]);

    expect(requestFn).toHaveBeenCalledWith(
      "PUT",
      "/agents/ibmi-agent/model",
      expect.objectContaining({
        body: { model: "anthropic:claude-opus-4-6" },
      }),
    );
    const stderr = errSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).toContain(
      "Agent 'ibmi-agent' model set to anthropic:claude-opus-4-6 (override) on test.",
    );
    expect(process.exitCode).toBe(0);
  });

  it("agents set-model --clear PUTs a null model and names the rule now in force", async () => {
    requestFn.mockResolvedValueOnce({ model: "anthropic:claude-sonnet-4-6", rule: "default" });
    const outSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((() => true) as never);

    await run(["agents", "set-model", "ibmi-agent", "--clear", "-o", "json"]);

    expect(requestFn).toHaveBeenCalledWith(
      "PUT",
      "/agents/ibmi-agent/model",
      expect.objectContaining({ body: { model: null } }),
    );
    const out = outSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(JSON.parse(out)).toEqual({
      agent_id: "ibmi-agent",
      model: "anthropic:claude-sonnet-4-6",
      rule: "default",
    });
    outSpy.mockRestore();
  });

  it("agents set-model refuses a model together with --clear", async () => {
    await run([
      "agents",
      "set-model",
      "ibmi-agent",
      "anthropic:claude-opus-4-6",
      "--clear",
    ]);

    expect(requestFn).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    const stderr = errSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).toContain("Pass a model or --clear, not both.");
  });

  it("agents set-model rejects an invalid model shape client-side", async () => {
    await run(["agents", "set-model", "ibmi-agent", "not-a-model"]);

    expect(requestFn).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    const stderr = errSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).toContain("provider:model-id");
  });

  it("agents set-model requires a model in non-interactive mode", async () => {
    const exitSpy = stubExit();
    await run(["agents", "set-model", "ibmi-agent", "-o", "table"]);
    exitSpy.mockRestore();

    expect(requestFn).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain(
      "Error: Give a model as provider:model-id, or run in a terminal to be asked (ixora models list)",
    );
  });

  it.each([
    ["agents", "an agent ID", "ixora agents list"],
    ["teams", "a team ID", "ixora teams list"],
  ])("%s set-model outside a terminal names the missing ID without a request", async (group, what, hint) => {
    const exitSpy = stubExit();
    await run([group, "set-model", "-o", "table"]);
    exitSpy.mockRestore();

    expect(agentsListFn).not.toHaveBeenCalled();
    expect(teamsListFn).not.toHaveBeenCalled();
    expect(requestFn).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(stderr()).toBe(`Error: Give ${what}, or run in a terminal to be asked (${hint})\n`);
  });

  it("agents set-model maps 404 to an actionable error", async () => {
    requestFn.mockRejectedValueOnce(new APIError(404, "not found"));

    await run([
      "agents",
      "set-model",
      "ghost-agent",
      "anthropic:claude-opus-4-6",
    ]);

    expect(process.exitCode).toBe(1);
    const stderr = errSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).toContain("Agent 'ghost-agent' not found");
    expect(stderr).toContain("ixora agents list");
  });

  it.each([
    [400, "model_not_in_catalog", "Model 'openai:gpt-9' is not in this instance's catalog."],
    [409, "model_not_overridable", "helper was built in Studio: its model is part of its definition."],
  ])("agents set-model prints a %i %s refusal as is", async (status, errorId, detail) => {
    requestFn.mockRejectedValueOnce(
      new APIError(status, detail, undefined, undefined, { errorId }),
    );
    // The 409 goes through handleError, which ends in process.exit().
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    await run(["agents", "set-model", "helper", "openai:gpt-9"]);
    exitSpy.mockRestore();

    expect(process.exitCode).toBe(1);
    const stderr = errSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).toBe(`Error: ${detail}\n`);
  });

  it("teams set-model PATCHes the team model route", async () => {
    requestFn.mockResolvedValueOnce({
      component_id: "ibmi-team",
      model: { id: "claude-opus-4-6", provider: "Anthropic" },
    });

    await run([
      "teams",
      "set-model",
      "ibmi-team",
      "anthropic:claude-opus-4-6",
    ]);

    expect(requestFn).toHaveBeenCalledWith(
      "PATCH",
      "/teams/ibmi-team/model",
      expect.objectContaining({
        body: { model: "anthropic:claude-opus-4-6" },
      }),
    );
    expect(process.exitCode).toBe(0);
  });

  it("teams set-model targets a member with --member", async () => {
    requestFn.mockResolvedValueOnce({
      component_id: "ibmi-team",
      member_id: "ibmi-agent",
      model: { id: "claude-opus-4-6", provider: "Anthropic" },
    });

    await run([
      "teams",
      "set-model",
      "ibmi-team",
      "anthropic:claude-opus-4-6",
      "--member",
      "ibmi-agent",
    ]);

    expect(requestFn).toHaveBeenCalledWith(
      "PATCH",
      "/teams/ibmi-team/model",
      expect.objectContaining({
        body: {
          model: "anthropic:claude-opus-4-6",
          member_id: "ibmi-agent",
        },
      }),
    );
  });

  it("teams set-model maps a member 404 to an actionable error", async () => {
    requestFn.mockRejectedValueOnce(new APIError(404, "not found"));

    await run([
      "teams",
      "set-model",
      "ibmi-team",
      "anthropic:claude-opus-4-6",
      "--member",
      "ghost",
    ]);

    expect(process.exitCode).toBe(1);
    const stderr = errSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).toContain("ghost");
    expect(stderr).toContain("Run `ixora teams get ibmi-team` to see member IDs");
  });

  it("teams set-model prints a model_not_in_catalog refusal as is", async () => {
    const detail =
      "Model 'openai:gpt-9' is not in this instance's catalog. An admin can add it with 'ixora models add openai:gpt-9', or choose one of: anthropic:claude-opus-4-6";
    requestFn.mockRejectedValueOnce(
      new APIError(400, detail, undefined, undefined, { errorId: "model_not_in_catalog" }),
    );

    await run(["teams", "set-model", "ibmi-team", "openai:gpt-9"]);

    expect(process.exitCode).toBe(1);
    const stderr = errSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).toBe(`Error: ${detail}\n`);
  });

  it("teams set-model maps a leader 404 to an actionable error", async () => {
    requestFn.mockRejectedValueOnce(new APIError(404, "not found"));

    await run([
      "teams",
      "set-model",
      "ghost-team",
      "anthropic:claude-opus-4-6",
    ]);

    expect(process.exitCode).toBe(1);
    const stderr = errSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).toContain("Team 'ghost-team' not found");
    expect(stderr).toContain("ixora teams list");
  });

  it("teams set-model prints a manifest team's 409 definition_managed as is, with no list hint", async () => {
    const detail =
      "Team shop-team is defined by a manifest: set model: in its manifest and run ixora teams apply.";
    requestFn.mockRejectedValueOnce(
      new APIError(409, detail, undefined, undefined, { errorId: "definition_managed" }),
    );
    const exitSpy = stubExit();
    await run(["teams", "set-model", "shop-team", "anthropic:claude-opus-4-6"]);
    exitSpy.mockRestore();

    expect(stderr()).toBe(`Error: ${detail}\n`);
    expect(process.exitCode).toBe(1);
  });

  it("teams set-model rejects an empty --member value", async () => {
    await run([
      "teams",
      "set-model",
      "ibmi-team",
      "anthropic:claude-opus-4-6",
      "--member",
      "",
    ]);

    expect(requestFn).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    const stderr = errSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).toContain("--member requires a non-empty member ID");
  });

  describe("interactive picker (TTY)", () => {
    // A terminal on stdin and on stderr, where prompts draw; no identity line on exit.
    beforeEach(() => {
      for (const stream of [process.stdin, process.stderr]) {
        Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
      }
      process.env.IXORA_NO_IDENTITY = "1";
    });

    afterEach(() => {
      for (const stream of [process.stdin, process.stderr]) {
        Object.defineProperty(stream, "isTTY", { value: undefined, configurable: true });
      }
      delete process.env.IXORA_NO_IDENTITY;
    });

    it("offers each catalog entry's model from GET /models", async () => {
      const entry = (model: string) => {
        const [provider = "", id = ""] = model.split(/:(.*)/s);
        return { model, provider, id, source: "api", provider_source: "api", added_by: "admin", added_at: null };
      };
      requestFn.mockResolvedValueOnce([
        entry("anthropic:claude-opus-4-6"),
        entry("vllm-lab:meta-llama/Llama-3.1-8B"),
      ]);
      selectFn.mockResolvedValueOnce("vllm-lab:meta-llama/Llama-3.1-8B");
      requestFn.mockResolvedValueOnce(RESULT);

      await run(["agents", "set-model", "ibmi-agent", "-o", "table"]);

      expect(requestFn).toHaveBeenNthCalledWith(1, "GET", "/models");
      expect(selectFn).toHaveBeenCalledWith(
        expect.objectContaining({
          choices: [
            { name: "anthropic:claude-opus-4-6", value: "anthropic:claude-opus-4-6" },
            {
              name: "vllm-lab:meta-llama/Llama-3.1-8B",
              value: "vllm-lab:meta-llama/Llama-3.1-8B",
            },
          ],
        }),
        { output: process.stderr },
      );
      expect(requestFn).toHaveBeenCalledWith(
        "PUT",
        "/agents/ibmi-agent/model",
        expect.objectContaining({ body: { model: "vllm-lab:meta-llama/Llama-3.1-8B" } }),
      );
    });

    it("errors when the instance reports no models", async () => {
      requestFn.mockResolvedValueOnce([]);
      const exitSpy = stubExit();

      await run(["agents", "set-model", "ibmi-agent", "-o", "table"]);
      exitSpy.mockRestore();

      expect(selectFn).not.toHaveBeenCalled();
      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBe(1);
      expect(stderr()).toContain(
        "Error: No models in the catalog on test. Add one first: ixora models add",
      );
    });

    it("agents set-model with no agent_id chooses the agent, then the model", async () => {
      agentsListFn.mockResolvedValueOnce([
        { id: "ibmi-agent", name: "IBM i agent" },
        { id: "order-holds", name: "order-holds" },
      ]);
      requestFn.mockResolvedValueOnce([
        { model: "anthropic:claude-opus-4-6", provider: "anthropic", id: "claude-opus-4-6" },
      ]);
      selectFn
        .mockResolvedValueOnce("order-holds")
        .mockResolvedValueOnce("anthropic:claude-opus-4-6");
      requestFn.mockResolvedValueOnce(RESULT);

      await run(["agents", "set-model", "-o", "table"]);

      expect(selectFn.mock.calls[0]).toEqual([
        {
          message: "Agent",
          choices: [
            { name: expect.stringContaining("IBM i agent"), value: "ibmi-agent" },
            { name: "order-holds", value: "order-holds" },
          ],
        },
        { output: process.stderr },
      ]);
      expect(requestFn).toHaveBeenLastCalledWith(
        "PUT",
        "/agents/order-holds/model",
        expect.objectContaining({ body: { model: "anthropic:claude-opus-4-6" } }),
      );
      expect(stderr()).toContain("Agent 'order-holds' model set to anthropic:claude-opus-4-6");
      expect(process.exitCode).toBe(0);
    });

    it("agents set-model --clear with no agent_id chooses the agent and skips the model picker", async () => {
      agentsListFn.mockResolvedValueOnce([{ id: "ibmi-agent", name: "ibmi-agent" }]);
      selectFn.mockResolvedValueOnce("ibmi-agent");
      requestFn.mockResolvedValueOnce({ model: "anthropic:claude-sonnet-4-6", rule: "default" });

      await run(["agents", "set-model", "--clear", "-o", "table"]);

      expect(selectFn).toHaveBeenCalledTimes(1);
      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(requestFn).toHaveBeenCalledWith(
        "PUT",
        "/agents/ibmi-agent/model",
        expect.objectContaining({ body: { model: null } }),
      );
    });

    it("teams set-model with no team_id offers only the teams served from code", async () => {
      teamsListFn.mockResolvedValueOnce([
        { id: "superagent", name: "Ixora Assistant", is_component: false },
        { id: "shop-team", name: "Shop Team", is_component: true },
      ]);
      selectFn.mockResolvedValueOnce("superagent").mockResolvedValueOnce("anthropic:claude-opus-4-6");
      requestFn
        .mockResolvedValueOnce([{ model: "anthropic:claude-opus-4-6", provider: "anthropic", id: "claude-opus-4-6" }])
        .mockResolvedValueOnce({ component_id: "superagent", model: { id: "claude-opus-4-6", provider: "Anthropic" } });

      await run(["teams", "set-model", "-o", "table"]);

      expect(selectFn.mock.calls[0]?.[0]).toMatchObject({
        message: "Team",
        choices: [{ name: expect.stringContaining("Ixora Assistant"), value: "superagent" }],
      });
      expect(process.exitCode).toBe(0);
    });

    it("teams set-model with only manifest teams says how a manifest team's model is set", async () => {
      teamsListFn.mockResolvedValueOnce([{ id: "shop-team", name: "Shop Team", is_component: true }]);
      const exitSpy = stubExit();
      await run(["teams", "set-model", "-o", "table"]);
      exitSpy.mockRestore();

      expect(selectFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("A manifest team's model is set with model: in its manifest and ixora teams apply.");
      expect(process.exitCode).toBe(1);
    });

    it("teams set-model with no team_id chooses the team, then the model, keeping --member", async () => {
      teamsListFn.mockResolvedValueOnce([{ id: "ibmi-team", name: "IBM i team" }]);
      requestFn.mockResolvedValueOnce([
        { model: "anthropic:claude-opus-4-6", provider: "anthropic", id: "claude-opus-4-6" },
      ]);
      selectFn.mockResolvedValueOnce("ibmi-team").mockResolvedValueOnce("anthropic:claude-opus-4-6");
      requestFn.mockResolvedValueOnce({
        component_id: "ibmi-team",
        member_id: "ibmi-agent",
        model: { id: "claude-opus-4-6", provider: "Anthropic" },
      });

      await run(["teams", "set-model", "--member", "ibmi-agent", "-o", "table"]);

      expect(selectFn.mock.calls[0]?.[0]).toMatchObject({
        message: "Team",
        choices: [{ name: expect.stringContaining("IBM i team"), value: "ibmi-team" }],
      });
      expect(selectFn.mock.calls[0]?.[1]).toEqual({ output: process.stderr });
      expect(requestFn).toHaveBeenLastCalledWith(
        "PATCH",
        "/teams/ibmi-team/model",
        expect.objectContaining({
          body: { model: "anthropic:claude-opus-4-6", member_id: "ibmi-agent" },
        }),
      );
      expect(process.exitCode).toBe(0);
    });

    it.each([
      ["agents", "json", "an agent ID", "ixora agents list"],
      ["agents", "compact", "an agent ID", "ixora agents list"],
      ["teams", "json", "a team ID", "ixora teams list"],
    ])("%s set-model -o %s never prompts: it names the missing ID", async (group, fmt, what, hint) => {
      const exitSpy = stubExit();
      await run([group, "set-model", "-o", fmt]);
      exitSpy.mockRestore();

      expect(selectFn).not.toHaveBeenCalled();
      expect(agentsListFn).not.toHaveBeenCalled();
      expect(teamsListFn).not.toHaveBeenCalled();
      expect(requestFn).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(stderr()).toBe(`Error: Give ${what}, or run in a terminal to be asked (${hint})\n`);
    });

    it("agents set-model -o json with an agent but no model does not open the model picker", async () => {
      const exitSpy = stubExit();
      await run(["agents", "set-model", "ibmi-agent", "-o", "json"]);
      exitSpy.mockRestore();

      expect(selectFn).not.toHaveBeenCalled();
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Give a model as provider:model-id");
      expect(process.exitCode).toBe(1);
    });

    it.each([
      ["agents", agentsListFn, "No agents on test. Create one first: ixora agents init <dir> --source-type <type>, then ixora agents apply <dir>"],
      [
        "teams",
        teamsListFn,
        "No team on test takes a model from set-model. A manifest team's model is set with model: in its manifest and ixora teams apply.",
      ],
    ])("%s set-model with nothing to choose says what to create", async (group, listFn, message) => {
      listFn.mockResolvedValueOnce([]);
      const exitSpy = stubExit();
      await run([group, "set-model", "-o", "table"]);
      exitSpy.mockRestore();

      expect(selectFn).not.toHaveBeenCalled();
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toBe(`Error: ${message}\n`);
      expect(process.exitCode).toBe(1);
    });

    it.each(["agents", "teams"])("%s set-model propagates Ctrl-C at the picker", async (group) => {
      (group === "agents" ? agentsListFn : teamsListFn).mockResolvedValueOnce([{ id: "x", name: "x" }]);
      const cancel = Object.assign(new Error("User force closed the prompt"), { name: "ExitPromptError" });
      selectFn.mockRejectedValueOnce(cancel);

      await expect(run([group, "set-model", "-o", "table"])).rejects.toBe(cancel);
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toBe("");
    });
  });
});
