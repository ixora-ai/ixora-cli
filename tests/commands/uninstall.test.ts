import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tmpDir = mkdtempSync(join(tmpdir(), "ixora-uninstall-"));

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

vi.mock("execa", () => ({
  execa: vi.fn().mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 }),
}));

vi.mock("@inquirer/prompts", () => ({
  confirm: vi.fn().mockResolvedValue(true),
  select: vi.fn(),
  input: vi.fn(),
  password: vi.fn(),
}));

const keyringDeleteMock = vi.fn();
vi.mock("../../src/lib/secrets.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/secrets.js")
  >("../../src/lib/secrets.js");
  return {
    ...actual,
    keyringDelete: (...args: unknown[]) => keyringDeleteMock(...args),
  };
});

const hasGhcrCredentialMock = vi.fn().mockReturnValue(false);
vi.mock("../../src/lib/ghcr.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/ghcr.js")>(
    "../../src/lib/ghcr.js",
  );
  return {
    ...actual,
    hasGhcrCredential: () => hasGhcrCredentialMock(),
  };
});

describe("uninstall command", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // A prior --purge test may have rmSync'd IXORA_DIR (== tmpDir); recreate
    // it so later tests can still write into it.
    mkdirSync(tmpDir, { recursive: true });
    consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    keyringDeleteMock.mockReset();
    hasGhcrCredentialMock.mockReset().mockReturnValue(false);
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  it("uninstalls with confirmation", async () => {
    writeFileSync(join(tmpDir, "docker-compose.yml"), "services: {}");
    writeFileSync(join(tmpDir, ".env"), "IXORA_PROFILE='full'\n");

    const { cmdUninstall } = await import("../../src/commands/uninstall.js");
    await cmdUninstall({ runtime: undefined });

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("uninstalled");
  });

  it("cancels when user declines", async () => {
    const { confirm } = await import("@inquirer/prompts");
    (confirm as any).mockResolvedValueOnce(false);

    writeFileSync(join(tmpDir, "docker-compose.yml"), "services: {}");

    const { cmdUninstall } = await import("../../src/commands/uninstall.js");
    await cmdUninstall({ runtime: undefined });

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("Cancelled");
  });

  it("--purge removes the stored GHCR token from the keyring", async () => {
    writeFileSync(join(tmpDir, "docker-compose.yml"), "services: {}");
    writeFileSync(join(tmpDir, ".env"), "IXORA_PROFILE='full'\n");

    const { cmdUninstall } = await import("../../src/commands/uninstall.js");
    await cmdUninstall({ runtime: undefined, purge: true });

    expect(keyringDeleteMock).toHaveBeenCalledWith("GHCR_TOKEN");
  });

  it("--purge deletes every keyring entry .env refers to, and only those", async () => {
    writeFileSync(join(tmpDir, "docker-compose.yml"), "services: {}");
    writeFileSync(
      join(tmpDir, ".env"),
      [
        "GHCR_TOKEN='ref+keyring://GHCR_TOKEN'",
        "SYSTEM_DEFAULT_PASS='ref+keyring://SYSTEM_DEFAULT_PASS'",
        "OPENAI_API_KEY='ref+keyring://OPENAI_API_KEY'",
        "VAULT_TOKEN='ref+cmd://op read op://vault/item'",
        "ANTHROPIC_API_KEY='sk-ant-plain'",
        "",
      ].join("\n"),
    );

    const { cmdUninstall } = await import("../../src/commands/uninstall.js");
    await cmdUninstall({ runtime: undefined, purge: true });

    const deleted = keyringDeleteMock.mock.calls.map((c) => c[0]);
    expect(deleted).toEqual(
      expect.arrayContaining(["GHCR_TOKEN", "SYSTEM_DEFAULT_PASS", "OPENAI_API_KEY"]),
    );
    expect(deleted).not.toContain("VAULT_TOKEN");
    expect(deleted).not.toContain("ANTHROPIC_API_KEY");
    expect(existsSync(tmpDir)).toBe(false);
  });

  it("without --purge, leaves the keyring alone", async () => {
    writeFileSync(join(tmpDir, "docker-compose.yml"), "services: {}");
    writeFileSync(
      join(tmpDir, ".env"),
      "SYSTEM_DEFAULT_PASS='ref+keyring://SYSTEM_DEFAULT_PASS'\n",
    );

    const { cmdUninstall } = await import("../../src/commands/uninstall.js");
    await cmdUninstall({ runtime: undefined });

    expect(keyringDeleteMock).not.toHaveBeenCalled();
  });

  it("--purge prints the engine-login hint when a ghcr.io credential remains", async () => {
    hasGhcrCredentialMock.mockReturnValue(true);
    writeFileSync(join(tmpDir, "docker-compose.yml"), "services: {}");
    writeFileSync(join(tmpDir, ".env"), "IXORA_PROFILE='full'\n");

    const { cmdUninstall } = await import("../../src/commands/uninstall.js");
    await cmdUninstall({ runtime: undefined, purge: true });

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain(
      "Container-engine login for ghcr.io was left in place",
    );
  });

  it("--purge omits the engine-login hint when no ghcr.io credential remains", async () => {
    hasGhcrCredentialMock.mockReturnValue(false);
    writeFileSync(join(tmpDir, "docker-compose.yml"), "services: {}");
    writeFileSync(join(tmpDir, ".env"), "IXORA_PROFILE='full'\n");

    const { cmdUninstall } = await import("../../src/commands/uninstall.js");
    await cmdUninstall({ runtime: undefined, purge: true });

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).not.toContain(
      "Container-engine login for ghcr.io was left in place",
    );
  });
});
