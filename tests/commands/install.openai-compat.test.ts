import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const baseDir = mkdtempSync(join(tmpdir(), "ixora-install-oai-compat-"));
const tmpDir = join(baseDir, "ixora");

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/constants.js")
  >("../../src/lib/constants.js");
  return {
    ...actual,
    // A 0.x CLI leaves the major gate inert, so these flow tests use any tag;
    // version-gate.test.ts covers the 1.x gate.
    SCRIPT_VERSION: "0.7.9",
    IXORA_DIR: tmpDir,
    ENV_FILE: join(tmpDir, ".env"),
    COMPOSE_FILE: join(tmpDir, "docker-compose.yml"),
    SYSTEMS_CONFIG: join(tmpDir, "ixora-systems.yaml"),
    API_ENV_FILE: join(tmpDir, "api.env"),
  };
});

vi.mock("../../src/lib/platform.js", () => ({
  detectComposeCmd: vi.fn().mockResolvedValue("docker compose"),
  verifyRuntimeRunning: vi.fn().mockResolvedValue(undefined),
  detectPlatform: vi.fn().mockReturnValue({}),
  getComposeParts: vi.fn().mockReturnValue(["docker", ["compose"]]),
  getRuntimeBin: vi.fn().mockReturnValue("docker"),
  persistRuntime: vi.fn(),
}));

vi.mock("../../src/lib/health.js", () => ({
  waitForHealthy: vi.fn().mockResolvedValue(true),
}));

// `volume inspect` fails: no data volume, so install generates DB_PASS.
vi.mock("execa", () => ({
  execa: vi.fn(async (_bin: string, args: string[]) => ({
    stdout: "",
    stderr: "",
    exitCode: args[0] === "volume" ? 1 : 0,
  })),
}));

vi.mock("../../src/lib/registry.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/registry.js")
  >("../../src/lib/registry.js");
  return {
    ...actual,
    fetchImageTags: vi.fn().mockResolvedValue(["v0.0.11", "v0.0.10"]),
    normalizeVersion: vi.fn((v: string) => (v.startsWith("v") ? v : `v${v}`)),
  };
});

vi.mock("../../src/lib/ghcr.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/ghcr.js")>(
    "../../src/lib/ghcr.js",
  );
  return {
    ...actual,
    ensureRegistryAuth: vi.fn().mockResolvedValue(""),
  };
});

vi.mock("../../src/lib/manifest.js", async () => {
  const actual =
    await vi.importActual<typeof import("../../src/lib/manifest.js")>(
      "../../src/lib/manifest.js",
    );
  return {
    ...actual,
    ensureManifest: vi.fn().mockResolvedValue({
      version: 2,
      packs: [
        {
          id: "ibmi-core",
          name: "IBM i Core",
          version: "1.0",
          description: "",
          depends_on: [],
          gated_by: null,
          components: [],
        },
      ],
    }),
  };
});

const requestMock = vi.fn().mockResolvedValue({});
vi.mock("../../src/lib/agentos-resolver.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/agentos-resolver.js")
  >("../../src/lib/agentos-resolver.js");
  return {
    ...actual,
    resolveAgentOSTarget: vi.fn().mockResolvedValue({
      baseUrl: "http://localhost:18000",
      timeout: 60,
      instanceId: "default",
      kind: "stack",
    }),
  };
});
vi.mock("../../src/lib/agentos-client.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/agentos-client.js")
  >("../../src/lib/agentos-client.js");
  return { ...actual, clientForContext: () => ({ request: requestMock }) };
});

// Prompt chain for openai-compatible flow:
//   select:   provider ("openai-compatible") -> image version
//   input:    provider name -> baseUrl -> modelName -> displayName
//   password: the server's API key
vi.mock("@inquirer/prompts", () => ({
  select: vi
    .fn()
    .mockResolvedValueOnce("openai-compatible")
    .mockResolvedValueOnce("v0.0.11"),
  input: vi
    .fn()
    .mockResolvedValueOnce("vllm-lab")
    .mockResolvedValueOnce("http://host.docker.internal:8000/v1")
    .mockResolvedValueOnce("llama3.1")
    .mockResolvedValueOnce("My laptop"),
  password: vi.fn().mockResolvedValueOnce("sk-lab-test"),
  confirm: vi.fn().mockResolvedValue(true),
}));

describe("install command: openai-compatible provider", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    // Stub reachability probe — return a 200 so install prints "reachable"
    fetchSpy = vi.spyOn(global, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ data: [] }), { status: 200 }),
    );
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    fetchSpy.mockRestore();
  });

  it("stores the server as a model provider through the API; .env gets none of it; probes via localhost", async () => {
    const { cmdInstall } = await import("../../src/commands/install.js");
    await cmdInstall({ runtime: undefined, packs: "all" });

    expect(requestMock.mock.calls.map((c) => [c[0], c[1], (c[2] as { body: unknown }).body])).toEqual([
      [
        "POST",
        "/model-providers",
        { name: "vllm-lab", base_url: "http://host.docker.internal:8000/v1", api_key: "sk-lab-test" },
      ],
      ["POST", "/models", { model: "vllm-lab:llama3.1" }],
      ["PUT", "/models/default", { model: "vllm-lab:llama3.1" }],
    ]);

    const envPath = join(tmpDir, ".env");
    expect(existsSync(envPath)).toBe(true);
    const envContent = readFileSync(envPath, "utf-8");
    for (const key of ["IXORA_AGENT_MODEL", "IXORA_MODELS", "IXORA_ENDPOINTS", "IXORA_EP_", "OPENAI_API_KEY"]) {
      expect(envContent).not.toContain(key);
    }
    expect(envContent).not.toContain("sk-lab-test");

    // Probe should rewrite host.docker.internal -> localhost so the CLI
    // (running on the host) can actually reach the server.
    const probeUrls = fetchSpy.mock.calls.map((c) => String(c[0]));
    expect(probeUrls.some((u) => u === "http://localhost:8000/v1/models")).toBe(
      true,
    );
    expect(probeUrls.every((u) => !u.includes("host.docker.internal"))).toBe(
      true,
    );
  });
});
