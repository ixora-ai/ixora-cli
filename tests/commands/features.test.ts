import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Command } from "commander";
import {
  cmdFeaturesList,
  cmdFeaturesEnable,
  cmdFeaturesDisable,
} from "../../src/commands/features.js";
import { readFeatureConfig } from "../../src/lib/features.js";

const ENV_KEYS = [
  "IXORA_FEATURE_WORKFLOWS",
  "IXORA_FEATURE_EVALS",
  "IXORA_FEATURE_APPROVALS",
  "IXORA_FEATURE_SCHEDULES",
];

/** Capture stdout/stderr/exit around a (possibly process.exit-ing) call. */
function capture(fn: () => void): {
  stdout: string;
  stderr: string;
  exited?: number;
} {
  const out: string[] = [];
  const errLines: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...a) => {
    out.push(a.join(" "));
  });
  const stdoutSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation(((s: unknown) => {
      out.push(String(s));
      return true;
    }) as never);
  const errSpy = vi.spyOn(console, "error").mockImplementation((...a) => {
    errLines.push(a.join(" "));
  });
  const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
    throw new Error("__exit__");
  }) as never);
  let exited: number | undefined;
  try {
    fn();
  } catch (e) {
    if ((e as Error).message !== "__exit__") throw e;
    exited = exitSpy.mock.calls[0]?.[0] as number;
  } finally {
    log.mockRestore();
    stdoutSpy.mockRestore();
    errSpy.mockRestore();
    exitSpy.mockRestore();
  }
  return {
    stdout: out.join("\n"),
    stderr: errLines.join("\n"),
    exited,
  };
}

describe("features command", () => {
  let tmpDir: string;
  let cfg: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "ixora-featcmd-"));
    cfg = join(tmpDir, "config.yaml");
    for (const k of ENV_KEYS) delete process.env[k];
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    for (const k of ENV_KEYS) delete process.env[k];
  });

  it("list emits a {data:[...]} JSON envelope with every feature off by default", () => {
    const { stdout } = capture(() => cmdFeaturesList(new Command(), cfg));
    const parsed = JSON.parse(stdout);
    expect(parsed.data).toHaveLength(5);
    for (const row of parsed.data) {
      expect(row.enabled).toBe(false);
      expect(row.source).toBe("default");
    }
    expect(parsed.data.map((r: { feature: string }) => r.feature)).toEqual([
      "workflows",
      "evals",
      "approvals",
      "schedules",
      "workspace",
    ]);
  });

  it("enable persists the flag and list reflects config source", () => {
    capture(() => cmdFeaturesEnable(["workflows"], cfg));
    expect(readFeatureConfig(cfg)).toEqual({ workflows: true });
    const { stdout } = capture(() => cmdFeaturesList(new Command(), cfg));
    const row = JSON.parse(stdout).data.find(
      (r: { feature: string }) => r.feature === "workflows",
    );
    expect(row).toMatchObject({ enabled: true, source: "config" });
  });

  it("disable reverses enable", () => {
    capture(() => cmdFeaturesEnable(["evals"], cfg));
    capture(() => cmdFeaturesDisable(["evals"], cfg));
    expect(readFeatureConfig(cfg)).toEqual({ evals: false });
  });

  it("enable accepts multiple names", () => {
    capture(() => cmdFeaturesEnable(["workflows", "schedules"], cfg));
    expect(readFeatureConfig(cfg)).toEqual({
      workflows: true,
      schedules: true,
    });
  });

  it("rejects an unknown feature with exit 1", () => {
    const { exited, stderr } = capture(() =>
      cmdFeaturesEnable(["bogus"], cfg),
    );
    expect(exited).toBe(1);
    expect(stderr).toContain("Unknown feature 'bogus'");
    expect(stderr).toContain(
      "workflows, evals, approvals, schedules, workspace",
    );
  });

  it("rejects an empty name list with a pointer to `features list`", () => {
    const { exited, stderr } = capture(() => cmdFeaturesEnable([], cfg));
    expect(exited).toBe(1);
    expect(stderr).toContain("Specify at least one feature");
    expect(stderr).toContain("ixora features list");
  });

  it("warns when an env override shadows a config enable", () => {
    process.env.IXORA_FEATURE_WORKFLOWS = "0";
    const { stdout, stderr } = capture(() =>
      cmdFeaturesEnable(["workflows"], cfg),
    );
    // config is written true...
    expect(readFeatureConfig(cfg)).toEqual({ workflows: true });
    // ...but the user is warned the env var keeps it off.
    const combined = `${stdout}\n${stderr}`;
    expect(combined).toContain("IXORA_FEATURE_WORKFLOWS");
  });
});
