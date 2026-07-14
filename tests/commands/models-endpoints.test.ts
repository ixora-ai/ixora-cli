import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/constants.js")
  >("../../src/lib/constants.js");
  const tmpDir = mkdtempSync(join(tmpdir(), "ixora-models-ep-test-"));
  return {
    ...actual,
    IXORA_DIR: tmpDir,
    ENV_FILE: join(tmpDir, ".env"),
    COMPOSE_FILE: join(tmpDir, "docker-compose.yml"),
    SYSTEMS_CONFIG: join(tmpDir, "ixora-systems.yaml"),
  };
});

const BASE_ENV = `IXORA_AGENT_MODEL='anthropic:claude-sonnet-4-6'
IXORA_TEAM_MODEL='anthropic:claude-haiku-4-5'
IXORA_PROFILE='full'
IXORA_VERSION='0.0.37'
`;

// Unreachable endpoint (port 1) so probes fail fast and deterministically.
const EP_ENV = `${BASE_ENV}IXORA_ENDPOINTS='{"local":{"base_url":"http://127.0.0.1:1/v1"}}'\n`;

async function env(): Promise<string> {
  const constants = await import("../../src/lib/constants.js");
  return constants.ENV_FILE;
}

describe("models endpoint commands (non-TTY)", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    writeFileSync(await env(), BASE_ENV);
    consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit");
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function output(): string {
    return consoleSpy.mock.calls.map((c) => c[0]).join("\n");
  }

  describe("prefix validation on add/set", () => {
    it("rejects an unbundled provider on add", async () => {
      const { cmdModelsAdd } = await import("../../src/commands/models.js");
      await expect(cmdModelsAdd("groq:llama-3.3-70b")).rejects.toThrow(
        "process.exit",
      );
    });

    it("accepts an unbundled provider with --force", async () => {
      const { cmdModelsAdd } = await import("../../src/commands/models.js");
      const { envGet } = await import("../../src/lib/env.js");
      await cmdModelsAdd("groq:llama-3.3-70b", { force: true });
      expect(envGet("IXORA_MODELS")).toContain("groq:llama-3.3-70b");
    });

    it("accepts a configured endpoint prefix on add", async () => {
      writeFileSync(await env(), EP_ENV);
      const { cmdModelsAdd } = await import("../../src/commands/models.js");
      const { envGet } = await import("../../src/lib/env.js");
      await cmdModelsAdd("local:llama-3.1-8b");
      expect(envGet("IXORA_MODELS")).toContain("local:llama-3.1-8b");
    });

    it("rejects an unbundled provider on set (a bad default fails startup)", async () => {
      const { cmdModelsSet } = await import("../../src/commands/models.js");
      await expect(cmdModelsSet("groq:llama-3.3-70b")).rejects.toThrow(
        "process.exit",
      );
    });

    it("requires a model id for a bare endpoint name in non-TTY", async () => {
      writeFileSync(await env(), EP_ENV);
      const { cmdModelsSet } = await import("../../src/commands/models.js");
      await expect(cmdModelsSet("local")).rejects.toThrow("process.exit");
    });
  });

  describe("endpoint add", () => {
    it("dies without a name in non-TTY", async () => {
      const { cmdModelsEndpointAdd } = await import(
        "../../src/commands/models-endpoints.js"
      );
      await expect(cmdModelsEndpointAdd()).rejects.toThrow("process.exit");
    });

    it("dies without --url in non-TTY", async () => {
      const { cmdModelsEndpointAdd } = await import(
        "../../src/commands/models-endpoints.js"
      );
      await expect(cmdModelsEndpointAdd("local")).rejects.toThrow(
        "process.exit",
      );
    });

    it("writes the endpoint with the token in a flat key", async () => {
      const { cmdModelsEndpointAdd } = await import(
        "../../src/commands/models-endpoints.js"
      );
      const { getEndpoints } = await import("../../src/lib/endpoints.js");
      const { envGet } = await import("../../src/lib/env.js");

      await cmdModelsEndpointAdd("local", {
        url: "http://127.0.0.1:1/v1",
        apiKey: "sk-local",
      });

      const endpoints = getEndpoints();
      expect(endpoints.local.base_url).toBe("http://127.0.0.1:1/v1");
      expect(endpoints.local.api_key_var).toBe("IXORA_EP_LOCAL_API_KEY");
      expect(envGet("IXORA_EP_LOCAL_API_KEY")).toBe("sk-local");
      expect(envGet("IXORA_ENDPOINTS")).not.toContain("sk-local");
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it("rejects a reserved endpoint name", async () => {
      const { cmdModelsEndpointAdd } = await import(
        "../../src/commands/models-endpoints.js"
      );
      await expect(
        cmdModelsEndpointAdd("openai", { url: "http://127.0.0.1:1/v1" }),
      ).rejects.toThrow("process.exit");
    });
  });

  describe("endpoint list/show", () => {
    it("lists endpoints as JSON when piped", async () => {
      writeFileSync(await env(), EP_ENV);
      const { cmdModelsEndpointList } = await import(
        "../../src/commands/models-endpoints.js"
      );

      cmdModelsEndpointList({});

      const parsed = JSON.parse(output()) as { name: string }[];
      expect(parsed).toHaveLength(1);
      expect(parsed[0].name).toBe("local");
    });

    it("show dies on an unknown endpoint", async () => {
      const { cmdModelsEndpointShow } = await import(
        "../../src/commands/models-endpoints.js"
      );
      expect(() => cmdModelsEndpointShow("nope")).toThrow("process.exit");
    });
  });

  describe("endpoint remove", () => {
    it("dies on an unknown endpoint", async () => {
      const { cmdModelsEndpointRemove } = await import(
        "../../src/commands/models-endpoints.js"
      );
      await expect(cmdModelsEndpointRemove("nope")).rejects.toThrow(
        "process.exit",
      );
    });

    it("blocks while catalog entries reference it (non-TTY, no flag)", async () => {
      writeFileSync(
        (await env()),
        `${EP_ENV}IXORA_MODELS='local:llama-3.1-8b'\n`,
      );
      const { cmdModelsEndpointRemove } = await import(
        "../../src/commands/models-endpoints.js"
      );
      await expect(cmdModelsEndpointRemove("local")).rejects.toThrow(
        "process.exit",
      );
    });

    it("blocks while an active default targets it, even with --prune", async () => {
      writeFileSync(
        (await env()),
        `IXORA_AGENT_MODEL='local:llama-3.1-8b'
IXORA_TEAM_MODEL='anthropic:claude-haiku-4-5'
IXORA_ENDPOINTS='{"local":{"base_url":"http://127.0.0.1:1/v1"}}'
`,
      );
      const { cmdModelsEndpointRemove } = await import(
        "../../src/commands/models-endpoints.js"
      );
      await expect(
        cmdModelsEndpointRemove("local", { prune: true }),
      ).rejects.toThrow("process.exit");
    });

    it("--prune removes referencing catalog entries too", async () => {
      writeFileSync(
        (await env()),
        `${EP_ENV}IXORA_MODELS='local:llama-3.1-8b,anthropic:claude-opus-4-6'\n`,
      );
      const { cmdModelsEndpointRemove } = await import(
        "../../src/commands/models-endpoints.js"
      );
      const { getEndpoints } = await import("../../src/lib/endpoints.js");
      const { envGet } = await import("../../src/lib/env.js");

      await cmdModelsEndpointRemove("local", { prune: true });

      expect(getEndpoints()).toEqual({});
      expect(envGet("IXORA_MODELS")).toBe("anthropic:claude-opus-4-6");
    });

    it("removes the conventional dedicated key with the endpoint", async () => {
      writeFileSync(
        (await env()),
        `${BASE_ENV}IXORA_ENDPOINTS='{"local":{"base_url":"http://127.0.0.1:1/v1","api_key_var":"IXORA_EP_LOCAL_API_KEY"}}'
IXORA_EP_LOCAL_API_KEY='sk-local'
`,
      );
      const { cmdModelsEndpointRemove } = await import(
        "../../src/commands/models-endpoints.js"
      );
      const { envGet } = await import("../../src/lib/env.js");

      await cmdModelsEndpointRemove("local", {});

      expect(envGet("IXORA_EP_LOCAL_API_KEY")).toBe("");
    });

    it("leaves a hand-pointed shared key alone", async () => {
      writeFileSync(
        (await env()),
        `${BASE_ENV}IXORA_ENDPOINTS='{"local":{"base_url":"http://127.0.0.1:1/v1","api_key_var":"OPENAI_API_KEY"}}'
OPENAI_API_KEY='sk-shared'
`,
      );
      const { cmdModelsEndpointRemove } = await import(
        "../../src/commands/models-endpoints.js"
      );
      const { envGet } = await import("../../src/lib/env.js");

      await cmdModelsEndpointRemove("local", {});

      expect(envGet("OPENAI_API_KEY")).toBe("sk-shared");
    });
  });

  describe("discover", () => {
    it("dies when no endpoints are configured", async () => {
      const { cmdModelsDiscover } = await import(
        "../../src/commands/models-endpoints.js"
      );
      await expect(cmdModelsDiscover()).rejects.toThrow("process.exit");
    });

    it("dies when the endpoint is unreachable", async () => {
      writeFileSync(await env(), EP_ENV);
      const { cmdModelsDiscover } = await import(
        "../../src/commands/models-endpoints.js"
      );
      await expect(cmdModelsDiscover("local")).rejects.toThrow("process.exit");
    });
  });

  describe("migrate", () => {
    const LEGACY = `IXORA_AGENT_MODEL='openai:local-model'
IXORA_TEAM_MODEL='openai:local-model'
IXORA_OPENAI_BASE_URL='http://127.0.0.1:1/v1'
OPENAI_API_KEY='sk-local'
`;

    it("no-ops politely when there is nothing to migrate", async () => {
      const { cmdModelsMigrate } = await import(
        "../../src/commands/models-endpoints.js"
      );
      await cmdModelsMigrate({ yes: true });
      expect(output()).toContain("No legacy");
    });

    it("dies when the image predates named endpoints", async () => {
      writeFileSync(await env(), `${LEGACY}IXORA_VERSION='0.0.36'\n`);
      const { cmdModelsMigrate } = await import(
        "../../src/commands/models-endpoints.js"
      );
      await expect(cmdModelsMigrate({ yes: true })).rejects.toThrow(
        "process.exit",
      );
    });

    it("requires --yes in non-TTY", async () => {
      writeFileSync(await env(), `${LEGACY}IXORA_VERSION='0.0.37'\n`);
      const { cmdModelsMigrate } = await import(
        "../../src/commands/models-endpoints.js"
      );
      await expect(cmdModelsMigrate({})).rejects.toThrow("process.exit");
    });

    it("applies with --yes and prints the DB-backed-agent warning", async () => {
      writeFileSync(await env(), `${LEGACY}IXORA_VERSION='0.0.37'\n`);
      const { cmdModelsMigrate } = await import(
        "../../src/commands/models-endpoints.js"
      );
      const { envGet } = await import("../../src/lib/env.js");

      await cmdModelsMigrate({ yes: true });

      expect(envGet("IXORA_AGENT_MODEL")).toBe("compat:local-model");
      expect(envGet("IXORA_OPENAI_BASE_URL")).toBe("");
      expect(envGet("IXORA_EP_COMPAT_API_KEY")).toBe("sk-local");
      expect(output()).toContain("agents set-model");
    });
  });
});
