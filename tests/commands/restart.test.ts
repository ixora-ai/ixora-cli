import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DEFAULT_API_PORT, DEFAULT_COMPOSE_PROJECT } from "../../src/lib/flavor.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SAMPLE_SYSTEMS_YAML_SINGLE } from "../helpers/fixtures.js";

const tmpDir = mkdtempSync(join(tmpdir(), "ixora-restart-"));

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

describe("restart command", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    writeFileSync(
      join(tmpDir, ".env"),
      "DB2i_HOST='test'\nIXORA_VERSION='v1.0.0'\nDB_PASS='s3cr3t'\nSYSTEM_DEFAULT_HOST='test'\nSYSTEM_DEFAULT_USER='user'\nSYSTEM_DEFAULT_PASS='pass'\n",
    );
    writeFileSync(
      join(tmpDir, "ixora-systems.yaml"),
      SAMPLE_SYSTEMS_YAML_SINGLE,
    );
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  it("restarts all services", async () => {
    const { cmdRestart } = await import("../../src/commands/restart.js");
    await cmdRestart({ runtime: undefined });

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("ixora is running!");
    expect(output).toContain(`http://localhost:${DEFAULT_API_PORT}/mcp`);
  });

  it("exits 2 with an error instead of the running banner when the stack does not become healthy", async () => {
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(((code?: number) => {
        throw new Error(`process.exit(${code})`);
      }) as never);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { waitForHealthy } = await import("../../src/lib/health.js");
    const { cmdRestart } = await import("../../src/commands/restart.js");

    vi.mocked(waitForHealthy).mockResolvedValueOnce(false);
    await expect(cmdRestart({ runtime: undefined })).rejects.toThrow(
      "process.exit(2)",
    );
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("Error:"));
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("did not become healthy"),
    );
    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).not.toContain("ixora is running");

    exitSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("restarts a specific service", async () => {
    const { cmdRestart } = await import("../../src/commands/restart.js");
    await cmdRestart({ runtime: undefined }, "api");

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("Restarted api");
  });

  it("resolves container names to service names", async () => {
    const { cmdRestart } = await import("../../src/commands/restart.js");
    await cmdRestart({ runtime: undefined }, `${DEFAULT_COMPOSE_PROJECT}-api-1`);

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("Restarted api");
  });
});
