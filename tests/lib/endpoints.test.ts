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
});
