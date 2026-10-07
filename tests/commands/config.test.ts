import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DEFAULT_API_PORT } from "../../src/lib/flavor.js";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  SAMPLE_ENV,
  SAMPLE_SYSTEMS_YAML_SINGLE,
} from "../helpers/fixtures.js";

// We need to mock the constants to point to our temp dir
vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/constants.js")
  >("../../src/lib/constants.js");
  const tmpDir = mkdtempSync(join(tmpdir(), "ixora-cfg-test-"));
  return {
    ...actual,
    IXORA_DIR: tmpDir,
    ENV_FILE: join(tmpDir, ".env"),
    COMPOSE_FILE: join(tmpDir, "docker-compose.yml"),
    SYSTEMS_CONFIG: join(tmpDir, "ixora-systems.yaml"),
  };
});

const { promptSecretFn, stdinSecretFn } = vi.hoisted(() => ({
  promptSecretFn: vi.fn(),
  stdinSecretFn: vi.fn(),
}));
vi.mock("../../src/lib/agentos-admin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/agentos-admin.js")>()),
  promptSecret: promptSecretFn,
  readStdinSecret: stdinSecretFn,
}));

const { sealSecretFn } = vi.hoisted(() => ({ sealSecretFn: vi.fn() }));
vi.mock("../../src/lib/secrets.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/secrets.js")>()),
  keyringStatus: () => ({ available: true }),
  sealSecret: sealSecretFn,
}));

