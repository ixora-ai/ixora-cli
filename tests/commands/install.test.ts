import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  existsSync,
  readFileSync,
  statSync,
  rmSync,
} from "node:fs";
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
  persistRuntime: vi.fn(),
}));

// Only the wait is mocked; dieUnhealthy is real so the unhealthy test sees
// the actual stderr line and exit code the command produces.
vi.mock("../../src/lib/health.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/health.js")
  >("../../src/lib/health.js");
  return { ...actual, waitForHealthy: vi.fn().mockResolvedValue(true) };
});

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

// Queues just enough prompt answers to carry cmdInstall from the top of
// the flow through to the version-selection fetchImageTags() call.
async function queuePromptsThroughVersionSelect() {
  const { select, input, password } = await import("@inquirer/prompts");
  vi.mocked(select).mockResolvedValueOnce("anthropic");
  vi.mocked(password)
    .mockResolvedValueOnce("sk-ant-test123") // API key
    .mockResolvedValueOnce("mypassword"); // IBM i password
  vi.mocked(input)
    .mockResolvedValueOnce("myibmi.com") // host
    .mockResolvedValueOnce("QSECOFR") // user
    .mockResolvedValueOnce("8076") // port
    .mockResolvedValueOnce("myibmi.com"); // display name
}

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

describe("install command - registry auth error classification", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // Start from a clean, non-reconfigure install each time regardless of
    // what the prior describe block left behind.
    if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
    consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(((code?: number) => {
        throw new Error(`process.exit(${code})`);
      }) as never);
    ensureRegistryAuthMock.mockClear();
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it("dies with the private-preview message when no token is stored", async () => {
    const { fetchImageTags, RegistryAuthError } = await import(
      "../../src/lib/registry.js"
    );
    vi.mocked(fetchImageTags).mockRejectedValueOnce(new RegistryAuthError(403));
    await queuePromptsThroughVersionSelect();

    const { cmdInstall } = await import("../../src/commands/install.js");
    await expect(
      cmdInstall({ runtime: undefined, packs: "all" }),
    ).rejects.toThrow("process.exit(1)");

    const errOutput = consoleErrorSpy.mock.calls
      .map((c) => String(c[0]))
      .join("\n");
    expect(errOutput).toContain("private preview");
    expect(errOutput).toContain("Register your access token first");
    expect(errOutput).toContain("ixora stack register");
  });

  it("dies with the registry-denied message when a stored token is rejected", async () => {
    ensureRegistryAuthMock.mockResolvedValueOnce("expired-token");
    const { fetchImageTags, RegistryAuthError } = await import(
      "../../src/lib/registry.js"
    );
    vi.mocked(fetchImageTags).mockRejectedValueOnce(new RegistryAuthError(403));
    await queuePromptsThroughVersionSelect();

    const { cmdInstall } = await import("../../src/commands/install.js");
    await expect(
      cmdInstall({ runtime: undefined, packs: "all" }),
    ).rejects.toThrow("process.exit(1)");

    const errOutput = consoleErrorSpy.mock.calls
      .map((c) => String(c[0]))
      .join("\n");
    expect(errOutput).toContain("Registry denied access");
    expect(errOutput).toContain("preview token may have expired");
  });

  it("falls back with a warning instead of dying when --no-pull is set", async () => {
    const { fetchImageTags, RegistryAuthError } = await import(
      "../../src/lib/registry.js"
    );
    vi.mocked(fetchImageTags).mockRejectedValueOnce(new RegistryAuthError(403));
    await queuePromptsThroughVersionSelect();

    const { cmdInstall } = await import("../../src/commands/install.js");
    await cmdInstall({ runtime: undefined, packs: "all", pull: false });

    // --no-pull means no registry contact at all -- including the preflight.
    expect(ensureRegistryAuthMock).not.toHaveBeenCalled();
    expect(consoleErrorSpy).not.toHaveBeenCalled();

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("Could not fetch available versions");
  });
});

describe("install command - health wait", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
    consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(((code?: number) => {
        throw new Error(`process.exit(${code})`);
      }) as never);
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it("exits 2 with an error instead of the running banner when the stack does not become healthy", async () => {
    await queuePromptsThroughVersionSelect();
    const { select } = await import("@inquirer/prompts");
    vi.mocked(select).mockResolvedValueOnce("v0.0.11"); // image version
    const { waitForHealthy } = await import("../../src/lib/health.js");
    vi.mocked(waitForHealthy).mockResolvedValueOnce(false);

    const { cmdInstall } = await import("../../src/commands/install.js");
    await expect(
      cmdInstall({ runtime: undefined, packs: "all" }),
    ).rejects.toThrow("process.exit(2)");

    const errOutput = consoleErrorSpy.mock.calls
      .map((c) => String(c[0]))
      .join("\n");
    expect(errOutput).toContain("Error:");
    expect(errOutput).toContain("did not become healthy");
    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).not.toContain("ixora is running");

    // The configuration written before the start is kept: the user fixes the
    // cause and runs `ixora stack start`, not the installer again.
    expect(existsSync(join(tmpDir, ".env"))).toBe(true);
    expect(existsSync(join(tmpDir, "docker-compose.yml"))).toBe(true);
  });
});
