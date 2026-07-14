import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/constants.js")
  >("../../src/lib/constants.js");
  const tmpDir = mkdtempSync(join(tmpdir(), "ixora-endpoints-test-"));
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

const VLLM = { base_url: "http://host.docker.internal:8000/v1" };

async function env(): Promise<string> {
  const constants = await import("../../src/lib/constants.js");
  return constants.ENV_FILE;
}

describe("endpoints lib", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    writeFileSync(await env(), BASE_ENV);
    warnSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  describe("getEndpoints", () => {
    it("parses a valid map", async () => {
      const { getEndpoints, saveEndpoint } = await import(
        "../../src/lib/endpoints.js"
      );
      saveEndpoint("vllm", {
        base_url: VLLM.base_url,
        api_key_var: "IXORA_EP_VLLM_API_KEY",
      });

      const endpoints = getEndpoints();

      expect(Object.keys(endpoints)).toEqual(["vllm"]);
      expect(endpoints.vllm.base_url).toBe(VLLM.base_url);
      expect(endpoints.vllm.api_key_var).toBe("IXORA_EP_VLLM_API_KEY");
    });

    it("returns {} when unset", async () => {
      const { getEndpoints } = await import("../../src/lib/endpoints.js");
      expect(getEndpoints()).toEqual({});
    });

    it("degrades on invalid JSON instead of throwing", async () => {
      writeFileSync(await env(), `${BASE_ENV}IXORA_ENDPOINTS='{not json'\n`);
      const { getEndpoints } = await import("../../src/lib/endpoints.js");
      expect(getEndpoints()).toEqual({});
    });

    it("drops malformed entries only", async () => {
      const raw = JSON.stringify({
        vllm: VLLM,
        "BAD NAME": VLLM,
        nourl: { api_key_var: "X" },
      });
      writeFileSync(await env(), `${BASE_ENV}IXORA_ENDPOINTS='${raw}'\n`);
      const { getEndpoints } = await import("../../src/lib/endpoints.js");
      expect(Object.keys(getEndpoints())).toEqual(["vllm"]);
    });
  });

  describe("save/delete", () => {
    it("round-trips and removes the key when the map empties", async () => {
      const { saveEndpoint, deleteEndpoint, getEndpoints } = await import(
        "../../src/lib/endpoints.js"
      );
      const { envGet } = await import("../../src/lib/env.js");

      saveEndpoint("vllm", VLLM);
      expect(Object.keys(getEndpoints())).toEqual(["vllm"]);

      expect(deleteEndpoint("vllm")).toBe(true);
      expect(deleteEndpoint("vllm")).toBe(false);
      expect(getEndpoints()).toEqual({});
      expect(envGet("IXORA_ENDPOINTS")).toBe("");
    });
  });

  describe("validateEndpointName", () => {
    it.each(["vllm", "local", "my-endpoint", "ep_2"])(
      "accepts %s",
      async (name) => {
        const { validateEndpointName } = await import(
          "../../src/lib/endpoints.js"
        );
        expect(validateEndpointName(name)).toBeNull();
      },
    );

    it.each(["", "UPPER", "1st", "has space", "way".repeat(20)])(
      "rejects malformed name %j",
      async (name) => {
        const { validateEndpointName } = await import(
          "../../src/lib/endpoints.js"
        );
        expect(validateEndpointName(name)).toContain("Invalid endpoint name");
      },
    );

    it.each(["anthropic", "openai", "google", "ollama", "custom"])(
      "rejects reserved name %s",
      async (name) => {
        const { validateEndpointName } = await import(
          "../../src/lib/endpoints.js"
        );
        expect(validateEndpointName(name)).toContain("reserved");
      },
    );

    it("allows shadowing an unbundled agno prefix (noted, not blocked)", async () => {
      const { validateEndpointName, shadowsAgnoProvider } = await import(
        "../../src/lib/endpoints.js"
      );
      expect(validateEndpointName("vllm")).toBeNull();
      expect(shadowsAgnoProvider("vllm")).toBe(true);
      expect(shadowsAgnoProvider("my-box")).toBe(false);
    });
  });

  describe("validateModelPrefix", () => {
    it("accepts bundled providers", async () => {
      const { validateModelPrefix } = await import(
        "../../src/lib/endpoints.js"
      );
      for (const prefix of ["anthropic", "openai", "google", "ollama"]) {
        expect(validateModelPrefix(prefix)).toBeNull();
      }
    });

    it("accepts configured endpoints", async () => {
      const { validateModelPrefix, saveEndpoint } = await import(
        "../../src/lib/endpoints.js"
      );
      saveEndpoint("vllm", VLLM);
      expect(validateModelPrefix("vllm")).toBeNull();
    });

    it("rejects unbundled providers with an endpoint/LiteLLM hint", async () => {
      const { validateModelPrefix } = await import(
        "../../src/lib/endpoints.js"
      );
      const error = validateModelPrefix("groq");
      expect(error).toContain("not bundled");
      expect(error).toContain("endpoint add");
      expect(error).toContain("--force");
    });
  });

  describe("probeUrlFor / endpointKeyVar", () => {
    it("translates the container-side host for host probes", async () => {
      const { probeUrlFor } = await import("../../src/lib/endpoints.js");
      expect(probeUrlFor("http://host.docker.internal:8000/v1")).toBe(
        "http://localhost:8000/v1",
      );
      expect(probeUrlFor("http://10.0.0.5:8000/v1")).toBe(
        "http://10.0.0.5:8000/v1",
      );
    });

    it("derives the conventional flat key name", async () => {
      const { endpointKeyVar } = await import("../../src/lib/endpoints.js");
      expect(endpointKeyVar("vllm")).toBe("IXORA_EP_VLLM_API_KEY");
      expect(endpointKeyVar("my-box")).toBe("IXORA_EP_MY_BOX_API_KEY");
    });
  });

  describe("probeEndpoint", () => {
    let server: Server;
    let baseUrl: string;

    beforeEach(async () => {
      server = createServer((req, res) => {
        if (req.url === "/v1/models") {
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              data: [{ id: "llama-3.1-8b" }, { id: "qwen2.5-coder" }],
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end();
      });
      await new Promise<void>((resolve) => server.listen(0, resolve));
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      baseUrl = `http://127.0.0.1:${port}/v1`;
    });

    afterEach(async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    });

    it("discovers served models", async () => {
      const { probeEndpoint } = await import("../../src/lib/endpoints.js");
      const probe = await probeEndpoint(baseUrl);
      expect(probe.ok).toBe(true);
      expect(probe.models).toEqual(["llama-3.1-8b", "qwen2.5-coder"]);
    });

    it("reports unreachable endpoints without throwing", async () => {
      const { probeEndpoint } = await import("../../src/lib/endpoints.js");
      const probe = await probeEndpoint("http://127.0.0.1:1/v1", undefined, 300);
      expect(probe.ok).toBe(false);
      expect(probe.models).toEqual([]);
    });
  });

  describe("endpointReferences", () => {
    it("finds catalog entries and active defaults", async () => {
      writeFileSync(
        (await env()),
        `IXORA_AGENT_MODEL='vllm:llama-3.1-8b'
IXORA_TEAM_MODEL='anthropic:claude-haiku-4-5'
IXORA_MODELS='vllm:llama-3.1-8b,vllm:qwen2.5-coder,openai:gpt-4o'
`,
      );
      const { endpointReferences } = await import(
        "../../src/lib/endpoints.js"
      );

      const refs = endpointReferences("vllm");

      expect(refs.catalog).toEqual(["vllm:llama-3.1-8b", "vllm:qwen2.5-coder"]);
      expect(refs.actives).toEqual(["IXORA_AGENT_MODEL"]);
    });
  });

  describe("migrateLegacyEndpoint", () => {
    const LEGACY_ENV = `IXORA_AGENT_MODEL='openai:local-model'
IXORA_TEAM_MODEL='openai:local-model'
IXORA_MODELS='openai:local-model,openai:other-model,anthropic:claude-sonnet-4-6'
IXORA_MODEL_PROVIDER='openai-compatible'
IXORA_OPENAI_BASE_URL='http://host.docker.internal:8000/v1'
OPENAI_API_KEY='sk-local-token'
IXORA_PROFILE='full'
IXORA_VERSION='0.0.37'
`;

    it("returns null when no legacy config exists", async () => {
      const { migrateLegacyEndpoint, detectLegacyEndpoint } = await import(
        "../../src/lib/endpoints.js"
      );
      expect(detectLegacyEndpoint()).toBeNull();
      expect(migrateLegacyEndpoint("compat")).toBeNull();
    });

    it("detects a bare base URL without the sentinel", async () => {
      writeFileSync(
        (await env()),
        `${BASE_ENV}IXORA_OPENAI_BASE_URL='http://x:8000/v1'\n`,
      );
      const { detectLegacyEndpoint } = await import(
        "../../src/lib/endpoints.js"
      );
      expect(detectLegacyEndpoint()).toEqual({
        baseUrl: "http://x:8000/v1",
        hasSentinel: false,
      });
    });

    it("migrates keys, models, and catalog — create first, delete last", async () => {
      writeFileSync(await env(), LEGACY_ENV);
      const { migrateLegacyEndpoint, getEndpoints } = await import(
        "../../src/lib/endpoints.js"
      );
      const { envGet } = await import("../../src/lib/env.js");

      const summary = migrateLegacyEndpoint("compat");

      expect(summary).not.toBeNull();
      expect(summary?.keyMoved).toBe(true);
      // Endpoint created with the token in a flat key, not in the JSON.
      const endpoints = getEndpoints();
      expect(endpoints.compat.base_url).toBe(
        "http://host.docker.internal:8000/v1",
      );
      expect(endpoints.compat.api_key_var).toBe("IXORA_EP_COMPAT_API_KEY");
      expect(envGet("IXORA_EP_COMPAT_API_KEY")).toBe("sk-local-token");
      // Every openai:* reference rewritten.
      expect(envGet("IXORA_AGENT_MODEL")).toBe("compat:local-model");
      expect(envGet("IXORA_TEAM_MODEL")).toBe("compat:local-model");
      expect(envGet("IXORA_MODELS")).toBe(
        "compat:local-model,compat:other-model,anthropic:claude-sonnet-4-6",
      );
      // Legacy keys removed — including the token, so a later real-OpenAI
      // switch can't silently reuse it.
      expect(envGet("OPENAI_API_KEY")).toBe("");
      expect(envGet("IXORA_OPENAI_BASE_URL")).toBe("");
      expect(envGet("IXORA_MODEL_PROVIDER")).toBe("");
    });

    it("is idempotent when re-run after completion", async () => {
      writeFileSync(await env(), LEGACY_ENV);
      const { migrateLegacyEndpoint } = await import(
        "../../src/lib/endpoints.js"
      );

      expect(migrateLegacyEndpoint("compat")).not.toBeNull();
      // Legacy keys are gone, so a re-run is a no-op.
      expect(migrateLegacyEndpoint("compat")).toBeNull();
    });

    it("recovers from a crash between key copy and legacy removal", async () => {
      // Simulate the mid-sequence state: endpoint + flat key written, legacy
      // keys still present (create-first/delete-last guarantees this shape).
      writeFileSync(
        (await env()),
        `${LEGACY_ENV}IXORA_EP_COMPAT_API_KEY='sk-local-token'
IXORA_ENDPOINTS='{"compat":{"base_url":"http://host.docker.internal:8000/v1","api_key_var":"IXORA_EP_COMPAT_API_KEY"}}'
`,
      );
      const { migrateLegacyEndpoint } = await import(
        "../../src/lib/endpoints.js"
      );
      const { envGet } = await import("../../src/lib/env.js");

      const summary = migrateLegacyEndpoint("compat");

      expect(summary).not.toBeNull();
      expect(envGet("IXORA_EP_COMPAT_API_KEY")).toBe("sk-local-token");
      expect(envGet("IXORA_AGENT_MODEL")).toBe("compat:local-model");
      expect(envGet("IXORA_OPENAI_BASE_URL")).toBe("");
    });

    it("dedupes catalog entries that collide after the rewrite", async () => {
      writeFileSync(
        (await env()),
        `IXORA_AGENT_MODEL='openai:m'
IXORA_MODELS='openai:m,compat:m'
IXORA_OPENAI_BASE_URL='http://x:8000/v1'
`,
      );
      const { migrateLegacyEndpoint } = await import(
        "../../src/lib/endpoints.js"
      );
      const { envGet } = await import("../../src/lib/env.js");

      migrateLegacyEndpoint("compat");

      expect(envGet("IXORA_MODELS")).toBe("compat:m");
    });
  });
});