describe("config commands", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let ENV_FILE: string;
  let SYSTEMS_CONFIG: string;

  beforeEach(async () => {
    const constants = await import("../../src/lib/constants.js");
    ENV_FILE = constants.ENV_FILE;
    SYSTEMS_CONFIG = constants.SYSTEMS_CONFIG;
    consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  describe("cmdConfigShow", () => {
    it("displays model + each stack instance's masked admin token and vault key file", async () => {
      const token = "ixp_003aUlTJC7tjlCTQj2uNU3MFagCXG9LRKRcwGkBIDlf1Yo7hP";
      writeFileSync(
        ENV_FILE,
        `${SAMPLE_ENV}SYSTEM_DEFAULT_AGENTOS_KEY='${token}'\n`,
      );
      writeFileSync(SYSTEMS_CONFIG, SAMPLE_SYSTEMS_YAML_SINGLE);
      const { cmdConfigShow } = await import("../../src/commands/config.js");
      cmdConfigShow();

      const output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(output).toContain("IXORA_AGENT_MODEL");
      // Team-member and team-leader models are surfaced too; unset, they
      // follow the instance's default model.
      expect(output).toContain("IXORA_TEAM_MODEL");
      expect(output).toMatch(
        /IXORA_LEADER_MODEL\s+\(follows the default model: ixora models default\)/,
      );
      expect(output).toContain("Instances");
      // Per-instance entry rendered from ixora-systems.yaml
      expect(output).toContain("default");
      expect(output).toContain("myibmi.example.com");
      // The admin token is masked and shown once (not again under "Other")
      expect(output).not.toContain(token);
      expect(output.match(/ixp_\*\*\*\*/g)).toHaveLength(1);
      expect(output).toContain("admin token");
      expect(output).toContain(join("secrets", "default.vault.key"));
      expect(output).toContain("IXORA_PROFILE");
      // IXORA_API_PORT is always shown (even at default) so users discover it
      expect(output).toContain("IXORA_API_PORT");
      expect(output).toContain(String(DEFAULT_API_PORT));
    });

    it("reflects a custom IXORA_API_PORT under Deployment", async () => {
      writeFileSync(ENV_FILE, SAMPLE_ENV + "IXORA_API_PORT='9000'\n");
      writeFileSync(SYSTEMS_CONFIG, SAMPLE_SYSTEMS_YAML_SINGLE);
      const { cmdConfigShow } = await import("../../src/commands/config.js");
      cmdConfigShow();

      const output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(output).toContain("IXORA_API_PORT");
      expect(output).toContain("9000");
      // Should not double-print under "Other"
      const otherIdx = output.indexOf("Other");
      if (otherIdx >= 0) {
        expect(output.slice(otherIdx)).not.toContain("IXORA_API_PORT");
      }
    });

    it("leaves out IXORA_AGENT_MODEL when .env does not set it", async () => {
      writeFileSync(ENV_FILE, "IXORA_PROFILE='full'\n");
      writeFileSync(SYSTEMS_CONFIG, SAMPLE_SYSTEMS_YAML_SINGLE);
      const { cmdConfigShow } = await import("../../src/commands/config.js");
      cmdConfigShow();

      const output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(output).not.toContain("IXORA_AGENT_MODEL");
      expect(output).not.toContain("anthropic:claude-sonnet-4-6");
      expect(output).toMatch(
        /IXORA_TEAM_MODEL\s+\(follows the default model: ixora models default\)/,
      );
    });

    it("prints a set IXORA_LEADER_MODEL once, under Model", async () => {
      writeFileSync(
        ENV_FILE,
        SAMPLE_ENV + "IXORA_LEADER_MODEL='anthropic:claude-opus-4-6'\n",
      );
      writeFileSync(SYSTEMS_CONFIG, SAMPLE_SYSTEMS_YAML_SINGLE);
      const { cmdConfigShow } = await import("../../src/commands/config.js");
      cmdConfigShow();

      const output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(output.match(/IXORA_LEADER_MODEL/g)).toHaveLength(1);
      expect(output.match(/anthropic:claude-opus-4-6/g)).toHaveLength(1);
    });

    it("shows a 'no instances configured' hint when ixora-systems.yaml is empty", async () => {
      writeFileSync(ENV_FILE, SAMPLE_ENV);
      // No SYSTEMS_CONFIG file written — simulate a partial install
      try {
        rmSync(SYSTEMS_CONFIG, { force: true });
      } catch {
        // not there, fine
      }
      const { cmdConfigShow } = await import("../../src/commands/config.js");
      cmdConfigShow();

      const output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(output).toContain("Instances");
      expect(output).toContain("no instances configured");
    });
  });

  describe("cmdConfigSet", () => {
    it("updates a key in the env file", async () => {
      writeFileSync(ENV_FILE, SAMPLE_ENV);
      const { cmdConfigSet } = await import("../../src/commands/config.js");
      await cmdConfigSet("IXORA_PROFILE", "security");

      const content = readFileSync(ENV_FILE, "utf-8");
      expect(content).toContain("IXORA_PROFILE='security'");
    });

    it("reads the value from --value-stdin", async () => {
      writeFileSync(ENV_FILE, SAMPLE_ENV);
      stdinSecretFn.mockResolvedValueOnce("sk-piped");
      const { cmdConfigSet } = await import("../../src/commands/config.js");
      await cmdConfigSet("OPENAI_API_KEY", undefined, { valueStdin: true });

      expect(stdinSecretFn).toHaveBeenCalledWith("--value-stdin");
      expect(readFileSync(ENV_FILE, "utf-8")).toContain("OPENAI_API_KEY='sk-piped'");
    });

    it("prompts for an omitted value, masked, in a terminal", async () => {
      writeFileSync(ENV_FILE, SAMPLE_ENV);
      const desc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
      Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
      promptSecretFn.mockResolvedValueOnce("sk-typed");
      try {
        const { cmdConfigSet } = await import("../../src/commands/config.js");
        await cmdConfigSet("OPENAI_API_KEY", undefined);
      } finally {
        if (desc) Object.defineProperty(process.stdin, "isTTY", desc);
        else delete (process.stdin as { isTTY?: boolean }).isTTY;
      }

      expect(promptSecretFn).toHaveBeenCalledWith("Value for OPENAI_API_KEY");
      expect(readFileSync(ENV_FILE, "utf-8")).toContain("OPENAI_API_KEY='sk-typed'");
    });

    it("without a value or a terminal, says to pipe it", async () => {
      writeFileSync(ENV_FILE, SAMPLE_ENV);
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
        throw new Error(`exit ${code}`);
      }) as never);
      const desc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
      Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
      try {
        const { cmdConfigSet } = await import("../../src/commands/config.js");
        await expect(cmdConfigSet("OPENAI_API_KEY", undefined)).rejects.toThrow("exit 1");
      } finally {
        if (desc) Object.defineProperty(process.stdin, "isTTY", desc);
        else delete (process.stdin as { isTTY?: boolean }).isTTY;
      }

      expect(errSpy.mock.calls.map((c) => String(c[0])).join("\n")).toContain("Pipe it with --value-stdin");
      expect(readFileSync(ENV_FILE, "utf-8")).not.toContain("OPENAI_API_KEY");
      errSpy.mockRestore();
      exitSpy.mockRestore();
    });

    describe("key and value validation", () => {
      let errSpy: ReturnType<typeof vi.spyOn>;
      let exitSpy: ReturnType<typeof vi.spyOn>;

      beforeEach(() => {
        promptSecretFn.mockClear();
        stdinSecretFn.mockClear();
        errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
          throw new Error(`exit ${code}`);
        }) as never);
      });

      afterEach(() => {
        errSpy.mockRestore();
        exitSpy.mockRestore();
      });

      const stderr = () => errSpy.mock.calls.map((c) => String(c[0])).join("\n");

      it.each(["BAD.KEY", "A-B", "1ABC", "A B", "KEY\n", ""])(
        "refuses the key %j and leaves .env untouched",
        async (key) => {
          writeFileSync(ENV_FILE, SAMPLE_ENV);
          const { cmdConfigSet } = await import("../../src/commands/config.js");
          await expect(cmdConfigSet(key, "value")).rejects.toThrow("exit 1");

          expect(stderr()).toContain("Invalid key");
          expect(readFileSync(ENV_FILE, "utf-8")).toBe(SAMPLE_ENV);
        },
      );

      it("refuses a single KEY=VALUE argument without echoing the value or prompting", async () => {
        writeFileSync(ENV_FILE, SAMPLE_ENV);
        const { cmdConfigSet } = await import("../../src/commands/config.js");
        await expect(cmdConfigSet("OPENAI_API_KEY=sk-secret", undefined)).rejects.toThrow("exit 1");

        const out = stderr();
        expect(out).toContain("separate arguments");
        expect(out).toContain("stack config set OPENAI_API_KEY <value>");
        expect(out).not.toContain("sk-secret");
        expect(promptSecretFn).not.toHaveBeenCalled();
        expect(readFileSync(ENV_FILE, "utf-8")).toBe(SAMPLE_ENV);
      });

      it("refuses KEY=VALUE even when a value argument follows", async () => {
        writeFileSync(ENV_FILE, SAMPLE_ENV);
        const { cmdConfigSet } = await import("../../src/commands/config.js");
        await expect(cmdConfigSet("IXORA_PROFILE=security", "security")).rejects.toThrow("exit 1");

        expect(stderr()).toContain("separate arguments");
        expect(readFileSync(ENV_FILE, "utf-8")).toBe(SAMPLE_ENV);
      });

      it("never echoes the value after = in an invalid key either", async () => {
        writeFileSync(ENV_FILE, SAMPLE_ENV);
        const { cmdConfigSet } = await import("../../src/commands/config.js");
        await expect(cmdConfigSet("BAD.KEY=sk-secret", undefined)).rejects.toThrow("exit 1");

        expect(stderr()).toContain("Invalid key 'BAD.KEY'");
        expect(stderr()).not.toContain("sk-secret");
      });

      it("validates the key before --secret touches the keyring or the value", async () => {
        writeFileSync(ENV_FILE, SAMPLE_ENV);
        const { cmdConfigSet } = await import("../../src/commands/config.js");
        await expect(
          cmdConfigSet("BAD.KEY", undefined, { secret: true, valueStdin: true }),
        ).rejects.toThrow("exit 1");

        expect(stderr()).toContain("Invalid key");
        expect(stdinSecretFn).not.toHaveBeenCalled();
        expect(readFileSync(ENV_FILE, "utf-8")).toBe(SAMPLE_ENV);
      });

      it.each(["_PRIVATE", "lower_case", "OLLAMA_HOST", "K9"])("accepts the key %j", async (key) => {
        writeFileSync(ENV_FILE, SAMPLE_ENV);
        const { cmdConfigSet } = await import("../../src/commands/config.js");
        await cmdConfigSet(key, "v");

        expect(readFileSync(ENV_FILE, "utf-8")).toContain(`${key}='v'`);
        expect(exitSpy).not.toHaveBeenCalled();
      });

      it("keeps a value containing = intact when the key is a separate argument", async () => {
        writeFileSync(ENV_FILE, SAMPLE_ENV);
        const { cmdConfigSet } = await import("../../src/commands/config.js");
        await cmdConfigSet("IXORA_ENDPOINTS", "a=http://x?b=c");

        expect(readFileSync(ENV_FILE, "utf-8")).toContain("IXORA_ENDPOINTS='a=http://x?b=c'");
      });

      it.each(["sk-one\nsk-two", "sk-one\rsk-two", "sk-one\r\nsk-two", "sk-one\n\n"])(
        "refuses the value %j without echoing it and leaves .env untouched",
        async (value) => {
          writeFileSync(ENV_FILE, SAMPLE_ENV);
          const { cmdConfigSet } = await import("../../src/commands/config.js");
          await expect(cmdConfigSet("OPENAI_API_KEY", value)).rejects.toThrow("exit 1");

          const out = stderr();
          expect(out).toContain("contains a line break");
          expect(out).toContain("--secret");
          expect(out).not.toContain("sk-one");
          expect(readFileSync(ENV_FILE, "utf-8")).toBe(SAMPLE_ENV);
        },
      );

      it("refuses a multi-line value piped with --value-stdin", async () => {
        writeFileSync(ENV_FILE, SAMPLE_ENV);
        stdinSecretFn.mockResolvedValueOnce("sk-one\nsk-two");
        const { cmdConfigSet } = await import("../../src/commands/config.js");
        await expect(
          cmdConfigSet("OPENAI_API_KEY", undefined, { valueStdin: true }),
        ).rejects.toThrow("exit 1");

        expect(stderr()).toContain("contains a line break");
        expect(readFileSync(ENV_FILE, "utf-8")).toBe(SAMPLE_ENV);
      });

      it("stores a multi-line value with --secret: .env holds only the one-line reference", async () => {
        writeFileSync(ENV_FILE, SAMPLE_ENV);
        const pem = "-----BEGIN KEY-----\nabc\n-----END KEY-----";
        stdinSecretFn.mockResolvedValueOnce(pem);
        sealSecretFn.mockReturnValueOnce("ref+keyring://TLS_KEY");
        const { cmdConfigSet } = await import("../../src/commands/config.js");
        await cmdConfigSet("TLS_KEY", undefined, { secret: true, valueStdin: true });

        expect(sealSecretFn).toHaveBeenCalledWith("TLS_KEY", pem);
        expect(readFileSync(ENV_FILE, "utf-8")).toContain("TLS_KEY='ref+keyring://TLS_KEY'");
        expect(exitSpy).not.toHaveBeenCalled();
      });
    });
  });
});
