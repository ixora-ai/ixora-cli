import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SAMPLE_ENV } from "../helpers/fixtures.js";

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/constants.js")
  >("../../src/lib/constants.js");
  const tmpDir = mkdtempSync(join(tmpdir(), "ixora-models-cmd-test-"));
  return {
    ...actual,
    IXORA_DIR: tmpDir,
    ENV_FILE: join(tmpDir, ".env"),
    COMPOSE_FILE: join(tmpDir, "docker-compose.yml"),
    SYSTEMS_CONFIG: join(tmpDir, "ixora-systems.yaml"),
  };
});

describe("models commands", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let ENV_FILE: string;

  beforeEach(async () => {
    const constants = await import("../../src/lib/constants.js");
    ENV_FILE = constants.ENV_FILE;
    consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  describe("cmdModelsShow", () => {
    it("displays current model configuration", async () => {
      writeFileSync(ENV_FILE, SAMPLE_ENV);
      const { cmdModelsShow } = await import("../../src/commands/models.js");
      cmdModelsShow();

      const output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(output).toContain("Model Configuration");
      expect(output).toContain("anthropic");
      expect(output).toContain("anthropic:claude-sonnet-4-6");
      expect(output).toContain("anthropic:claude-haiku-4-5");
      // API key is masked
      expect(output).not.toContain("sk-ant-api03-test1234567890");
      expect(output).toContain("sk-a****");
      // Available providers section
      expect(output).toContain("Available Providers");
      expect(output).toContain("Anthropic");
      expect(output).toContain("OpenAI");
      expect(output).toContain("Google");
      expect(output).toContain("Ollama");
    });

    it("shows openai-compatible details when configured", async () => {
      writeFileSync(
        ENV_FILE,
        `IXORA_AGENT_MODEL='openai:my-model'
IXORA_TEAM_MODEL='openai:my-model'
IXORA_MODEL_PROVIDER='openai-compatible'
IXORA_OPENAI_BASE_URL='http://localhost:8000/v1'
OPENAI_API_KEY='sk-test'
IXORA_PROFILE='full'
IXORA_VERSION='latest'
`,
      );
      const { cmdModelsShow } = await import("../../src/commands/models.js");
      cmdModelsShow();

      const output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(output).toContain("openai-compatible");
      expect(output).toContain("http://localhost:8000/v1");
    });

    it("exits when not installed", async () => {
      // Remove ENV_FILE left by prior tests to simulate not installed
      rmSync(ENV_FILE, { force: true });
      const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("process.exit");
      });
      const errorSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});

      const { cmdModelsShow } = await import("../../src/commands/models.js");
      expect(() => cmdModelsShow()).toThrow("process.exit");

      exitSpy.mockRestore();
      errorSpy.mockRestore();
    });
  });

  describe("cmdModelsSet", () => {
    it("rejects unknown provider names", async () => {
      writeFileSync(ENV_FILE, SAMPLE_ENV);
      const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("process.exit");
      });
      const errorSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});

      const { cmdModelsSet } = await import("../../src/commands/models.js");
      await expect(cmdModelsSet("invalid-provider")).rejects.toThrow(
        "process.exit",
      );

      const errorOutput = errorSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(errorOutput).toContain("Unknown provider");

      exitSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it("sets the agent model from a provider:model argument and adds it to the catalog", async () => {
      writeFileSync(ENV_FILE, SAMPLE_ENV);
      const { cmdModelsSet } = await import("../../src/commands/models.js");
      await cmdModelsSet("anthropic:claude-opus-4-6");

      const env = readFileSync(ENV_FILE, "utf-8");
      expect(env).toContain("IXORA_AGENT_MODEL='anthropic:claude-opus-4-6'");
      // Both the outgoing active model and the new one land in the catalog
      expect(env).toContain(
        "IXORA_MODELS='anthropic:claude-sonnet-4-6,anthropic:claude-opus-4-6'",
      );
      // Team model untouched
      expect(env).toContain("IXORA_TEAM_MODEL='anthropic:claude-haiku-4-5'");
    });

    it("sets the team model with --team", async () => {
      writeFileSync(ENV_FILE, SAMPLE_ENV);
      const { cmdModelsSet } = await import("../../src/commands/models.js");
      await cmdModelsSet("anthropic:claude-opus-4-6", { team: true });

      const env = readFileSync(ENV_FILE, "utf-8");
      expect(env).toContain("IXORA_TEAM_MODEL='anthropic:claude-opus-4-6'");
      expect(env).toContain("IXORA_AGENT_MODEL='anthropic:claude-sonnet-4-6'");
    });

    it("errors without a model argument in non-interactive mode", async () => {
      writeFileSync(ENV_FILE, SAMPLE_ENV);
      const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("process.exit");
      });
      const errorSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});

      const { cmdModelsSet } = await import("../../src/commands/models.js");
      await expect(cmdModelsSet(undefined)).rejects.toThrow("process.exit");

      const errorOutput = errorSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(errorOutput).toContain("non-interactive");

      exitSpy.mockRestore();
      errorSpy.mockRestore();
    });
  });

  describe("cmdModelsList", () => {
    it("lists defaults plus catalog entries with roles (JSON)", async () => {
      writeFileSync(
        ENV_FILE,
        `${SAMPLE_ENV}IXORA_MODELS='openai:gpt-4o,anthropic:claude-opus-4-6'\n`,
      );
      const { cmdModelsList } = await import("../../src/commands/models.js");
      cmdModelsList({ json: true });

      const output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      const models = JSON.parse(output) as {
        model: string;
        provider: string;
        roles: string[];
      }[];
      expect(models.map((m) => m.model)).toEqual([
        "anthropic:claude-sonnet-4-6",
        "anthropic:claude-haiku-4-5",
        "openai:gpt-4o",
        "anthropic:claude-opus-4-6",
      ]);
      expect(models[0].roles).toEqual(["agent"]);
      expect(models[1].roles).toEqual(["team"]);
      expect(models[2].provider).toBe("openai");
      expect(models[2].roles).toEqual([]);
    });

    it("dedupes catalog entries that match the active models", async () => {
      writeFileSync(
        ENV_FILE,
        `${SAMPLE_ENV}IXORA_MODELS='anthropic:claude-sonnet-4-6'\n`,
      );
      const { cmdModelsList } = await import("../../src/commands/models.js");
      cmdModelsList({ json: true });

      const output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      const models = JSON.parse(output) as { model: string }[];
      expect(models).toHaveLength(2);
    });
  });

  describe("cmdModelsAdd", () => {
    it("appends a model to IXORA_MODELS", async () => {
      writeFileSync(ENV_FILE, SAMPLE_ENV);
      const { cmdModelsAdd } = await import("../../src/commands/models.js");
      await cmdModelsAdd("openai:gpt-4o");

      const env = readFileSync(ENV_FILE, "utf-8");
      expect(env).toContain("IXORA_MODELS='openai:gpt-4o'");
      // Active models untouched
      expect(env).toContain("IXORA_AGENT_MODEL='anthropic:claude-sonnet-4-6'");
    });

    it("warns about a missing API key without blocking the add", async () => {
      writeFileSync(ENV_FILE, SAMPLE_ENV);
      const { cmdModelsAdd } = await import("../../src/commands/models.js");
      await cmdModelsAdd("openai:gpt-4o");

      const env = readFileSync(ENV_FILE, "utf-8");
      expect(env).toContain("IXORA_MODELS='openai:gpt-4o'");
      const output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(output).toContain("OPENAI_API_KEY");
    });

    it("is a no-op when the model is already configured", async () => {
      writeFileSync(
        ENV_FILE,
        `${SAMPLE_ENV}IXORA_MODELS='openai:gpt-4o'\nOPENAI_API_KEY='sk-test'\n`,
      );
      const { cmdModelsAdd } = await import("../../src/commands/models.js");
      await cmdModelsAdd("openai:gpt-4o");

      const env = readFileSync(ENV_FILE, "utf-8");
      expect(env).toContain("IXORA_MODELS='openai:gpt-4o'");
      expect(env).not.toContain("openai:gpt-4o,openai:gpt-4o");
      const output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(output).toContain("already configured");
    });

    it("rejects a model without a provider prefix", async () => {
      writeFileSync(ENV_FILE, SAMPLE_ENV);
      const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("process.exit");
      });
      const errorSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});

      const { cmdModelsAdd } = await import("../../src/commands/models.js");
      await expect(cmdModelsAdd("gpt-4o")).rejects.toThrow("process.exit");

      const errorOutput = errorSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(errorOutput).toContain("provider:model-id");

      exitSpy.mockRestore();
      errorSpy.mockRestore();
    });
  });
});
