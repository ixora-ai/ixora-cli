import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { envGet, envGetResolved, updateEnvKey } from "../../src/lib/env.js";
import { SAMPLE_ENV } from "../helpers/fixtures.js";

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

  describe("updateEnvKey", () => {
    it("creates a missing config dir 0700 and the file 0600", () => {
      const { statSync } = require("node:fs");
      const dir = join(mkdtempSync(join(tmpdir(), "ixora-env-dir-")), "cfg");
      const file = join(dir, ".env");

      updateEnvKey("SYSTEM_PROD_AGENTOS_KEY", "ixp_secret", file);

      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    });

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

    it.each(["a\nb", "a\rb", "a\r\nb"])("refuses the value %j, which would span lines, and writes nothing", (value) => {
      writeFileSync(envFile, SAMPLE_ENV);
      expect(() => updateEnvKey("X", value, envFile)).toThrow("contains a line break");
      expect(readFileSync(envFile, "utf-8")).toBe(SAMPLE_ENV);

      const newFile = join(tmpDir, "never", ".env");
      expect(() => updateEnvKey("X", value, newFile)).toThrow("contains a line break");
      expect(existsSync(newFile)).toBe(false);
    });

    it("never echoes the refused value", () => {
      expect(() => updateEnvKey("X", "sk-one\nsk-two", envFile)).toThrow(
        expect.objectContaining({ message: expect.not.stringContaining("sk-one") }),
      );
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

});
