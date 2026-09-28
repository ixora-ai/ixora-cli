import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { CLI_NAME } from "../../src/lib/flavor.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SAMPLE_ENV, SAMPLE_SYSTEMS_YAML_SINGLE } from "../helpers/fixtures.js";

// The stack commands under a 1.x CLI: every command that (re)starts
// containers refuses an install pinned to another major's images, and the
// version pickers offer only the CLI's major.

const tmpDir = mkdtempSync(join(tmpdir(), "ixora-version-gate-"));

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/constants.js")
  >("../../src/lib/constants.js");
  return {
    ...actual,
    SCRIPT_VERSION: "1.0.0",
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

vi.mock("../../src/lib/health.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/health.js")
  >("../../src/lib/health.js");
  return { ...actual, waitForHealthy: vi.fn().mockResolvedValue(true) };
});

const execaMock = vi.fn();
vi.mock("execa", () => ({
  execa: (...args: unknown[]) => execaMock(...args),
}));

vi.mock("../../src/lib/registry.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/registry.js")
  >("../../src/lib/registry.js");
  return {
    ...actual,
    fetchImageTags: vi
      .fn()
      .mockResolvedValue(["v2.0.0", "v1.1.0", "v1.0.0", "v0.0.42"]),
  };
});

vi.mock("../../src/lib/ghcr.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/ghcr.js")>(
    "../../src/lib/ghcr.js",
  );
  return { ...actual, ensureRegistryAuth: vi.fn().mockResolvedValue("") };
});

vi.mock("../../src/lib/manifest.js", async () => {
  const actual =
    await vi.importActual<typeof import("../../src/lib/manifest.js")>(
      "../../src/lib/manifest.js",
    );
  return {
    ...actual,
    ensureManifest: vi.fn().mockResolvedValue({ version: 2, packs: [] }),
  };
});

vi.mock("@inquirer/prompts", () => ({
  select: vi.fn(),
  input: vi.fn(),
  password: vi.fn(),
  confirm: vi.fn(),
}));

const ENV_FILE = join(tmpDir, ".env");
const COMPOSE_FILE = join(tmpDir, "docker-compose.yml");
const SYSTEMS = join(tmpDir, "ixora-systems.yaml");
const PREVIEW_ENV = SAMPLE_ENV.replace(
  "IXORA_VERSION='latest'",
  "IXORA_VERSION='v0.0.42'",
);

