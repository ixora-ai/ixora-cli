import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { CLI_NAME, DEFAULT_COMPOSE_PROJECT } from "../../src/lib/flavor.js";
import {
  mkdtempSync,
  mkdirSync,
  existsSync,
  readFileSync,
  statSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";

const baseDir = mkdtempSync(join(tmpdir(), "ixora-install-"));
// Use a subdirectory that doesn't exist so install sees it as fresh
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

// Only the wait is mocked; dieUnhealthy is real so the unhealthy test sees
// the actual stderr line and exit code the command produces.
vi.mock("../../src/lib/health.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/health.js")
  >("../../src/lib/health.js");
  return { ...actual, waitForHealthy: vi.fn().mockResolvedValue(true) };
});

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

// The model step talks to the healthy stack's API with its admin key: the
// target and the client are mocked, never a real instance.
const requestMock = vi.fn().mockResolvedValue({});
const resolveTargetMock = vi.fn().mockResolvedValue({
  baseUrl: "http://localhost:18000",
  securityKey: "ixp_test",
  timeout: 60,
  instanceId: "default",
  kind: "stack",
});
vi.mock("../../src/lib/agentos-resolver.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/agentos-resolver.js")
  >("../../src/lib/agentos-resolver.js");
  return { ...actual, resolveAgentOSTarget: (...args: unknown[]) => resolveTargetMock(...args) };
});
vi.mock("../../src/lib/agentos-client.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/agentos-client.js")
  >("../../src/lib/agentos-client.js");
  return { ...actual, clientForContext: () => ({ request: requestMock }) };
});

// Mock prompts in order: provider select, API key, display name, version
// select. Install never asks for IBM i credentials.
vi.mock("@inquirer/prompts", () => ({
  select: vi
    .fn()
    .mockResolvedValueOnce("anthropic") // provider
    .mockResolvedValueOnce("v0.0.11"), // image version
  input: vi.fn().mockResolvedValueOnce("My laptop"), // display name
  password: vi.fn().mockResolvedValueOnce("sk-ant-test123"), // API key
  confirm: vi.fn().mockResolvedValue(true),
}));

