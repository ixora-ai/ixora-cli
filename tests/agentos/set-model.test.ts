import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Asserts the `agents set-model` / `teams set-model` subcommands:
//   * PUT /agents/{id}/model with {model} (a persistent override); --clear → {model: null}
//   * PATCH /teams/{id}/model with {model, member_id} for --member
//   * invalid provider:model-id shapes error client-side (no request)
//   * missing model in non-interactive mode errors (no request)
//   * 404 maps to an actionable error (exit 1)

const requestFn = vi.fn();
const selectFn = vi.fn();

vi.mock("@inquirer/prompts", async () => {
  const actual =
    await vi.importActual<typeof import("@inquirer/prompts")>(
      "@inquirer/prompts",
    );
  return { ...actual, select: selectFn };
});

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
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
const { APIError } = await import("@worksofadam/agentos-sdk");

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
    await run(["agents", "set-model", "ibmi-agent"]);

    expect(requestFn).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    const stderr = errSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).toContain("non-interactive");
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
    beforeEach(() => {
      Object.defineProperty(process.stdin, "isTTY", {
        value: true,
        configurable: true,
      });
    });

    afterEach(() => {
      Object.defineProperty(process.stdin, "isTTY", {
        value: undefined,
        configurable: true,
      });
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

      await run(["agents", "set-model", "ibmi-agent"]);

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
      );
      expect(requestFn).toHaveBeenCalledWith(
        "PUT",
        "/agents/ibmi-agent/model",
        expect.objectContaining({ body: { model: "vllm-lab:meta-llama/Llama-3.1-8B" } }),
      );
    });

    it("errors when the instance reports no models", async () => {
      requestFn.mockResolvedValueOnce([]);

      await run(["agents", "set-model", "ibmi-agent"]);

      expect(selectFn).not.toHaveBeenCalled();
      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBe(1);
      const stderr = errSpy.mock.calls.map((c) => String(c[0])).join("");
      expect(stderr).toContain("No models reported");
    });
  });
});
