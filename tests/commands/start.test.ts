import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DEFAULT_API_PORT, DEFAULT_UI_PORT } from "../../src/lib/flavor.js";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  SAMPLE_ENV,
  SAMPLE_SYSTEMS_YAML,
  SAMPLE_SYSTEMS_YAML_SINGLE,
} from "../helpers/fixtures.js";

const tmpDir = mkdtempSync(join(tmpdir(), "ixora-start-"));
// A 1.x CLI refuses `latest` (the preview image); pin a tag it runs.
const V1_ENV = SAMPLE_ENV.replace("IXORA_VERSION='latest'", "IXORA_VERSION='v1.0.0'");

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

// Only the wait is mocked; dieUnhealthy is real so the tests below see the
// actual stderr line and exit code the command produces.
vi.mock("../../src/lib/health.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/health.js")
  >("../../src/lib/health.js");
  return { ...actual, waitForHealthy: vi.fn().mockResolvedValue(true) };
});

vi.mock("execa", () => ({
  execa: vi.fn().mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 }),
}));

describe("start command", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let ENV_FILE: string;
  let COMPOSE_FILE: string;

  beforeEach(async () => {
    const constants = await import("../../src/lib/constants.js");
    ENV_FILE = constants.ENV_FILE;
    COMPOSE_FILE = constants.COMPOSE_FILE;
    consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  it("requires installation", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit");
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { cmdStart } = await import("../../src/commands/start.js");

    await expect(cmdStart({ runtime: undefined })).rejects.toThrow(
      "process.exit",
    );
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("not installed"),
    );

    exitSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("writes compose file and starts services", async () => {
    writeFileSync(ENV_FILE, V1_ENV);
    writeFileSync(
      join(tmpDir, "ixora-systems.yaml"),
      SAMPLE_SYSTEMS_YAML_SINGLE,
    );

    const { cmdStart } = await import("../../src/commands/start.js");
    await cmdStart({ runtime: undefined });

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("ixora is running");
    expect(output).toContain(`http://localhost:${DEFAULT_UI_PORT}`);
    expect(output).toContain(`http://localhost:${DEFAULT_API_PORT}`);
  });

  it("waits only on the named api service when starting a single service", async () => {
    writeFileSync(ENV_FILE, V1_ENV);
    writeFileSync(
      join(tmpDir, "ixora-systems.yaml"),
      SAMPLE_SYSTEMS_YAML_SINGLE,
    );
    const { waitForHealthy } = await import("../../src/lib/health.js");
    const { cmdStart } = await import("../../src/commands/start.js");

    vi.mocked(waitForHealthy).mockClear();
    await cmdStart({ runtime: undefined }, "api-default");
    expect(waitForHealthy).toHaveBeenCalledWith("docker compose", {
      service: "api-default",
    });

    // The wait sees stopped containers too, so judging "the first api" after
    // starting mcp-<id> would fail a container this command never touched.
    vi.mocked(waitForHealthy).mockClear();
    await cmdStart({ runtime: undefined }, "mcp-default");
    expect(waitForHealthy).not.toHaveBeenCalled();
  });

  it("exits 2 with an error instead of the running banner when the stack does not become healthy", async () => {
    writeFileSync(ENV_FILE, V1_ENV);
    writeFileSync(
      join(tmpDir, "ixora-systems.yaml"),
      SAMPLE_SYSTEMS_YAML_SINGLE,
    );
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(((code?: number) => {
        throw new Error(`process.exit(${code})`);
      }) as never);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { waitForHealthy } = await import("../../src/lib/health.js");
    const { cmdStart } = await import("../../src/commands/start.js");

    vi.mocked(waitForHealthy).mockResolvedValueOnce(false);
    await expect(cmdStart({ runtime: undefined })).rejects.toThrow(
      "process.exit(2)",
    );
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("Error:"));
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("did not become healthy"),
    );
    let output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).not.toContain("ixora is running");

    // `start <api-service>` waits on that service and must not claim it
    // started either.
    consoleSpy.mockClear();
    vi.mocked(waitForHealthy).mockResolvedValueOnce(false);
    await expect(
      cmdStart({ runtime: undefined }, "api-default"),
    ).rejects.toThrow("process.exit(2)");
    output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).not.toContain("Started api-default");

    exitSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("persists the detected runtime", async () => {
    writeFileSync(ENV_FILE, V1_ENV);
    writeFileSync(
      join(tmpDir, "ixora-systems.yaml"),
      SAMPLE_SYSTEMS_YAML_SINGLE,
    );

    const { cmdStart } = await import("../../src/commands/start.js");
    await cmdStart({ runtime: undefined });

    const { persistRuntime } = await import("../../src/lib/platform.js");
    expect(persistRuntime).toHaveBeenCalledWith("docker compose");
  });

  it("shows multi-instance info when multiple instances configured", async () => {
    writeFileSync(
      ENV_FILE,
      V1_ENV +
        "SYSTEM_DEV_HOST='dev.ibmi.com'\nSYSTEM_PROD_HOST='prod.ibmi.com'\n",
    );
    writeFileSync(join(tmpDir, "ixora-systems.yaml"), SAMPLE_SYSTEMS_YAML);

    const { cmdStart } = await import("../../src/commands/start.js");
    await cmdStart({ runtime: undefined });

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("ixora is running");
    expect(output).toContain("Instances:");
    // The UI signs in to any instance, not only the first.
    expect(output).toContain("ixora ui -i <id>");
    expect(output).not.toContain("first instance");
  });
});
