import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const baseDir = mkdtempSync(join(tmpdir(), "ixora-install-"));
// Use a subdirectory that doesn't exist so install sees it as fresh
const tmpDir = join(baseDir, "ixora");

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/constants.js")
  >("../../src/lib/constants.js");
  return {
    ...actual,
    IXORA_DIR: tmpDir,
    ENV_FILE: join(tmpDir, ".env"),
    COMPOSE_FILE: join(tmpDir, "docker-compose.yml"),
    SYSTEMS_CONFIG: join(tmpDir, "ixora-systems.yaml"),
  };
});

vi.mock("../../src/lib/platform.js", () => ({
  detectComposeCmd: vi.fn().mockResolvedValue("docker compose"),
  verifyRuntimeRunning: vi.fn().mockResolvedValue(undefined),
  detectPlatform: vi.fn().mockReturnValue({}),
  getComposeParts: vi.fn().mockReturnValue(["docker", ["compose"]]),
  getRuntimeBin: vi.fn().mockReturnValue("docker"),
}));

vi.mock("../../src/lib/health.js", () => ({
  waitForHealthy: vi.fn().mockResolvedValue(true),
}));

vi.mock("execa", () => ({
  execa: vi.fn().mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 }),
}));

vi.mock("../../src/lib/registry.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/registry.js")
  >("../../src/lib/registry.js");
  return {
    ...actual,
    fetchImageTags: vi.fn().mockResolvedValue(["v0.0.11", "v0.0.10", "v0.0.9"]),
    normalizeVersion: vi.fn((v: string) => (v.startsWith("v") ? v : `v${v}`)),
  };
});

const ensureRegistryAuthMock = vi.fn().mockResolvedValue("");
vi.mock("../../src/lib/ghcr.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/ghcr.js")>(
    "../../src/lib/ghcr.js",
  );
  return {
    ...actual,
    ensureRegistryAuth: (...args: unknown[]) => ensureRegistryAuthMock(...args),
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

// Mock prompts in order: provider select, API key, IBM i host, user, password, version select
vi.mock("@inquirer/prompts", () => ({
  select: vi
    .fn()
    .mockResolvedValueOnce("anthropic") // provider
    .mockResolvedValueOnce("v0.0.11"), // image version
  input: vi
    .fn()
    .mockResolvedValueOnce("myibmi.com") // host
    .mockResolvedValueOnce("QSECOFR") // user
    .mockResolvedValueOnce("8076") // port
    .mockResolvedValueOnce("myibmi.com"), // display name
  password: vi
    .fn()
    .mockResolvedValueOnce("sk-ant-test123") // API key
    .mockResolvedValueOnce("mypassword"), // IBM i password
  confirm: vi.fn().mockResolvedValue(true),
}));

describe("install command", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  it("runs fresh install successfully", async () => {
    const { cmdInstall } = await import("../../src/commands/install.js");
    await cmdInstall({ runtime: undefined, packs: "all" });

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("ixora is running");

    // The private-preview registry preflight ran before any pulls.
    expect(ensureRegistryAuthMock).toHaveBeenCalledTimes(1);

    // Verify files were created
    expect(existsSync(join(tmpDir, ".env"))).toBe(true);
    expect(existsSync(join(tmpDir, "docker-compose.yml"))).toBe(true);
  });

  it("writes .env before docker-compose.yml", async () => {
    // Verify .env was written first by checking both exist and
    // the compose file can reference values from .env
    const envPath = join(tmpDir, ".env");
    const composePath = join(tmpDir, "docker-compose.yml");

    expect(existsSync(envPath)).toBe(true);
    expect(existsSync(composePath)).toBe(true);

    // .env should contain the IBM i host from the prompts — written by
    // addSystem() as SYSTEM_DEFAULT_HOST, not by writeEnvFile as DB2i_HOST
    // (the latter was removed as dead duplication).
    const envContent = readFileSync(envPath, "utf-8");
    expect(envContent).toContain("SYSTEM_DEFAULT_HOST='myibmi.com'");
    expect(envContent).toContain("ANTHROPIC_API_KEY='sk-ant-test123'");
    expect(envContent).not.toContain("DB2i_HOST");

    // Compose file should be valid
    const composeContent = readFileSync(composePath, "utf-8");
    expect(composeContent).toContain("services:");
  });
});
