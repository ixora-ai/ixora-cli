import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  envGet,
  envGetResolved,
  getSecretPassthroughKeys,
  writeEnvFile,
  updateEnvKey,
  writeApiEnvFile,
  getApiPortBase,
  type EnvConfig,
} from "../../src/lib/env.js";
import { DEFAULT_API_PORT } from "../../src/lib/constants.js";
import { SAMPLE_ENV, SAMPLE_ENV_WITH_EXTRAS } from "../helpers/fixtures.js";

describe("env", () => {
  let tmpDir: string;
  let envFile: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "ixora-test-"));
    envFile = join(tmpDir, ".env");
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("envGet", () => {
    it("returns empty string for missing file", () => {
      expect(envGet("MISSING_KEY", envFile)).toBe("");
    });

    it("reads a simple key=value", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      expect(envGet("IXORA_PROFILE", envFile)).toBe("full");
    });

    it("reads single-quoted values", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      expect(envGet("IXORA_AGENT_MODEL", envFile)).toBe(
        "anthropic:claude-sonnet-4-6",
      );
    });

    it("reads double-quoted values", () => {
      writeFileSync(envFile, `MY_KEY="hello world"\n`);
      expect(envGet("MY_KEY", envFile)).toBe("hello world");
    });

    it("returns empty string for missing key", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      expect(envGet("NONEXISTENT", envFile)).toBe("");
    });

    it("handles keys without quotes", () => {
      writeFileSync(envFile, "PLAIN=value123\n");
      expect(envGet("PLAIN", envFile)).toBe("value123");
    });

    it("does not match partial key names", () => {
      writeFileSync(envFile, "MY_KEY='val'\nMY_KEY_2='other'\n");
      expect(envGet("MY_KEY", envFile)).toBe("val");
    });
  });

  describe("writeEnvFile", () => {
    it("writes all config keys", () => {
      const config: EnvConfig = {
        agentModel: "anthropic:claude-sonnet-4-6",
        apiKeyVar: "ANTHROPIC_API_KEY",
        apiKeyValue: "sk-test",
        profile: "full",
        version: "latest",
      };

      writeEnvFile(config, envFile);
      const content = readFileSync(envFile, "utf-8");

      expect(content).toContain(
        "IXORA_AGENT_MODEL='anthropic:claude-sonnet-4-6'",
      );
      // Only the single base model is written at install; team-member and
      // team-leader overrides are opt-in later via `stack models set`.
      expect(content).not.toContain("IXORA_TEAM_MODEL");
      expect(content).toContain("ANTHROPIC_API_KEY='sk-test'");
      expect(content).toContain("IXORA_PROFILE='full'");
      expect(content).toContain("IXORA_VERSION='latest'");
      // The CLI never writes IBM i credentials: sign-ons are stored on the
      // instance (`ixora connections add`).
      expect(content).not.toContain("DB2i_");
      expect(content).not.toContain("SYSTEM_DEFAULT_");
    });

    it("writes ollama host when provided", () => {
      const config: EnvConfig = {
        agentModel: "ollama:llama3.1",
        ollamaHost: "http://localhost:11434",
        profile: "full",
        version: "latest",
      };

      writeEnvFile(config, envFile);
      const content = readFileSync(envFile, "utf-8");
      expect(content).toContain("OLLAMA_HOST='http://localhost:11434'");
    });

    it("writes openai base url and provider kind when provided", () => {
      const config: EnvConfig = {
        agentModel: "openai:llama3.1",
        apiKeyVar: "OPENAI_API_KEY",
        apiKeyValue: "sk-test",
        openaiBaseUrl: "http://host.docker.internal:8000/v1",
        modelProviderKind: "openai-compatible",
        profile: "full",
        version: "latest",
      };

      writeEnvFile(config, envFile);
      const content = readFileSync(envFile, "utf-8");
      expect(content).toContain(
        "IXORA_OPENAI_BASE_URL='http://host.docker.internal:8000/v1'",
      );
      expect(content).toContain("IXORA_MODEL_PROVIDER='openai-compatible'");
      expect(content).toContain("IXORA_AGENT_MODEL='openai:llama3.1'");
    });

    it("drops openai base url and provider kind when omitted on reconfigure", () => {
      // Seed with openai-compatible config
      const initial: EnvConfig = {
        agentModel: "openai:llama3.1",
        openaiBaseUrl: "http://host.docker.internal:8000/v1",
        modelProviderKind: "openai-compatible",
        profile: "full",
        version: "latest",
      };
      writeEnvFile(initial, envFile);

      // Reconfigure: switch to anthropic, omit openai-compat fields
      const next: EnvConfig = {
        agentModel: "anthropic:claude-sonnet-4-6",
        apiKeyVar: "ANTHROPIC_API_KEY",
        apiKeyValue: "sk-ant-test",
        profile: "full",
        version: "latest",
      };
      writeEnvFile(next, envFile);

      const content = readFileSync(envFile, "utf-8");
      expect(content).not.toContain("IXORA_OPENAI_BASE_URL");
      expect(content).not.toContain("IXORA_MODEL_PROVIDER");
      expect(content).toContain(
        "IXORA_AGENT_MODEL='anthropic:claude-sonnet-4-6'",
      );
    });

    it("preserves extra user keys", () => {
      writeFileSync(envFile, SAMPLE_ENV_WITH_EXTRAS);

      const config: EnvConfig = {
        agentModel: "anthropic:claude-sonnet-4-6",
        profile: "security",
        version: "v1.0.0",
      };

      writeEnvFile(config, envFile);
      const content = readFileSync(envFile, "utf-8");

      expect(content).toContain("CUSTOM_VAR='custom_value'");
      expect(content).toContain("RAG_API_URL='http://rag.example.com'");
    });

    it("reconfigure keeps the keys the new config does not set", () => {
      writeFileSync(
        envFile,
        [
          "IXORA_AGENT_MODEL='openai:gpt-4o'",
          "OPENAI_API_KEY='sk-openai-embeddings'",
          "GOOGLE_API_KEY='g-key'",
          "ANTHROPIC_API_KEY='sk-ant-old'",
          "IXORA_API_PORT='9000'",
          "IXORA_TEAM_MODEL='openai:gpt-4o-mini'",
          "IXORA_LEADER_MODEL='openai:gpt-4o'",
          "IXORA_CONTEXT_PROVIDER_MODEL='openai:gpt-4o-mini'",
          "IXORA_VERSION='v1.0.0'",
          "",
        ].join("\n"),
      );

      writeEnvFile(
        {
          agentModel: "anthropic:claude-sonnet-4-6",
          apiKeyVar: "ANTHROPIC_API_KEY",
          apiKeyValue: "sk-ant-new",
          profile: "full",
          version: "v1.1.0",
        },
        envFile,
      );
      const content = readFileSync(envFile, "utf-8");

      expect(content).toContain("OPENAI_API_KEY='sk-openai-embeddings'");
      expect(content).toContain("GOOGLE_API_KEY='g-key'");
      expect(content).toContain("IXORA_API_PORT='9000'");
      expect(content).toContain("IXORA_TEAM_MODEL='openai:gpt-4o-mini'");
      expect(content).toContain("IXORA_LEADER_MODEL='openai:gpt-4o'");
      expect(content).toContain(
        "IXORA_CONTEXT_PROVIDER_MODEL='openai:gpt-4o-mini'",
      );
      // What the config sets is written once, with its new value.
      expect(content.match(/^ANTHROPIC_API_KEY=/gm)).toHaveLength(1);
      expect(content).toContain("ANTHROPIC_API_KEY='sk-ant-new'");
      expect(content.match(/^IXORA_AGENT_MODEL=/gm)).toHaveLength(1);
      expect(content.match(/^IXORA_VERSION=/gm)).toHaveLength(1);
      expect(content).toContain("IXORA_VERSION='v1.1.0'");
    });

    it("escapes single quotes in values", () => {
      const config: EnvConfig = {
        agentModel: "test",
        apiKeyVar: "ANTHROPIC_API_KEY",
        apiKeyValue: "key'with'quotes",
        profile: "full",
        version: "latest",
      };

      writeEnvFile(config, envFile);
      const content = readFileSync(envFile, "utf-8");
      expect(content).toContain("key'\\''with'\\''quotes");
    });

    it("sets file permissions to 600", () => {
      const config: EnvConfig = {
        agentModel: "test",
        profile: "full",
        version: "latest",
      };

      writeEnvFile(config, envFile);
      const { statSync } = require("node:fs");
      const stats = statSync(envFile);
      expect(stats.mode & 0o777).toBe(0o600);
    });
  });

  describe("updateEnvKey", () => {
    it("updates existing key in place", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      updateEnvKey("IXORA_PROFILE", "security", envFile);

      const content = readFileSync(envFile, "utf-8");
      expect(content).toContain("IXORA_PROFILE='security'");
      expect(content).not.toContain("IXORA_PROFILE='full'");
    });

    it("appends new key", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      updateEnvKey("NEW_KEY", "new_value", envFile);

      const content = readFileSync(envFile, "utf-8");
      expect(content).toContain("NEW_KEY='new_value'");
    });

    it("creates file if it does not exist", () => {
      const newFile = join(tmpDir, "subdir", ".env");
      updateEnvKey("MY_KEY", "my_value", newFile);

      const content = readFileSync(newFile, "utf-8");
      expect(content).toContain("MY_KEY='my_value'");
    });

    it("preserves other keys when updating", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      updateEnvKey("IXORA_PROFILE", "knowledge", envFile);

      expect(envGet("IXORA_AGENT_MODEL", envFile)).toBe(
        "anthropic:claude-sonnet-4-6",
      );
      expect(envGet("IXORA_VERSION", envFile)).toBe("latest");
    });

    it("escapes single quotes in values", () => {
      writeFileSync(envFile, "KEY='old'\n");
      updateEnvKey("KEY", "new'val", envFile);

      const content = readFileSync(envFile, "utf-8");
      expect(content).toContain("new'\\''val");
    });
  });

  describe("removeEnvKey", () => {
    it("removes a key from the env file", async () => {
      writeFileSync(envFile, SAMPLE_ENV + "OLLAMA_HOST='http://localhost:11434'\n");
      const { removeEnvKey } = await import("../../src/lib/env.js");
      removeEnvKey("OLLAMA_HOST", envFile);

      const content = readFileSync(envFile, "utf-8");
      expect(content).not.toContain("OLLAMA_HOST");
      expect(content).toContain("IXORA_AGENT_MODEL");
      expect(content).toContain("IXORA_PROFILE");
    });

    it("does nothing when key does not exist", async () => {
      writeFileSync(envFile, SAMPLE_ENV);
      const { removeEnvKey } = await import("../../src/lib/env.js");
      removeEnvKey("NONEXISTENT_KEY", envFile);

      const content = readFileSync(envFile, "utf-8");
      expect(content).toContain("IXORA_AGENT_MODEL");
    });

    it("does nothing when file does not exist", async () => {
      const { removeEnvKey } = await import("../../src/lib/env.js");
      removeEnvKey("SOME_KEY", join(tmpDir, "nonexistent", ".env"));
    });
  });

  describe("writeApiEnvFile", () => {
    let outFile: string;

    beforeEach(() => {
      outFile = join(tmpDir, "api.env");
    });

    it("passes app-level keys through unquoted", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeApiEnvFile(envFile, outFile);

      const content = readFileSync(outFile, "utf-8");
      expect(content).toContain(
        "IXORA_AGENT_MODEL=anthropic:claude-sonnet-4-6",
      );
      expect(content).toContain(
        "ANTHROPIC_API_KEY=sk-ant-api03-test1234567890",
      );
    });

    it("passes unknown user-set keys through (the headline feature)", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      updateEnvKey("IXORA_BRAND_NEW_OPTION", "hello", envFile);
      writeApiEnvFile(envFile, outFile);

      const content = readFileSync(outFile, "utf-8");
      expect(content).toContain("IXORA_BRAND_NEW_OPTION=hello");
    });

    it("excludes SYSTEM_* keys (the admin token never reaches a container)", () => {
      writeFileSync(
        envFile,
        `${SAMPLE_ENV}SYSTEM_DEFAULT_AGENTOS_KEY='ixp_admintoken'\n`,
      );
      writeApiEnvFile(envFile, outFile);

      const content = readFileSync(outFile, "utf-8");
      expect(content).not.toContain("SYSTEM_");
      expect(content).not.toContain("ixp_admintoken");
    });

    it("excludes CLI-internal keys", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeApiEnvFile(envFile, outFile);

      const content = readFileSync(outFile, "utf-8");
      expect(content).not.toContain("IXORA_PROFILE");
      expect(content).not.toContain("IXORA_VERSION");
    });

    it("excludes CLI targeting and runtime state", () => {
      writeFileSync(
        envFile,
        "IXORA_DEFAULT_INSTANCE='prod'\nIXORA_DEFAULT_SYSTEM='prod'\nIXORA_RUNTIME='podman'\nKEEP_ME='1'\n",
      );
      writeApiEnvFile(envFile, outFile);

      const content = readFileSync(outFile, "utf-8");
      expect(content).not.toContain("IXORA_DEFAULT_INSTANCE");
      expect(content).not.toContain("IXORA_DEFAULT_SYSTEM");
      expect(content).not.toContain("IXORA_RUNTIME");
      expect(content).toContain("KEEP_ME=1");
    });

    it("recovers raw values from shell-style single-quote escaping", () => {
      updateEnvKey("MY_PASS", "it's$weird #value", envFile);
      writeApiEnvFile(envFile, outFile);

      const content = readFileSync(outFile, "utf-8");
      expect(content).toContain("MY_PASS=it's$weird #value");
    });

    it("skips comments and blank lines, writes header + trailing newline", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeApiEnvFile(envFile, outFile);

      const content = readFileSync(outFile, "utf-8");
      expect(content.startsWith("# Auto-generated from .env")).toBe(true);
      expect(content.endsWith("\n")).toBe(true);
      expect(content).not.toContain("# Model provider");
      expect(content).not.toMatch(/\n\n.*=/);
    });

    it("writes an empty (header-only) file when .env is missing", () => {
      writeApiEnvFile(join(tmpDir, "nonexistent", ".env"), outFile);

      const content = readFileSync(outFile, "utf-8");
      expect(content).toContain("# Auto-generated from .env");
      expect(content).not.toMatch(/^[^#\n]+=/m);
    });

    it("sets file permissions to 600", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeApiEnvFile(envFile, outFile);

      const { statSync } = require("node:fs");
      const stats = statSync(outFile);
      expect(stats.mode & 0o777).toBe(0o600);
    });

    it("excludes secret references (delivered via interpolation, not disk)", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      updateEnvKey("MY_TOKEN", "ref+keyring://MY_TOKEN", envFile);
      writeApiEnvFile(envFile, outFile);

      const content = readFileSync(outFile, "utf-8");
      expect(content).not.toContain("MY_TOKEN");
      expect(content).not.toContain("ref+keyring");
    });

    it("excludes the GHCR pull token even in plaintext form", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      updateEnvKey("GHCR_TOKEN", "ghp_plaintextsecret", envFile);
      updateEnvKey("GHCR_TOKEN_EXPIRES", "2026-10-31", envFile);
      writeApiEnvFile(envFile, outFile);

      const content = readFileSync(outFile, "utf-8");
      expect(content).not.toContain("GHCR_TOKEN");
      expect(content).not.toContain("ghp_plaintextsecret");
    });
  });

  describe("envGetResolved", () => {
    it("returns plaintext values unchanged", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      expect(envGetResolved("IXORA_PROFILE", envFile)).toBe("full");
      expect(envGetResolved("MISSING", envFile)).toBe("");
    });

    it("resolves references through their backend", () => {
      updateEnvKey("MY_KEY", "ref+cmd://echo resolved-value", envFile);
      expect(envGetResolved("MY_KEY", envFile)).toBe("resolved-value");
    });

    it("throws an actionable error naming the key and ref", () => {
      updateEnvKey("MY_KEY", "ref+cmd://exit 7", envFile);
      expect(() => envGetResolved("MY_KEY", envFile)).toThrow(
        /cannot resolve MY_KEY \(ref\+cmd:\/\/exit 7\)/,
      );
    });
  });

  describe("getSecretPassthroughKeys", () => {
    it("returns ref-valued app keys, excluding SYSTEM_* and CLI-only keys", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      updateEnvKey("MY_TOKEN", "ref+keyring://MY_TOKEN", envFile);
      updateEnvKey("SYSTEM_PROD_PASS", "ref+keyring://SYSTEM_PROD_PASS", envFile);
      updateEnvKey("IXORA_VERSION", "ref+keyring://nope", envFile);

      expect(getSecretPassthroughKeys(envFile)).toEqual(["MY_TOKEN"]);
    });

    it("drops keys that are not valid env identifiers", () => {
      writeFileSync(
        envFile,
        "WEIRD KEY='ref+keyring://x'\nOK_KEY='ref+keyring://y'\n",
      );
      expect(getSecretPassthroughKeys(envFile)).toEqual(["OK_KEY"]);
    });

    it("never passes the GHCR pull token through to compose interpolation", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      updateEnvKey("GHCR_TOKEN", "ref+keyring://GHCR_TOKEN", envFile);
      expect(getSecretPassthroughKeys(envFile)).toEqual([]);
    });
  });

  describe("getApiPortBase", () => {
    it("returns DEFAULT_API_PORT when IXORA_API_PORT is unset", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      expect(getApiPortBase(envFile)).toBe(DEFAULT_API_PORT);
    });

    it("returns DEFAULT_API_PORT when env file is missing", () => {
      expect(getApiPortBase(join(tmpDir, "nonexistent", ".env"))).toBe(
        DEFAULT_API_PORT,
      );
    });

    it("returns the configured port when valid", () => {
      writeFileSync(envFile, SAMPLE_ENV + "IXORA_API_PORT='9000'\n");
      expect(getApiPortBase(envFile)).toBe(9000);
    });

    it("falls back to default and warns when value is non-numeric", () => {
      writeFileSync(envFile, SAMPLE_ENV + "IXORA_API_PORT='not-a-port'\n");
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(getApiPortBase(envFile)).toBe(DEFAULT_API_PORT);
      expect(warnSpy).toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it("falls back to default when value is below privileged-port boundary", () => {
      writeFileSync(envFile, SAMPLE_ENV + "IXORA_API_PORT='80'\n");
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(getApiPortBase(envFile)).toBe(DEFAULT_API_PORT);
      warnSpy.mockRestore();
    });

    it("falls back to default when value exceeds 65535", () => {
      writeFileSync(envFile, SAMPLE_ENV + "IXORA_API_PORT='99999'\n");
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(getApiPortBase(envFile)).toBe(DEFAULT_API_PORT);
      warnSpy.mockRestore();
    });
  });
});