describe("version gate (CLI 1.0.0)", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  const errors = () => errSpy.mock.calls.map((c) => String(c[0])).join("\n");

  beforeEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
    // `volume inspect` fails: no data volume, so install generates DB_PASS.
    execaMock
      .mockReset()
      .mockImplementation(async (_bin: string, args: string[]) => ({
        stdout: "",
        stderr: "",
        exitCode: args[0] === "volume" ? 1 : 0,
      }));
  });

  afterEach(() => {
    logSpy.mockRestore();
    errSpy.mockRestore();
    exitSpy.mockRestore();
  });

  async function previewInstall(): Promise<void> {
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(ENV_FILE, PREVIEW_ENV);
    writeFileSync(SYSTEMS, SAMPLE_SYSTEMS_YAML_SINGLE);
  }

  const composeRan = () =>
    execaMock.mock.calls.some((c) => (c[1] as string[]).includes("up"));

  it("start refuses a preview pin before writing anything", async () => {
    await previewInstall();
    const { cmdStart } = await import("../../src/commands/start.js");
    await expect(cmdStart({})).rejects.toThrow("v0.0.42 cannot run under CLI 1.0.0");
    // No compose file, and no admin key written over the preview's .env.
    expect(existsSync(COMPOSE_FILE)).toBe(false);
    expect(readFileSync(ENV_FILE, "utf-8")).toBe(PREVIEW_ENV);
    expect(composeRan()).toBe(false);
  });

  it("restart refuses a preview pin", async () => {
    await previewInstall();
    const { cmdRestart } = await import("../../src/commands/restart.js");
    await expect(cmdRestart({})).rejects.toThrow("1.x images only");
    expect(composeRan()).toBe(false);
  });

  it("stack add refuses at its restart", async () => {
    await previewInstall();
    const { confirm } = await import("@inquirer/prompts");
    vi.mocked(confirm).mockResolvedValueOnce(true);
    const { cmdSystemAdd } = await import("../../src/commands/system.js");
    await expect(cmdSystemAdd({ id: "dev", name: "dev" })).rejects.toThrow(
      "cannot run under CLI 1.0.0",
    );
    expect(composeRan()).toBe(false);
  });

  it("start runs a tag of the CLI's major, and a non-semver tag", async () => {
    for (const tag of ["v1.1.0", "dev-56d9f78"]) {
      await previewInstall();
      writeFileSync(ENV_FILE, PREVIEW_ENV.replace("v0.0.42", tag));
      const { cmdStart } = await import("../../src/commands/start.js");
      await cmdStart({});
      expect(existsSync(COMPOSE_FILE)).toBe(true);
    }
  });

  it("upgrade refuses a preview pin before changing anything, so no rollback re-pins it", async () => {
    await previewInstall();
    const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
    await expect(cmdUpgrade({ version: "1.0.0" })).rejects.toThrow(
      "process.exit(1)",
    );
    expect(errors()).toContain("v0.0.42 cannot run under CLI 1.0.0");
    expect(readFileSync(ENV_FILE, "utf-8")).toBe(PREVIEW_ENV);
    expect(execaMock).not.toHaveBeenCalled();
  });

  it("upgrade refuses a target outside the CLI's major", async () => {
    await previewInstall();
    writeFileSync(ENV_FILE, PREVIEW_ENV.replace("v0.0.42", "v1.0.0"));
    const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
    await expect(cmdUpgrade({ version: "2.0.0" })).rejects.toThrow(
      "process.exit(1)",
    );
    expect(errors()).toContain("v2.0.0 cannot run under CLI 1.0.0");
    expect(readFileSync(ENV_FILE, "utf-8")).toContain("IXORA_VERSION='v1.0.0'");
  });

  it("the upgrade picker offers only the CLI's major, newest first by default", async () => {
    await previewInstall();
    writeFileSync(ENV_FILE, PREVIEW_ENV.replace("v0.0.42", "v1.0.0"));
    const { select } = await import("@inquirer/prompts");
    vi.mocked(select).mockResolvedValueOnce("v1.1.0");
    const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
    await cmdUpgrade({});
    const prompt = vi.mocked(select).mock.calls.at(-1)![0] as {
      choices: { value: string }[];
      default: string;
    };
    expect(prompt.choices.map((c) => c.value)).toEqual(["v1.1.0", "v1.0.0"]);
    expect(prompt.default).toBe("v1.1.0");
  });

  it("install refuses to reconfigure a preview install before any prompt", async () => {
    await previewInstall();
    writeFileSync(COMPOSE_FILE, "services: {}\n");
    const { select } = await import("@inquirer/prompts");
    vi.mocked(select).mockClear();
    const { cmdInstall } = await import("../../src/commands/install.js");
    await expect(cmdInstall({ packs: "all" })).rejects.toThrow("process.exit(1)");
    expect(errors()).toContain("v0.0.42 cannot run under CLI 1.0.0");
    expect(select).not.toHaveBeenCalled();
  });

  it("install refuses an --image-version outside the CLI's major before any prompt", async () => {
    const { select } = await import("@inquirer/prompts");
    vi.mocked(select).mockClear();
    const { cmdInstall } = await import("../../src/commands/install.js");
    await expect(
      cmdInstall({ packs: "all", imageVersion: "0.0.42" }),
    ).rejects.toThrow("process.exit(1)");
    expect(errors()).toContain("0.0.42 cannot run under CLI 1.0.0");
    expect(select).not.toHaveBeenCalled();
  });

  it("the install picker offers only the CLI's major, newest first by default", async () => {
    const { select, input, password } = await import("@inquirer/prompts");
    vi.mocked(select)
      .mockReset()
      .mockResolvedValueOnce("anthropic")
      .mockResolvedValueOnce("v1.1.0");
    vi.mocked(password).mockResolvedValueOnce("sk-ant-test123");
    vi.mocked(input).mockResolvedValueOnce("default");
    const { cmdInstall } = await import("../../src/commands/install.js");
    await cmdInstall({ packs: "all" });
    const prompt = vi.mocked(select).mock.calls[1][0] as {
      choices: { value: string }[];
      default: string;
    };
    expect(prompt.choices.map((c) => c.value)).toEqual(["v1.1.0", "v1.0.0"]);
    expect(prompt.default).toBe("v1.1.0");
    expect(readFileSync(ENV_FILE, "utf-8")).toContain("IXORA_VERSION='v1.1.0'");
  });

  async function answerInstallPrompts(): Promise<void> {
    const { select, input, password } = await import("@inquirer/prompts");
    vi.mocked(select).mockReset().mockResolvedValueOnce("anthropic");
    vi.mocked(password).mockResolvedValueOnce("sk-ant-test123");
    vi.mocked(input).mockResolvedValueOnce("default");
  }

  it("install asks for --image-version, naming this CLI, when no image of its major is published", async () => {
    const { fetchImageTags } = await import("../../src/lib/registry.js");
    vi.mocked(fetchImageTags).mockResolvedValueOnce(["v0.0.42"]);
    await answerInstallPrompts();
    const { cmdInstall } = await import("../../src/commands/install.js");
    await expect(cmdInstall({ packs: "all" })).rejects.toThrow("process.exit(1)");
    expect(errors()).toContain(`${CLI_NAME} stack install --image-version <tag>`);
    expect(existsSync(COMPOSE_FILE)).toBe(false);
  });

  it("install and upgrade take a dev-<sha7> image tag as given", async () => {
    await answerInstallPrompts();
    const { cmdInstall } = await import("../../src/commands/install.js");
    await cmdInstall({ packs: "all", imageVersion: "dev-56d9f78" });
    expect(readFileSync(ENV_FILE, "utf-8")).toContain("IXORA_VERSION='dev-56d9f78'");

    const { cmdUpgrade } = await import("../../src/commands/upgrade.js");
    await cmdUpgrade({ imageVersion: "dev-0a1b2c3" });
    const env = readFileSync(ENV_FILE, "utf-8");
    expect(env).toContain("IXORA_VERSION='dev-0a1b2c3'");
    expect(env).toContain("IXORA_PREVIOUS_VERSION='dev-56d9f78'");
  });
});
