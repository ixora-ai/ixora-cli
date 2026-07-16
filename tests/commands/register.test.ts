import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";

const tmpDir = mkdtempSync(join(tmpdir(), "ixora-register-"));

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

const performRegistrationMock = vi.fn().mockResolvedValue(undefined);
const hasGhcrCredentialMock = vi.fn().mockReturnValue(false);
vi.mock("../../src/lib/ghcr.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/ghcr.js")>(
    "../../src/lib/ghcr.js",
  );
  return {
    ...actual,
    performRegistration: (...args: unknown[]) => performRegistrationMock(...args),
    hasGhcrCredential: () => hasGhcrCredentialMock(),
  };
});

const passwordMock = vi.fn();
const confirmMock = vi.fn();
vi.mock("@inquirer/prompts", () => ({
  password: (...args: unknown[]) => passwordMock(...args),
  confirm: (...args: unknown[]) => confirmMock(...args),
  input: vi.fn(),
  select: vi.fn(),
}));

function setTty(value: boolean): () => void {
  const original = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value, configurable: true });
  return () => {
    if (original) Object.defineProperty(process.stdin, "isTTY", original);
  };
}

/**
 * Replace process.stdin's async iterator so `for await (const chunk of
 * process.stdin)` yields the given chunks instead of reading the real
 * stream. `chunks === null` makes the iterator throw if it's ever consumed
 * — used to prove a code path never reads stdin at all.
 */
function mockStdin(chunks: string[] | null): () => void {
  const original = Object.getOwnPropertyDescriptor(
    process.stdin,
    Symbol.asyncIterator,
  );
  const factory = chunks
    ? () => Readable.from(chunks)[Symbol.asyncIterator]()
    : () => {
        throw new Error("stdin should not be read");
      };
  Object.defineProperty(process.stdin, Symbol.asyncIterator, {
    value: factory,
    configurable: true,
  });
  return () => {
    if (original) {
      Object.defineProperty(process.stdin, Symbol.asyncIterator, original);
    } else {
      delete (process.stdin as unknown as Record<PropertyKey, unknown>)[
        Symbol.asyncIterator
      ];
    }
  };
}

describe("register command", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    const constants = await import("../../src/lib/constants.js");
    writeFileSync(constants.ENV_FILE, "");
    consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
    performRegistrationMock.mockReset().mockResolvedValue(undefined);
    hasGhcrCredentialMock.mockReset().mockReturnValue(false);
    passwordMock.mockReset();
    confirmMock.mockReset();
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it("prompts (masked) and registers with the trimmed token", async () => {
    const restore = setTty(true);
    try {
      passwordMock.mockResolvedValue("  ghp_fromprompt  ");
      const { cmdRegister } = await import("../../src/commands/register.js");
      await cmdRegister({});

      expect(passwordMock).toHaveBeenCalledOnce();
      expect(performRegistrationMock).toHaveBeenCalledWith(
        "ghp_fromprompt",
        "docker compose",
      );
    } finally {
      restore();
    }
  });

  it("dies with --with-token guidance when there is no TTY and no flag", async () => {
    const restore = setTty(false);
    try {
      const { cmdRegister } = await import("../../src/commands/register.js");
      await expect(cmdRegister({})).rejects.toThrow("process.exit(1)");

      const errOutput = consoleErrorSpy.mock.calls
        .map((c) => String(c[0]))
        .join("\n");
      expect(errOutput).toContain("--with-token");
      expect(performRegistrationMock).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("warns and asks before replacing a foreign ghcr.io login; declining cancels", async () => {
    const restore = setTty(true);
    try {
      hasGhcrCredentialMock.mockReturnValue(true); // credential exists...
      // ...and no GHCR_TOKEN in .env (we didn't create the login)
      passwordMock.mockResolvedValue("ghp_new");
      confirmMock.mockResolvedValue(false);

      const { cmdRegister } = await import("../../src/commands/register.js");
      await cmdRegister({});

      expect(confirmMock).toHaveBeenCalledOnce();
      expect(performRegistrationMock).not.toHaveBeenCalled();
      const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(output).toContain("Cancelled");
    } finally {
      restore();
    }
  });

  it("skips the replace-confirmation when the stored token is ours", async () => {
    const restore = setTty(true);
    try {
      const constants = await import("../../src/lib/constants.js");
      writeFileSync(constants.ENV_FILE, "GHCR_TOKEN='ghp_ours'\n");
      hasGhcrCredentialMock.mockReturnValue(true);
      passwordMock.mockResolvedValue("ghp_rotated");

      const { cmdRegister } = await import("../../src/commands/register.js");
      await cmdRegister({});

      expect(confirmMock).not.toHaveBeenCalled();
      expect(performRegistrationMock).toHaveBeenCalledWith(
        "ghp_rotated",
        "docker compose",
      );
    } finally {
      restore();
    }
  });

  it("--with-token registers with the trimmed token read from piped stdin", async () => {
    const restoreTty = setTty(false);
    const restoreStdin = mockStdin(["  ghp_tok\n"]);
    try {
      const { cmdRegister } = await import("../../src/commands/register.js");
      await cmdRegister({ withToken: true });

      expect(passwordMock).not.toHaveBeenCalled();
      expect(performRegistrationMock).toHaveBeenCalledWith(
        "ghp_tok",
        "docker compose",
      );
    } finally {
      restoreStdin();
      restoreTty();
    }
  });

  it("--with-token dies with usage guidance when stdin is empty/whitespace-only", async () => {
    const restoreTty = setTty(false);
    const restoreStdin = mockStdin(["   \n"]);
    try {
      const { cmdRegister } = await import("../../src/commands/register.js");
      await expect(cmdRegister({ withToken: true })).rejects.toThrow(
        "process.exit(1)",
      );

      const errOutput = consoleErrorSpy.mock.calls
        .map((c) => String(c[0]))
        .join("\n");
      expect(errOutput).toContain("No token on stdin");
      expect(performRegistrationMock).not.toHaveBeenCalled();
    } finally {
      restoreStdin();
      restoreTty();
    }
  });

  it("--with-token on a TTY dies immediately without reading stdin", async () => {
    const restoreTty = setTty(true);
    const restoreStdin = mockStdin(null); // throws if the code ever reads it
    try {
      const { cmdRegister } = await import("../../src/commands/register.js");
      await expect(cmdRegister({ withToken: true })).rejects.toThrow(
        "process.exit(1)",
      );

      const errOutput = consoleErrorSpy.mock.calls
        .map((c) => String(c[0]))
        .join("\n");
      expect(errOutput).toContain("reads the token from stdin. Pipe it");
      expect(performRegistrationMock).not.toHaveBeenCalled();
    } finally {
      restoreStdin();
      restoreTty();
    }
  });
});
