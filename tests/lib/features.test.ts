import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  FEATURE_NAMES,
  GATED_FEATURES,
  isValidFeatureName,
  parseEnvBool,
  readFeatureConfig,
  resolveFeature,
  isFeatureEnabled,
  setFeatureFlag,
} from "../../src/lib/features.js";

const ENV_KEYS = FEATURE_NAMES.map((n) => GATED_FEATURES[n].env);

describe("features lib", () => {
  let tmpDir: string;
  let cfg: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "ixora-feat-"));
    cfg = join(tmpDir, "config.yaml");
    for (const k of ENV_KEYS) delete process.env[k];
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    for (const k of ENV_KEYS) delete process.env[k];
  });

  describe("parseEnvBool", () => {
    it("treats 1/true/yes/on (any case) as truthy", () => {
      for (const v of ["1", "true", "TRUE", "Yes", "on", " On "]) {
        expect(parseEnvBool(v)).toBe(true);
      }
    });
    it("treats everything else as falsy", () => {
      for (const v of ["0", "false", "no", "off", "nope", "2"]) {
        expect(parseEnvBool(v)).toBe(false);
      }
    });
  });

  describe("isValidFeatureName", () => {
    it("accepts the gated names and rejects others", () => {
      expect(isValidFeatureName("workflows")).toBe(true);
      expect(isValidFeatureName("schedules")).toBe(true);
      expect(isValidFeatureName("workspace")).toBe(false);
      expect(isValidFeatureName("agents")).toBe(false);
      expect(isValidFeatureName("toString")).toBe(false);
    });
  });

  describe("readFeatureConfig", () => {
    it("returns {} for a missing file", () => {
      expect(readFeatureConfig(cfg)).toEqual({});
    });
    it("reads only boolean feature keys", () => {
      writeFileSync(cfg, "features:\n  workflows: true\n  evals: false\n  bogus: true\n");
      expect(readFeatureConfig(cfg)).toEqual({ workflows: true, evals: false });
    });
    it("returns {} for malformed YAML without throwing", () => {
      writeFileSync(cfg, "features: : : not yaml\n  - [\n");
      expect(readFeatureConfig(cfg)).toEqual({});
    });
  });

  describe("resolveFeature precedence", () => {
    it("defaults to off", () => {
      expect(resolveFeature("workflows", cfg)).toEqual({
        enabled: false,
        source: "default",
      });
    });
    it("reads config when no env override", () => {
      setFeatureFlag("workflows", true, cfg);
      expect(resolveFeature("workflows", cfg)).toEqual({
        enabled: true,
        source: "config",
      });
    });
    it("env override wins over config (on over off)", () => {
      setFeatureFlag("workflows", false, cfg);
      process.env.IXORA_FEATURE_WORKFLOWS = "1";
      expect(resolveFeature("workflows", cfg)).toEqual({
        enabled: true,
        source: "env",
      });
    });
    it("env override wins over config (off over on)", () => {
      setFeatureFlag("workflows", true, cfg);
      process.env.IXORA_FEATURE_WORKFLOWS = "0";
      expect(resolveFeature("workflows", cfg)).toEqual({
        enabled: false,
        source: "env",
      });
    });
    it("treats an empty env value as unset (falls through to config)", () => {
      setFeatureFlag("workflows", true, cfg);
      process.env.IXORA_FEATURE_WORKFLOWS = "";
      expect(resolveFeature("workflows", cfg)).toEqual({
        enabled: true,
        source: "config",
      });
    });
    it("isFeatureEnabled mirrors resolveFeature.enabled", () => {
      expect(isFeatureEnabled("evals", cfg)).toBe(false);
      setFeatureFlag("evals", true, cfg);
      expect(isFeatureEnabled("evals", cfg)).toBe(true);
    });
  });

  describe("setFeatureFlag", () => {
    it("creates the file (mode 0600) and persists the flag", () => {
      setFeatureFlag("workflows", true, cfg);
      expect(readFeatureConfig(cfg)).toEqual({ workflows: true });
      expect(statSync(cfg).mode & 0o777).toBe(0o600);
    });
    it("updates one key while leaving others intact", () => {
      setFeatureFlag("workflows", true, cfg);
      setFeatureFlag("schedules", true, cfg);
      setFeatureFlag("workflows", false, cfg);
      expect(readFeatureConfig(cfg)).toEqual({
        workflows: false,
        schedules: true,
      });
    });
    it("round-trips through a human-readable header", () => {
      setFeatureFlag("approvals", true, cfg);
      expect(readFileSync(cfg, "utf-8")).toContain("# Ixora CLI configuration");
    });
  });
});
