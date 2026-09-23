import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tmpDir = mkdtempSync(join(tmpdir(), "ixora-ghcr-"));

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

// Force the plaintext-persistence path so tests never touch the real OS
// keyring (sealing is covered by secrets.test.ts).
vi.mock("../../src/lib/secrets.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/secrets.js")
  >("../../src/lib/secrets.js");
  return {
    ...actual,
    sealIfAvailable: (_account: string, value: string) => value,
  };
});

const execaMock = vi.fn().mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });
vi.mock("execa", () => ({
  execa: (...args: unknown[]) => execaMock(...args),
}));

const fetchImageTagsMock = vi.fn();
vi.mock("../../src/lib/registry.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/registry.js")
  >("../../src/lib/registry.js");
  return {
    ...actual,
    fetchImageTags: (...args: unknown[]) => fetchImageTagsMock(...args),
  };
});

const passwordMock = vi.fn();
const confirmMock = vi.fn();
vi.mock("@inquirer/prompts", () => ({
  password: (...args: unknown[]) => passwordMock(...args),
  input: vi.fn(),
  select: vi.fn(),
  confirm: (...args: unknown[]) => confirmMock(...args),
}));

import { RegistryAuthError } from "../../src/lib/registry.js";

describe("ghcr", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let ENV_FILE: string;

  beforeEach(async () => {
    const constants = await import("../../src/lib/constants.js");
    ENV_FILE = constants.ENV_FILE;
    writeFileSync(ENV_FILE, "");
    consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
    execaMock.mockReset().mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });
    fetchImageTagsMock.mockReset();
    passwordMock.mockReset();
    confirmMock.mockReset();
    // performRegistration's best-effort expiry lookup uses global fetch.
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    // Point the docker config at the tmp dir (ghcr.ts honors $DOCKER_CONFIG)
    // so hasGhcrCredential never reads the developer machine's real login.
    process.env.DOCKER_CONFIG = tmpDir;
    // Start every test with no auth store — fixture tests write their own.
    rmSync(join(tmpDir, "config.json"), { force: true });
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
    vi.unstubAllGlobals();
    delete process.env.DOCKER_CONFIG;
  });

  describe("engineLogin", () => {
    it("logs docker in via stdin — the token never appears in argv", async () => {
      const { engineLogin } = await import("../../src/lib/ghcr.js");
      await engineLogin("docker compose", "ghp_secret");

      const [bin, argv, opts] = execaMock.mock.calls[0] as [
        string,
        string[],
        { input?: string },
      ];
      expect(bin).toBe("docker");
      expect(argv).toEqual([
        "login",
        "ghcr.io",
        "-u",
        "ixora-preview",
        "--password-stdin",
      ]);
      expect(argv.join(" ")).not.toContain("ghp_secret");
      expect(opts.input).toBe("ghp_secret");
    });

    it("podman logs in against Docker's persistent authfile", async () => {
      const { engineLogin } = await import("../../src/lib/ghcr.js");
      await engineLogin("podman compose", "ghp_secret");

      // Two logins: native store first (so a stale credential there can't
      // shadow the authfile), then the persistent docker-config authfile —
      // via --compat-auth-file, which writes genuine Docker format without
      // podman's "not using Docker-compatible file format" warning.
      expect(execaMock).toHaveBeenCalledTimes(2);
      const [bin, nativeArgv] = execaMock.mock.calls[0] as [string, string[]];
      expect(bin).toBe("podman");
      expect(nativeArgv).not.toContain("--authfile");
      const [bin2, authfileArgv] = execaMock.mock.calls[1] as [string, string[]];
      expect(bin2).toBe("podman");
      expect(authfileArgv.slice(-2)).toEqual([
        "--compat-auth-file",
        join(tmpDir, "config.json"), // $DOCKER_CONFIG in tests
      ]);
    });

    it("podman <4.8 falls back to --authfile when --compat-auth-file is unknown", async () => {
      execaMock.mockImplementation((_bin: string, argv: string[]) => {
        if (argv.includes("--compat-auth-file")) {
          return Promise.reject(
            Object.assign(new Error("login failed"), {
              stderr: "Error: unknown flag: --compat-auth-file",
            }),
          );
        }
        return Promise.resolve({ stdout: "", stderr: "", exitCode: 0 });
      });
      const { engineLogin } = await import("../../src/lib/ghcr.js");
      await engineLogin("podman compose", "ghp_secret");

      // Native login, rejected --compat-auth-file attempt, --authfile retry.
      expect(execaMock).toHaveBeenCalledTimes(3);
      const [, retryArgv] = execaMock.mock.calls[2] as [string, string[]];
      expect(retryArgv.slice(-2)).toEqual([
        "--authfile",
        join(tmpDir, "config.json"),
      ]);
    });
  });

  describe("performRegistration", () => {
    it("validates, stores, and logs the engine in — in that order", async () => {
      fetchImageTagsMock.mockResolvedValue(["v1.0.0"]);
      const { performRegistration } = await import("../../src/lib/ghcr.js");
      await performRegistration("ghp_valid", "docker compose");

      // Validation used the token over HTTPS.
      expect(fetchImageTagsMock).toHaveBeenCalledWith(
        "ibmi-agi/ixora-api",
        "ghp_valid",
      );
      // Stored (plaintext path — sealIfAvailable is identity in this suite).
      expect(readFileSync(ENV_FILE, "utf-8")).toContain(
        "GHCR_TOKEN='ghp_valid'",
      );
      // Engine login ran.
      expect(execaMock).toHaveBeenCalledTimes(1);
      const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(output).toContain("Registered for the Ixora private preview");
    });

    it("a rejected token exits 1 and does not clobber a stored token", async () => {
      const { storeGhcrToken, performRegistration } = await import(
        "../../src/lib/ghcr.js"
      );
      storeGhcrToken("ghp_working");
      fetchImageTagsMock.mockRejectedValue(new RegistryAuthError(403));

      await expect(
        performRegistration("ghp_bad", "docker compose"),
      ).rejects.toThrow("process.exit(1)");
      expect(readFileSync(ENV_FILE, "utf-8")).toContain(
        "GHCR_TOKEN='ghp_working'",
      );
      expect(execaMock).not.toHaveBeenCalled();
    });

    it("network failure during validation exits 2", async () => {
      fetchImageTagsMock.mockRejectedValue(new Error("fetch failed"));
      const { performRegistration } = await import("../../src/lib/ghcr.js");

      await expect(
        performRegistration("ghp_tok", "docker compose"),
      ).rejects.toThrow("process.exit(2)");
    });

    it("engine-login failure after validation keeps the token stored and exits 2", async () => {
      fetchImageTagsMock.mockResolvedValue(["v1.0.0"]);
      execaMock.mockRejectedValue(
        Object.assign(new Error("login failed"), { stderr: "unauthorized" }),
      );
      const { performRegistration } = await import("../../src/lib/ghcr.js");

      await expect(
        performRegistration("ghp_tok", "docker compose"),
      ).rejects.toThrow("process.exit(2)");
      expect(readFileSync(ENV_FILE, "utf-8")).toContain("GHCR_TOKEN='ghp_tok'");
    });

    it("engine-login failure reports the real error, not podman's logrus warning", async () => {
      fetchImageTagsMock.mockResolvedValue(["v1.0.0"]);
      execaMock.mockRejectedValue(
        Object.assign(new Error("login failed"), {
          stderr:
            'time="2026-07-27T10:23:26-05:00" level=warning msg="saving credentials to ~/.docker/config.json, but not using Docker-compatible file format"\n' +
            'Error: authenticating creds for "ghcr.io": received unexpected HTTP status: 403 Forbidden',
        }),
      );
      const { performRegistration } = await import("../../src/lib/ghcr.js");

      await expect(
        performRegistration("ghp_tok", "podman compose"),
      ).rejects.toThrow("process.exit(2)");
      const errOutput = consoleErrorSpy.mock.calls
        .map((c) => String(c[0]))
        .join("\n");
      expect(errOutput).toContain("403 Forbidden");
      expect(errOutput).not.toContain("Docker-compatible file format");
    });

    it("records the token expiry when GitHub reports it", async () => {
      fetchImageTagsMock.mockResolvedValue(["v1.0.0"]);
      // api.github.com surfaces a classic PAT's expiry in a response header.
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          headers: { get: () => "2026-10-31 00:00:00 UTC" },
        }),
      );
      const { performRegistration } = await import("../../src/lib/ghcr.js");
      await performRegistration("ghp_valid", "docker compose");

      expect(readFileSync(ENV_FILE, "utf-8")).toContain(
        "GHCR_TOKEN_EXPIRES='2026-10-31 00:00:00 UTC'",
      );
      const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(output).toContain("Expires:");
    });

    it("clears a stale expiry when the lookup fails on re-register", async () => {
      // A previous registration left an expiry behind; this one can't reach
      // GitHub (default fetch rejects), so the old date must not linger.
      writeFileSync(ENV_FILE, "GHCR_TOKEN_EXPIRES='old-date'\n");
      fetchImageTagsMock.mockResolvedValue(["v1.0.0"]);
      const { performRegistration } = await import("../../src/lib/ghcr.js");
      await performRegistration("ghp_valid", "docker compose");

      expect(readFileSync(ENV_FILE, "utf-8")).not.toContain(
        "GHCR_TOKEN_EXPIRES",
      );
    });
  });

  describe("ensureRegistryAuth", () => {
    it("with a stored token: re-logins the engine and returns it", async () => {
      const { storeGhcrToken, ensureRegistryAuth } = await import(
        "../../src/lib/ghcr.js"
      );
      storeGhcrToken("ghp_stored");

      const token = await ensureRegistryAuth("docker compose");
      expect(token).toBe("ghp_stored");
      expect(execaMock).toHaveBeenCalledTimes(1);
      expect(fetchImageTagsMock).not.toHaveBeenCalled();
    });

    it("with a stored token that the engine rejects: dies with the re-register hint", async () => {
      const { storeGhcrToken, ensureRegistryAuth } = await import(
        "../../src/lib/ghcr.js"
      );
      storeGhcrToken("ghp_expired");
      execaMock.mockRejectedValue(new Error("login denied"));

      await expect(ensureRegistryAuth("docker compose")).rejects.toThrow(
        "process.exit(1)",
      );
      const errOutput = consoleErrorSpy.mock.calls
        .map((c) => String(c[0]))
        .join("\n");
      expect(errOutput).toContain("expired or been revoked");
    });

    it("with a stored token and a non-auth engine error: warns and returns it", async () => {
      // A daemon/network hiccup must not implicate the stored credential —
      // it warns and keeps going so cached images can still start offline.
      const { storeGhcrToken, ensureRegistryAuth } = await import(
        "../../src/lib/ghcr.js"
      );
      storeGhcrToken("ghp_stored");
      execaMock.mockRejectedValue(
        Object.assign(new Error("login failed"), {
          stderr: "Cannot connect to the Docker daemon",
        }),
      );

      const token = await ensureRegistryAuth("docker compose");
      expect(token).toBe("ghp_stored");
      const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(output).toContain("continuing");
    });

    it("with a stored token the engine reports unauthorized on stderr: dies", async () => {
      const { storeGhcrToken, ensureRegistryAuth } = await import(
        "../../src/lib/ghcr.js"
      );
      storeGhcrToken("ghp_revoked");
      execaMock.mockRejectedValue(
        Object.assign(new Error("login failed"), { stderr: "unauthorized" }),
      );

      await expect(ensureRegistryAuth("docker compose")).rejects.toThrow(
        "process.exit(1)",
      );
      const errOutput = consoleErrorSpy.mock.calls
        .map((c) => String(c[0]))
        .join("\n");
      expect(errOutput).toContain("expired or been revoked");
    });

    it("without a token while images are public: no prompt, returns empty", async () => {
      fetchImageTagsMock.mockResolvedValue(["v1.0.0"]); // anonymous probe OK
      const { ensureRegistryAuth } = await import("../../src/lib/ghcr.js");

      const token = await ensureRegistryAuth("docker compose");
      expect(token).toBe("");
      expect(passwordMock).not.toHaveBeenCalled();
      expect(execaMock).not.toHaveBeenCalled();
    });

    it("without a token when the probe hits a network error: proceeds without gating", async () => {
      fetchImageTagsMock.mockRejectedValue(new Error("ENOTFOUND ghcr.io"));
      const { ensureRegistryAuth } = await import("../../src/lib/ghcr.js");

      await expect(ensureRegistryAuth("docker compose")).resolves.toBe("");
      expect(passwordMock).not.toHaveBeenCalled();
    });

    it("without a token on private images and no TTY: dies with register instructions", async () => {
      fetchImageTagsMock.mockRejectedValue(new RegistryAuthError(403));
      const original = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
      Object.defineProperty(process.stdin, "isTTY", {
        value: false,
        configurable: true,
      });
      try {
        const { ensureRegistryAuth } = await import("../../src/lib/ghcr.js");
        await expect(ensureRegistryAuth("docker compose")).rejects.toThrow(
          "process.exit(1)",
        );
        const errOutput = consoleErrorSpy.mock.calls
          .map((c) => String(c[0]))
          .join("\n");
        expect(errOutput).toContain("ixora stack register");
      } finally {
        if (original) Object.defineProperty(process.stdin, "isTTY", original);
      }
    });

    it("without a token on private images with a TTY: prompts and registers inline", async () => {
      // Anonymous probe 403s; the authenticated validation succeeds.
      fetchImageTagsMock
        .mockRejectedValueOnce(new RegistryAuthError(403))
        .mockResolvedValueOnce(["v1.0.0"]);
      passwordMock.mockResolvedValue("  ghp_prompted  ");
      const original = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
      Object.defineProperty(process.stdin, "isTTY", {
        value: true,
        configurable: true,
      });
      try {
        const { ensureRegistryAuth } = await import("../../src/lib/ghcr.js");
        const token = await ensureRegistryAuth("docker compose");
        expect(token).toBe("ghp_prompted");
        expect(readFileSync(ENV_FILE, "utf-8")).toContain(
          "GHCR_TOKEN='ghp_prompted'",
        );
        expect(execaMock).toHaveBeenCalledTimes(1); // engine login
      } finally {
        if (original) Object.defineProperty(process.stdin, "isTTY", original);
      }
    });

    it("with a foreign ghcr.io login and a declined replace prompt: dies", async () => {
      writeFileSync(
        join(tmpDir, "config.json"),
        JSON.stringify({ auths: { "ghcr.io": {} } }),
      );
      fetchImageTagsMock.mockRejectedValue(new RegistryAuthError(403));
      confirmMock.mockResolvedValue(false);
      const original = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
      Object.defineProperty(process.stdin, "isTTY", {
        value: true,
        configurable: true,
      });
      try {
        const { ensureRegistryAuth } = await import("../../src/lib/ghcr.js");
        await expect(ensureRegistryAuth("docker compose")).rejects.toThrow(
          "process.exit(1)",
        );
        expect(confirmMock).toHaveBeenCalled();
        expect(passwordMock).not.toHaveBeenCalled();
        const errOutput = consoleErrorSpy.mock.calls
          .map((c) => String(c[0]))
          .join("\n");
        expect(errOutput).toContain("ixora stack register");
      } finally {
        if (original) Object.defineProperty(process.stdin, "isTTY", original);
      }
    });

    it("with a foreign ghcr.io login and an accepted replace prompt: registers", async () => {
      writeFileSync(
        join(tmpDir, "config.json"),
        JSON.stringify({ auths: { "ghcr.io": {} } }),
      );
      // Anonymous probe 403s; the authenticated validation then succeeds.
      fetchImageTagsMock
        .mockRejectedValueOnce(new RegistryAuthError(403))
        .mockResolvedValueOnce(["v1.0.0"]);
      confirmMock.mockResolvedValue(true);
      passwordMock.mockResolvedValue("ghp_replaced");
      const original = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
      Object.defineProperty(process.stdin, "isTTY", {
        value: true,
        configurable: true,
      });
      try {
        const { ensureRegistryAuth } = await import("../../src/lib/ghcr.js");
        const token = await ensureRegistryAuth("docker compose");
        expect(token).toBe("ghp_replaced");
        expect(confirmMock).toHaveBeenCalled();
        expect(readFileSync(ENV_FILE, "utf-8")).toContain(
          "GHCR_TOKEN='ghp_replaced'",
        );
      } finally {
        if (original) Object.defineProperty(process.stdin, "isTTY", original);
      }
    });
  });

  describe("hasGhcrCredential", () => {
    const configPath = join(tmpDir, "config.json");

    it("is false when Docker's config has no ghcr.io entry", async () => {
      const { hasGhcrCredential } = await import("../../src/lib/ghcr.js");
      // $DOCKER_CONFIG points at the tmp dir, which has no config.json.
      expect(hasGhcrCredential()).toBe(false);
    });

    it("is true when auths holds a ghcr.io entry", async () => {
      writeFileSync(configPath, JSON.stringify({ auths: { "ghcr.io": {} } }));
      const { hasGhcrCredential } = await import("../../src/lib/ghcr.js");
      expect(hasGhcrCredential()).toBe(true);
    });

    it("is true when a credential helper is configured for ghcr.io", async () => {
      writeFileSync(
        configPath,
        JSON.stringify({ credHelpers: { "ghcr.io": "osxkeychain" } }),
      );
      const { hasGhcrCredential } = await import("../../src/lib/ghcr.js");
      expect(hasGhcrCredential()).toBe(true);
    });

    it("is false when only unrelated registries are present", async () => {
      writeFileSync(
        configPath,
        JSON.stringify({ auths: { "docker.io": {} } }),
      );
      const { hasGhcrCredential } = await import("../../src/lib/ghcr.js");
      expect(hasGhcrCredential()).toBe(false);
    });
  });

  it("register-before-install: creates .env without marking the machine installed", async () => {
    const { storeGhcrToken } = await import("../../src/lib/ghcr.js");
    storeGhcrToken("ghp_early");
    expect(existsSync(ENV_FILE)).toBe(true);
    const constants = await import("../../src/lib/constants.js");
    expect(existsSync(constants.COMPOSE_FILE)).toBe(false);
  });
});