// Queues just enough prompt answers to carry cmdInstall from the top of
// the flow through to the version-selection fetchImageTags() call.
async function queuePromptsThroughVersionSelect() {
  const { select, input, password } = await import("@inquirer/prompts");
  vi.mocked(select).mockResolvedValueOnce("anthropic");
  vi.mocked(password).mockResolvedValueOnce("sk-ant-test123"); // API key
  vi.mocked(input).mockResolvedValueOnce("My laptop"); // display name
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
    // IBM i sign-ons are added to the running instance, not at install.
    expect(output).toContain(
      "ixora connections add --host <host> --user <USER>",
    );

    // The private-preview registry preflight ran before any pulls.
    expect(ensureRegistryAuthMock).toHaveBeenCalledTimes(1);

    // Verify files were created
    expect(existsSync(join(tmpDir, ".env"))).toBe(true);
    expect(existsSync(join(tmpDir, "docker-compose.yml"))).toBe(true);

    // The provider, the model and the default go to the default instance's
    // API once it is healthy, never to .env.
    expect(resolveTargetMock).toHaveBeenCalledWith({ instance: "default" });
    expect(requestMock.mock.calls.map((c) => [c[0], c[1], (c[2] as { body: unknown }).body])).toEqual([
      ["POST", "/model-providers", { name: "anthropic", api_key: "sk-ant-test123" }],
      ["POST", "/models", { model: "anthropic:claude-sonnet-4-6" }],
      ["PUT", "/models/default", { model: "anthropic:claude-sonnet-4-6" }],
    ]);
    expect(output).toContain("Default model: anthropic:claude-sonnet-4-6");
    const envContent = readFileSync(join(tmpDir, ".env"), "utf-8");
    expect(envContent).not.toContain("sk-ant-test123");
    expect(envContent).not.toMatch(/^(ANTHROPIC_API_KEY|IXORA_AGENT_MODEL|IXORA_MODELS|IXORA_ENDPOINTS)=/m);
  });

  it("keeps the stack up when the instance refuses the provider: warns with the commands to finish", async () => {
    if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
    requestMock.mockClear();
    const detail = "Provider 'anthropic' refused the key (authentication_error)";
    requestMock.mockRejectedValueOnce(
      Object.assign(new Error(detail), { status: 400, errorId: "provider_auth_failed" }),
    );
    const { select, input, password } = await import("@inquirer/prompts");
    vi.mocked(select).mockResolvedValueOnce("anthropic").mockResolvedValueOnce("v0.0.11");
    vi.mocked(password).mockResolvedValueOnce("sk-ant-bad");
    vi.mocked(input).mockResolvedValueOnce("My laptop");

    const { cmdInstall } = await import("../../src/commands/install.js");
    await cmdInstall({ runtime: undefined, packs: "all" });

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("ixora is running");
    expect(output).toContain(`The stack is up, but its model is not set: ${detail}`);
    expect(output).toContain("ixora models providers add anthropic");
    expect(output).toContain("ixora models default anthropic:claude-sonnet-4-6");
    expect(output).not.toContain("sk-ant-bad");
    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("writes the admin token and vault key, never IBM i credentials", async () => {
    const envContent = readFileSync(join(tmpDir, ".env"), "utf-8");
    const token = /^SYSTEM_DEFAULT_AGENTOS_KEY='(ixp_[0-9A-Za-z]{49})'$/m.exec(
      envContent,
    )?.[1];
    expect(token).toBeDefined();
    expect(envContent).not.toMatch(/SYSTEM_DEFAULT_(HOST|USER|PASS|PORT)/);

    // The container gets the token's hash and the mounted vault key file.
    const composeContent = readFileSync(
      join(tmpDir, "docker-compose.yml"),
      "utf-8",
    );
    expect(composeContent).toContain(
      `IXORA_ADMIN_TOKEN_SHA256: ${createHash("sha256").update(token!).digest("hex")}`,
    );
    expect(composeContent).toContain("IXORA_SYSTEM_NAME: My laptop");
    const keyFile = join(tmpDir, "secrets", "default.vault.key");
    expect(statSync(keyFile).mode & 0o777).toBe(0o644);
  });

  it("reconfigure keeps the instance's admin token and vault key", async () => {
    const tokenIn = () =>
      /^SYSTEM_DEFAULT_AGENTOS_KEY='(ixp_[0-9A-Za-z]{49})'$/m.exec(
        readFileSync(join(tmpDir, ".env"), "utf-8"),
      )?.[1];
    const keyFile = join(tmpDir, "secrets", "default.vault.key");
    const token = tokenIn();
    const key = readFileSync(keyFile, "utf-8");
    expect(token).toBeDefined();

    const { select, input, password } = await import("@inquirer/prompts");
    vi.mocked(select)
      .mockResolvedValueOnce("reconfigure")
      .mockResolvedValueOnce("anthropic")
      .mockResolvedValueOnce("v0.0.11");
    vi.mocked(password).mockResolvedValueOnce("sk-ant-test123");
    vi.mocked(input).mockResolvedValueOnce("Renamed laptop");
    const { cmdInstall } = await import("../../src/commands/install.js");
    await cmdInstall({ runtime: undefined, packs: "all" });

    // The database outlives a reinstall and still accepts the old token: a
    // new one would leave that one valid beside it.
    expect(tokenIn()).toBe(token);
    expect(readFileSync(keyFile, "utf-8")).toBe(key);
    const compose = readFileSync(join(tmpDir, "docker-compose.yml"), "utf-8");
    expect(compose).toContain("IXORA_SYSTEM_NAME: Renamed laptop");
    expect(compose).toContain(
      `IXORA_ADMIN_TOKEN_SHA256: ${createHash("sha256").update(token!).digest("hex")}`,
    );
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

  it("dies with the registry-token message when no token is stored", async () => {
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
    expect(errOutput).toContain("The Ixora images are private");
    expect(errOutput).toContain("Register it first");
    expect(errOutput).toContain(`${CLI_NAME} stack register`);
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
    expect(errOutput).toContain("registry token may have expired");
  });

  it("with --no-pull, warns and keeps the pinned version instead of dying", async () => {
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(join(tmpDir, ".env"), "IXORA_VERSION='v0.0.10'\n");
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
    expect(readFileSync(join(tmpDir, ".env"), "utf-8")).toContain(
      "IXORA_VERSION='v0.0.10'",
    );
  });

  it("never writes `latest`: with no version listed or pinned it asks for one", async () => {
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(join(tmpDir, ".env"), "IXORA_VERSION='latest'\n");
    const { fetchImageTags } = await import("../../src/lib/registry.js");
    vi.mocked(fetchImageTags).mockRejectedValueOnce(new Error("offline"));
    await queuePromptsThroughVersionSelect();

    const { cmdInstall } = await import("../../src/commands/install.js");
    await expect(
      cmdInstall({ runtime: undefined, packs: "all", pull: false }),
    ).rejects.toThrow("process.exit(1)");

    const errOutput = consoleErrorSpy.mock.calls
      .map((c) => String(c[0]))
      .join("\n");
    expect(errOutput).toContain(`${CLI_NAME} stack install --image-version <tag>`);
    expect(existsSync(join(tmpDir, "docker-compose.yml"))).toBe(false);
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

describe("install command - database password", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let volumeExit = 1;

  beforeEach(async () => {
    if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
    consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { execa } = await import("execa");
    // `volume inspect` answers whether the data volume exists; every other
    // call (compose) succeeds.
    vi.mocked(execa).mockImplementation((async (_bin: string, args: string[]) => ({
      stdout: "",
      stderr: "",
      exitCode: args[0] === "volume" ? volumeExit : 0,
    })) as never);
  });

  afterEach(async () => {
    consoleSpy.mockRestore();
    const { execa } = await import("execa");
    vi.mocked(execa).mockReset().mockImplementation((async (_bin: string, args: string[]) => ({
      stdout: "",
      stderr: "",
      exitCode: args[0] === "volume" ? 1 : 0,
    })) as never);
  });

  const dbPass = () =>
    /^DB_PASS='([0-9a-f]+)'$/m.exec(readFileSync(join(tmpDir, ".env"), "utf-8"))?.[1];

  it("generates DB_PASS for a new database", async () => {
    volumeExit = 1;
    await queuePromptsThroughVersionSelect();
    const { select } = await import("@inquirer/prompts");
    vi.mocked(select).mockResolvedValueOnce("v0.0.11");
    const { cmdInstall } = await import("../../src/commands/install.js");
    await cmdInstall({ runtime: undefined, packs: "all" });

    expect(dbPass()).toMatch(/^[0-9a-f]{48}$/);
    const { execa } = await import("execa");
    expect(vi.mocked(execa).mock.calls.some(
      (c) => (c[1] as string[]).join(" ") === `volume inspect ${DEFAULT_COMPOSE_PROJECT}_pgdata`,
    )).toBe(true);
  });

  it("refuses an existing data volume without DB_PASS: it uses the image default", async () => {
    volumeExit = 0;
    await queuePromptsThroughVersionSelect();
    const { select } = await import("@inquirer/prompts");
    vi.mocked(select).mockResolvedValueOnce("v0.0.11");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
    const { cmdInstall } = await import("../../src/commands/install.js");
    await expect(cmdInstall({ runtime: undefined, packs: "all" })).rejects.toThrow("process.exit(1)");

    expect(dbPass()).toBeUndefined();
    expect(errSpy.mock.calls.map((c) => String(c[0])).join("\n")).toContain(
      "The stack's database uses the default password 'ai'",
    );
    errSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it("keeps a DB_PASS already in .env", async () => {
    volumeExit = 1;
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(join(tmpDir, ".env"), "DB_PASS='abc123'\n");
    await queuePromptsThroughVersionSelect();
    const { select } = await import("@inquirer/prompts");
    vi.mocked(select).mockResolvedValueOnce("v0.0.11");
    const { cmdInstall } = await import("../../src/commands/install.js");
    await cmdInstall({ runtime: undefined, packs: "all" });

    expect(dbPass()).toBe("abc123");
  });
});
