import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SAMPLE_ENV } from "../helpers/fixtures.js";

const tmpDir = mkdtempSync(join(tmpdir(), "ixora-status-"));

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
  platformComposeEnv: vi.fn().mockReturnValue({}),
  getComposeParts: vi.fn().mockReturnValue(["docker", ["compose"]]),
  getRuntimeBin: vi.fn().mockReturnValue("docker"),
}));

vi.mock("execa", () => ({
  execa: vi.fn().mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 }),
}));

describe("status command", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  it("shows profile, version, and config dir", async () => {
    writeFileSync(join(tmpDir, ".env"), SAMPLE_ENV);
    writeFileSync(join(tmpDir, "docker-compose.yml"), "services: {}");

    const { cmdStatus } = await import("../../src/commands/status.js");
    await cmdStatus({ runtime: undefined });

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("full");
    expect(output).toContain("latest");
    expect(output).toContain(tmpDir);
  });

  it("requires compose file", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit");
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // Remove compose file if exists
    const { existsSync, unlinkSync } = await import("node:fs");
    const composeFile = join(tmpDir, "docker-compose.yml");
    if (existsSync(composeFile)) unlinkSync(composeFile);

    const { cmdStatus } = await import("../../src/commands/status.js");
    await expect(cmdStatus({ runtime: undefined })).rejects.toThrow(
      "process.exit",
    );

    exitSpy.mockRestore();
    errSpy.mockRestore();
  });
});

describe("warnOnTokenExpiry (via cmdStatus)", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    writeFileSync(join(tmpDir, "docker-compose.yml"), "services: {}");
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  function envWithExpiry(rawExpires: string): string {
    return `${SAMPLE_ENV}GHCR_TOKEN_EXPIRES='${rawExpires}'\n`;
  }

  function daysFromNow(days: number): string {
    return new Date(Date.now() + days * 86_400_000).toISOString();
  }

  it("prints no warning when GHCR_TOKEN_EXPIRES is unset", async () => {
    writeFileSync(join(tmpDir, ".env"), SAMPLE_ENV);

    const { cmdStatus } = await import("../../src/commands/status.js");
    await cmdStatus({ runtime: undefined });

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).not.toContain("Preview registry token");
  });

  it("prints no warning and does not crash on an unparseable date", async () => {
    writeFileSync(join(tmpDir, ".env"), envWithExpiry("not-a-date"));

    const { cmdStatus } = await import("../../src/commands/status.js");
    await expect(cmdStatus({ runtime: undefined })).resolves.not.toThrow();

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).not.toContain("Preview registry token");
  });

  it("warns that the token expired when the expiry is in the past", async () => {
    writeFileSync(join(tmpDir, ".env"), envWithExpiry(daysFromNow(-5)));

    const { cmdStatus } = await import("../../src/commands/status.js");
    await cmdStatus({ runtime: undefined });

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("Preview registry token expired on");
    expect(output).toContain("image pulls will fail");
  });

  it("warns with the day count when expiry is 5 days out", async () => {
    // +12h buffer so test execution time can't tip the floor()'d day count
    // from 5 down to 4.
    const expires = new Date(
      Date.now() + 5 * 86_400_000 + 12 * 3_600_000,
    ).toISOString();
    writeFileSync(join(tmpDir, ".env"), envWithExpiry(expires));

    const { cmdStatus } = await import("../../src/commands/status.js");
    await cmdStatus({ runtime: undefined });

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("Preview registry token expires in 5 day(s)");
  });

  it("prints no warning when expiry is 60 days out", async () => {
    writeFileSync(join(tmpDir, ".env"), envWithExpiry(daysFromNow(60)));

    const { cmdStatus } = await import("../../src/commands/status.js");
    await cmdStatus({ runtime: undefined });

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).not.toContain("Preview registry token");
  });
});
