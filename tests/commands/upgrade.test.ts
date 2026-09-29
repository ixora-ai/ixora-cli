import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { CLI_NAME, DEFAULT_COMPOSE_PROJECT } from "../../src/lib/flavor.js";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SAMPLE_ENV, SAMPLE_SYSTEMS_YAML_SINGLE } from "../helpers/fixtures.js";

const tmpDir = mkdtempSync(join(tmpdir(), "ixora-upgrade-"));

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

const execaMock = vi.fn().mockResolvedValue({
  stdout: "",
  stderr: "",
  exitCode: 0,
});

vi.mock("execa", () => ({
  execa: (...args: unknown[]) => execaMock(...args),
}));

vi.mock("../../src/lib/registry.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/registry.js")
  >("../../src/lib/registry.js");
  return {
    ...actual,
    fetchImageTags: vi.fn().mockResolvedValue(["v0.0.11", "v0.0.10", "v0.0.9"]),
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

vi.mock("@inquirer/prompts", () => ({
  select: vi.fn().mockResolvedValue("v0.0.11"),
  input: vi.fn(),
  password: vi.fn(),
  confirm: vi.fn(),
}));

describe("upgrade command", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let ENV_FILE: string;
  let COMPOSE_FILE: string;

  // vitest's stdin is not a TTY, so the migration-notice prompt is skipped
  // (the unattended path). Tests that exercise the prompt fake a terminal.
  const stdinIsTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const fakeTerminal = () =>
    Object.defineProperty(process.stdin, "isTTY", {
      value: true,
      configurable: true,
      writable: true,
    });

  beforeEach(async () => {
    const constants = await import("../../src/lib/constants.js");
    ENV_FILE = constants.ENV_FILE;
    COMPOSE_FILE = constants.COMPOSE_FILE;
    consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    execaMock.mockReset().mockResolvedValue({
      stdout: "",
      stderr: "",
      exitCode: 0,
    });
    ensureRegistryAuthMock.mockClear();
    const { confirm } = await import("@inquirer/prompts");
    vi.mocked(confirm).mockReset();
    writeFileSync(ENV_FILE, SAMPLE_ENV);
    writeFileSync(
      join(tmpDir, "ixora-systems.yaml"),
      SAMPLE_SYSTEMS_YAML_SINGLE,
    );
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    if (stdinIsTTY) {
      Object.defineProperty(process.stdin, "isTTY", stdinIsTTY);
    } else {
      delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });

  it("upgrades successfully with interactive version select", async () => {
    const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
    await cmdUpgrade({ runtime: undefined });

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("Upgrade complete");

    const content = readFileSync(ENV_FILE, "utf-8");
    expect(content).toContain("IXORA_VERSION='v0.0.11'");
  });

  it("refuses a database on the default password before changing anything", async () => {
    writeFileSync(ENV_FILE, SAMPLE_ENV.replace(/^DB_PASS=.*\n/m, ""));
    const before = readFileSync(ENV_FILE, "utf-8");
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
    const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
    await expect(cmdUpgrade({ runtime: undefined, version: "v2.0.0" })).rejects.toThrow("process.exit(1)");
    exitSpy.mockRestore();

    expect(readFileSync(ENV_FILE, "utf-8")).toBe(before);
    expect(execaMock).not.toHaveBeenCalled();
    const errors = consoleErrorSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(errors).toContain("The stack's database uses the default password 'ai'");
  });

  it("pins version with explicit arg", async () => {
    const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
    await cmdUpgrade({ runtime: undefined, version: "v2.0.0" });

    const content = readFileSync(ENV_FILE, "utf-8");
    expect(content).toContain("IXORA_VERSION='v2.0.0'");

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("v2.0.0");
  });

  it("strips v prefix and normalizes version arg", async () => {
    const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
    await cmdUpgrade({ runtime: undefined, version: "0.0.10" });

    const content = readFileSync(ENV_FILE, "utf-8");
    expect(content).toContain("IXORA_VERSION='v0.0.10'");
  });

  it("imageVersion flag works as override", async () => {
    const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
    await cmdUpgrade({ runtime: undefined, imageVersion: "v2.0.0" });

    const content = readFileSync(ENV_FILE, "utf-8");
    expect(content).toContain("IXORA_VERSION='v2.0.0'");
  });

  it("persists --profile (stack shape) when specified", async () => {
    const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
    await cmdUpgrade({
      runtime: undefined,
      version: "v0.0.10",
      profile: "headless",
    });

    const content = readFileSync(ENV_FILE, "utf-8");
    expect(content).toContain("IXORA_PROFILE='headless'");
  });

  it("skips pull when --no-pull", async () => {
    const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
    await cmdUpgrade({ runtime: undefined, version: "v0.0.10", pull: false });

    const pullCalls = execaMock.mock.calls.filter((c: unknown[]) =>
      (c[1] as string[])?.includes("pull"),
    );
    expect(pullCalls).toHaveLength(0);
    // --no-pull means no registry contact at all — including the preflight.
    expect(ensureRegistryAuthMock).not.toHaveBeenCalled();
  });

  it("runs the registry preflight before touching the stack", async () => {
    const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
    await cmdUpgrade({ runtime: undefined, version: "v0.0.10" });

    expect(ensureRegistryAuthMock).toHaveBeenCalledTimes(1);
  });

  it("pulls BEFORE stopping services (auth failure must not down a healthy stack)", async () => {
    const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
    await cmdUpgrade({ runtime: undefined, version: "v0.0.10" });

    const argvOf = (c: unknown[]) => (c[1] as string[]) ?? [];
    const pullIndex = execaMock.mock.calls.findIndex((c: unknown[]) =>
      argvOf(c).includes("pull"),
    );
    const downIndex = execaMock.mock.calls.findIndex((c: unknown[]) =>
      argvOf(c).includes("down"),
    );
    expect(pullIndex).toBeGreaterThanOrEqual(0);
    expect(downIndex).toBeGreaterThanOrEqual(0);
    expect(pullIndex).toBeLessThan(downIndex);
  });

  it("prints the in-place migration notice and volume backup hint before stopping services", async () => {
    const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
    await cmdUpgrade({ runtime: undefined, version: "v0.0.10" });

    const logs = consoleSpy.mock.calls.map((c) => String(c[0]));
    const noticeIdx = logs.findIndex((l) =>
      l.includes("migrates the database schema in place"),
    );
    expect(noticeIdx).toBeGreaterThanOrEqual(0);
    // The backup command names the real volume and the detected runtime.
    const hint = logs.join("\n");
    expect(hint).toContain(
      `${CLI_NAME} stack stop && docker run --rm -v ${DEFAULT_COMPOSE_PROJECT}_pgdata:/from`,
    );
    expect(hint).toContain("tar czf");

    const downIdx = execaMock.mock.calls.findIndex((c: unknown[]) =>
      ((c[1] as string[]) ?? []).includes("down"),
    );
    expect(downIdx).toBeGreaterThanOrEqual(0);
    // Notice before the first compose `down`, so it is read while the stack
    // is still running. That nothing is written before the answer is covered
    // by the "migration notice prompt" tests below.
    expect(consoleSpy.mock.invocationCallOrder[noticeIdx]).toBeLessThan(
      execaMock.mock.invocationCallOrder[downIdx],
    );
  });

  describe("migration notice prompt", () => {
    const composeVerbs = () =>
      execaMock.mock.calls
        .map((c: unknown[]) => (c[1] as string[]) ?? [])
        .filter((argv) =>
          argv.some((a) => ["pull", "down", "up"].includes(a)),
        );

    it("answering no leaves .env, the compose file and the running stack untouched", async () => {
      fakeTerminal();
      const { confirm } = await import("@inquirer/prompts");
      vi.mocked(confirm).mockResolvedValueOnce(false);
      rmSync(COMPOSE_FILE, { force: true });

      const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
      await cmdUpgrade({ runtime: undefined, version: "v1.0.0" });

      expect(confirm).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Continue with the upgrade?" }),
      );
      // Byte-for-byte: no IXORA_VERSION re-pin, no IXORA_PREVIOUS_VERSION.
      expect(readFileSync(ENV_FILE, "utf-8")).toBe(SAMPLE_ENV);
      expect(existsSync(COMPOSE_FILE)).toBe(false);
      expect(composeVerbs()).toHaveLength(0);

      const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(output).toContain("Cancelled");
      expect(output).not.toContain("Upgrade complete");
    });

    it("Ctrl-C at the prompt cancels the same way", async () => {
      fakeTerminal();
      const { confirm } = await import("@inquirer/prompts");
      vi.mocked(confirm).mockRejectedValueOnce(
        Object.assign(new Error("User force closed the prompt"), {
          name: "ExitPromptError",
        }),
      );
      rmSync(COMPOSE_FILE, { force: true });

      const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
      await cmdUpgrade({ runtime: undefined, version: "v1.0.0" });

      expect(readFileSync(ENV_FILE, "utf-8")).toBe(SAMPLE_ENV);
      expect(existsSync(COMPOSE_FILE)).toBe(false);
      expect(composeVerbs()).toHaveLength(0);
    });

    it("answering yes carries on with the upgrade", async () => {
      fakeTerminal();
      const { confirm } = await import("@inquirer/prompts");
      vi.mocked(confirm).mockResolvedValueOnce(true);

      const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
      await cmdUpgrade({ runtime: undefined, version: "v1.0.0" });

      expect(confirm).toHaveBeenCalledTimes(1);
      const content = readFileSync(ENV_FILE, "utf-8");
      expect(content).toContain("IXORA_VERSION='v1.0.0'");
      expect(content).toContain("IXORA_PREVIOUS_VERSION='latest'");
      expect(composeVerbs().length).toBeGreaterThan(0);
    });

    it("without a terminal it does not prompt (unattended upgrades keep working)", async () => {
      const { confirm } = await import("@inquirer/prompts");

      const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
      await cmdUpgrade({ runtime: undefined, version: "v1.0.0" });

      expect(confirm).not.toHaveBeenCalled();
      expect(readFileSync(ENV_FILE, "utf-8")).toContain(
        "IXORA_VERSION='v1.0.0'",
      );
    });
  });

  it("waits the longer upgrade health timeout (first boot may migrate the schema)", async () => {
    const healthMod = await import("../../src/lib/health.js");
    const { UPGRADE_HEALTH_TIMEOUT, HEALTH_TIMEOUT } = await import(
      "../../src/lib/constants.js"
    );
    const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
    await cmdUpgrade({ runtime: undefined, version: "v0.0.10" });

    expect(UPGRADE_HEALTH_TIMEOUT).toBeGreaterThan(HEALTH_TIMEOUT);
    expect(healthMod.waitForHealthy).toHaveBeenLastCalledWith(
      "docker compose",
      { timeout: UPGRADE_HEALTH_TIMEOUT },
    );
  });

  it("a failed pull rolls back the version and never stops the stack", async () => {
    execaMock.mockImplementation((...args: unknown[]) => {
      const argv = (args[1] as string[]) ?? [];
      if (argv.includes("pull")) {
        return Promise.reject(
          Object.assign(new Error("pull denied"), { exitCode: 1 }),
        );
      }
      return Promise.resolve({ stdout: "", stderr: "", exitCode: 0 });
    });
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(((code?: number) => {
        throw new Error(`process.exit(${code})`);
      }) as never);

    try {
      const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
      await expect(
        cmdUpgrade({ runtime: undefined, version: "v9.9.9" }),
      ).rejects.toThrow("process.exit(1)");

      // Version rolled back to the pre-upgrade value from SAMPLE_ENV.
      const content = readFileSync(ENV_FILE, "utf-8");
      expect(content).not.toContain("IXORA_VERSION='v9.9.9'");

      // The running stack was never stopped.
      const downCalls = execaMock.mock.calls.filter((c: unknown[]) =>
        ((c[1] as string[]) ?? []).includes("down"),
      );
      expect(downCalls).toHaveLength(0);
    } finally {
      exitSpy.mockRestore();
    }
  });

  describe("registry auth error classification", () => {
    let exitSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      exitSpy = vi
        .spyOn(process, "exit")
        .mockImplementation(((code?: number) => {
          throw new Error(`process.exit(${code})`);
        }) as never);
    });

    afterEach(() => {
      exitSpy.mockRestore();
    });

    it("dies with the registry-token message when no token is stored", async () => {
      const { fetchImageTags, RegistryAuthError } = await import(
        "../../src/lib/registry.js"
      );
      vi.mocked(fetchImageTags).mockRejectedValueOnce(
        new RegistryAuthError(403),
      );

      const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
      await expect(cmdUpgrade({ runtime: undefined })).rejects.toThrow(
        "process.exit(1)",
      );

      const errOutput = consoleErrorSpy.mock.calls
        .map((c) => String(c[0]))
        .join("\n");
      expect(errOutput).toContain("The Ixora images are private");
      expect(errOutput).toContain("Register it first");
    });

    it("dies with the registry-denied message when a stored token is rejected", async () => {
      ensureRegistryAuthMock.mockResolvedValueOnce("expired-token");
      const { fetchImageTags, RegistryAuthError } = await import(
        "../../src/lib/registry.js"
      );
      vi.mocked(fetchImageTags).mockRejectedValueOnce(
        new RegistryAuthError(403),
      );

      const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
      await expect(cmdUpgrade({ runtime: undefined })).rejects.toThrow(
        "process.exit(1)",
      );

      const errOutput = consoleErrorSpy.mock.calls
        .map((c) => String(c[0]))
        .join("\n");
      expect(errOutput).toContain("Registry denied access");
      expect(errOutput).toContain("registry token may have expired");
    });

    it("with --no-pull, skips the registry messages and dies asking for an explicit version", async () => {
      const { fetchImageTags, RegistryAuthError } = await import(
        "../../src/lib/registry.js"
      );
      vi.mocked(fetchImageTags).mockRejectedValueOnce(
        new RegistryAuthError(403),
      );

      const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
      await expect(
        cmdUpgrade({ runtime: undefined, pull: false }),
      ).rejects.toThrow("process.exit(1)");

      // --no-pull means no registry contact at all -- including the preflight.
      expect(ensureRegistryAuthMock).not.toHaveBeenCalled();

      const errOutput = consoleErrorSpy.mock.calls
        .map((c) => String(c[0]))
        .join("\n");
      expect(errOutput).not.toContain("images are private");
      expect(errOutput).not.toContain("Registry denied access");
      expect(errOutput).toContain(`Specify a version: ${CLI_NAME} stack upgrade`);

      const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(output).toContain("Could not fetch available versions");
    });
  });

  describe("pack changes", () => {
    const manifestPack = (
      id: string,
      version: string,
      componentIds: [string, string][],
    ) => ({
      id,
      name: id,
      version,
      description: "",
      depends_on: [],
      gated_by: null,
      components: componentIds.map(([kind, cid]) => ({
        id: cid,
        kind,
        label: cid,
        description: "",
        needs: [],
        gated_by: null,
      })),
    });

    const oldManifest = {
      version: 2,
      packs: [manifestPack("ibmi-core", "aaa", [["agents", "ibmi-agent"]])],
    };
    const newManifest = {
      version: 2,
      packs: [
        manifestPack("ibmi-core", "bbb", [
          ["agents", "ibmi-agent"],
          ["agents", "db2-tuning"],
        ]),
        manifestPack("text2sql", "ccc", [["agents", "t2s-agent"]]),
      ],
    };

    // The image manifest is read via `<runtime> run --rm --entrypoint cat`.
    const returnNewManifestFromCat = () => {
      execaMock.mockImplementation(async (_bin: string, args: string[]) => {
        if (
          Array.isArray(args) &&
          args.includes("--entrypoint") &&
          args.includes("cat")
        ) {
          return {
            stdout: JSON.stringify(newManifest),
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      });
    };

    it("prints a changelog of changed and new packs after upgrade", async () => {
      const { MANIFEST_CACHE } = await import("../../src/lib/manifest.js");
      writeFileSync(MANIFEST_CACHE, JSON.stringify(oldManifest));
      returnNewManifestFromCat();

      const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
      await cmdUpgrade({ version: "v2.0.0" });

      const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(output).toContain("Pack changes:");
      expect(output).toContain("changed"); // ibmi-core roster changed
      expect(output).toContain("db2-tuning"); // added component
      expect(output).toContain("text2sql"); // brand-new pack
      expect(output).toContain("NEW");
    });

    it("does not prompt to enable new packs when non-interactive", async () => {
      const { MANIFEST_CACHE } = await import("../../src/lib/manifest.js");
      writeFileSync(MANIFEST_CACHE, JSON.stringify(oldManifest));
      returnNewManifestFromCat();
      const { confirm } = await import("@inquirer/prompts");

      const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
      await cmdUpgrade({ version: "v2.0.0" });

      // stdin.isTTY is falsy under vitest → offer path is skipped entirely.
      expect(confirm).not.toHaveBeenCalled();
    });
  });

  describe("rollback behavior", () => {
    it("writes IXORA_PREVIOUS_VERSION before upgrade", async () => {
      const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
      await cmdUpgrade({ version: "v1.0.0" });

      const content = readFileSync(ENV_FILE, "utf-8");
      expect(content).toContain("IXORA_PREVIOUS_VERSION='latest'");
      expect(content).toContain("IXORA_VERSION='v1.0.0'");
    });

    it("reverts IXORA_VERSION when pull fails", async () => {
      execaMock.mockImplementation(
        async (_bin: string, args: string[]) => {
          if (args.includes("pull")) {
            const err = new Error("pull failed") as Error & {
              exitCode: number;
            };
            err.exitCode = 1;
            throw err;
          }
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      );

      const exitSpy = vi
        .spyOn(process, "exit")
        .mockImplementation((() => {
          throw new Error("EXIT");
        }) as never);

      const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
      try {
        await cmdUpgrade({ version: "v1.0.0" });
      } catch {
        // Expected -- process.exit mock throws
      }

      const content = readFileSync(ENV_FILE, "utf-8");
      expect(content).toContain("IXORA_VERSION='latest'");
      expect(content).toContain("IXORA_PREVIOUS_VERSION='latest'");
      expect(exitSpy).toHaveBeenCalledWith(1);

      exitSpy.mockRestore();
    });

    it("reverts IXORA_VERSION when compose up fails", async () => {
      execaMock.mockImplementation(
        async (_bin: string, args: string[]) => {
          if (args.includes("up")) {
            const err = new Error("up failed") as Error & {
              exitCode: number;
            };
            err.exitCode = 1;
            throw err;
          }
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      );

      const exitSpy = vi
        .spyOn(process, "exit")
        .mockImplementation((() => {
          throw new Error("EXIT");
        }) as never);

      const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
      try {
        await cmdUpgrade({ version: "v1.0.0" });
      } catch {
        // Expected -- process.exit mock throws
      }

      const content = readFileSync(ENV_FILE, "utf-8");
      expect(content).toContain("IXORA_VERSION='latest'");

      exitSpy.mockRestore();
    });

    it("reverts IXORA_VERSION when health check fails", async () => {
      const healthMod = await import("../../src/lib/health.js");
      vi.mocked(healthMod.waitForHealthy).mockResolvedValueOnce(false);

      const exitSpy = vi
        .spyOn(process, "exit")
        .mockImplementation((() => {
          throw new Error("EXIT");
        }) as never);

      const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
      try {
        await cmdUpgrade({ version: "v1.0.0" });
      } catch {
        // Expected -- process.exit mock throws
      }

      const content = readFileSync(ENV_FILE, "utf-8");
      expect(content).toContain("IXORA_VERSION='latest'");
      expect(exitSpy).toHaveBeenCalledWith(1);

      exitSpy.mockRestore();
    });

    describe("forward-migrated hint after a failed health wait", () => {
      const withPreviousVersion = (version: string) =>
        writeFileSync(
          ENV_FILE,
          SAMPLE_ENV.replace("IXORA_VERSION='latest'", `IXORA_VERSION='${version}'`),
        );

      async function failHealthWait(version: string): Promise<string> {
        const healthMod = await import("../../src/lib/health.js");
        vi.mocked(healthMod.waitForHealthy).mockResolvedValueOnce(false);
        const exitSpy = vi
          .spyOn(process, "exit")
          .mockImplementation((() => {
            throw new Error("EXIT");
          }) as never);
        try {
          const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
          try {
            await cmdUpgrade({ version });
          } catch {
            // Expected -- process.exit mock throws
          }
          expect(exitSpy).toHaveBeenCalledWith(1);
        } finally {
          exitSpy.mockRestore();
        }
        return [...consoleSpy.mock.calls, ...consoleErrorSpy.mock.calls]
          .map((c) => String(c[0]))
          .join("\n");
      }

      it("names the volume and the per-instance schema revert when a 2.x image fails to reach 3.0", async () => {
        withPreviousVersion("v0.0.42");
        const output = await failHealthWait("v1.0.0");

        // The rollback only re-pins the tag; the volume may already carry the
        // 3.0 schema, so the message must name it and both ways back.
        expect(output).toContain(
          `${DEFAULT_COMPOSE_PROJECT}_pgdata volume may already be on v1.0.0's database schema`,
        );
        expect(output).toContain(
          `restore your pre-upgrade backup of ${DEFAULT_COMPOSE_PROJECT}_pgdata`,
        );
        expect(output).toContain(
          "ixora databases migrate agentos-db --target-version 2.5.6",
        );
        // One AgentOS reverts one `ai_<id>` database.
        expect(output).toContain("once per stack instance");
        expect(output).toContain("-i <id>");
        expect(output).toContain(`${CLI_NAME} stack logs`);
        expect(readFileSync(ENV_FILE, "utf-8")).toContain(
          "IXORA_VERSION='v0.0.42'",
        );
      });

      it.each([
        ["v0.0.43", "v0.0.44"],
        ["v1.0.0", "v1.0.1"],
      ])(
        "does not tell a stack already on 3.0 (%s -> %s) to revert to the pre-3.0 schema",
        async (previous, target) => {
          withPreviousVersion(previous);
          const output = await failHealthWait(target);

          expect(output).toContain("Services did not become healthy");
          expect(output).toContain(`${CLI_NAME} stack logs`);
          expect(output).not.toContain("--target-version 2.5.6");
          expect(output).not.toContain("may already be on");
          expect(readFileSync(ENV_FILE, "utf-8")).toContain(
            `IXORA_VERSION='${previous}'`,
          );
        },
      );

      it("does not print the schema revert when the previous tag cannot be placed (latest)", async () => {
        const output = await failHealthWait("v1.0.0"); // SAMPLE_ENV pins `latest`

        expect(output).toContain("Services did not become healthy");
        expect(output).not.toContain("--target-version 2.5.6");
      });
    });

    it("reverts IXORA_VERSION when the down step fails and exits", async () => {
      execaMock.mockImplementation(async (_bin: string, args: string[]) => {
        if (args.includes("down")) {
          const err = new Error("down failed") as Error & {
            exitCode: number;
          };
          err.exitCode = 1;
          throw err;
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      });

      const exitSpy = vi
        .spyOn(process, "exit")
        .mockImplementation((() => {
          throw new Error("EXIT");
        }) as never);

      const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
      try {
        await cmdUpgrade({ version: "v1.0.0" });
      } catch {
        // Expected -- process.exit mock throws
      }

      const content = readFileSync(ENV_FILE, "utf-8");
      expect(content).toContain("IXORA_VERSION='latest'");
      expect(exitSpy).toHaveBeenCalledWith(1);

      const output = [...consoleSpy.mock.calls, ...consoleErrorSpy.mock.calls]
        .map((c) => String(c[0]))
        .join("\n");
      expect(output.toLowerCase()).toContain("rolled back");

      exitSpy.mockRestore();
    });

    it("successful upgrade keeps new version after health check", async () => {
      const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
      await cmdUpgrade({ version: "v2.0.0" });

      const content = readFileSync(ENV_FILE, "utf-8");
      expect(content).toContain("IXORA_VERSION='v2.0.0'");
      expect(content).toContain("IXORA_PREVIOUS_VERSION='latest'");
    });
  });
});
