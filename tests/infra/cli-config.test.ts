import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeEach, describe, it, expect, vi } from "vitest";

// Isolate the on-disk config so the test never touches the real ~/.ixora.
const { tmp } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require("node:os") as typeof import("node:os");
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");
  return { tmp: fs.mkdtempSync(path.join(os.tmpdir(), "ixora-infra-cfg-")) };
});

vi.mock("../../src/infra/constants.js", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    INFRA_CONFIG_DIR: tmp,
    INFRA_CONFIG_FILE: join(tmp, "config.json"),
  };
});

const { IxoraInfraConfig } = await import("../../src/infra/cli-config.js");

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  // Clear any persisted state between tests.
  try {
    rmSync(join(tmp, "config.json"), { force: true });
  } catch {
    // ignore
  }
});

describe("IxoraInfraConfig persistence", () => {
  it("saves and reloads the active dir + workspace map", () => {
    const ws = mkdtempSync(join(tmpdir(), "ws-"));
    const cfg = new IxoraInfraConfig();
    cfg.createOrUpdateInfraConfig(ws, true);
    expect(cfg.activeInfraDir).toBe(ws);

    const reloaded = IxoraInfraConfig.fromSavedConfig();
    expect(reloaded).not.toBeNull();
    expect(reloaded?.activeInfraDir).toBe(ws);
    expect(reloaded?.getInfraConfigByPath(ws)?.infraRootPath).toBe(ws);

    const onDisk = JSON.parse(readFileSync(join(tmp, "config.json"), "utf8"));
    expect(onDisk.active_infra_dir).toBe(ws);
    expect(onDisk.infra_config_map[ws].infraRootPath).toBe(ws);
    rmSync(ws, { recursive: true, force: true });
  });

  it("looks up a workspace by directory basename", () => {
    const ws = mkdtempSync(join(tmpdir(), "named-ws-"));
    const cfg = new IxoraInfraConfig();
    cfg.addNewInfraToConfig(ws);
    const base = ws.split("/").pop() as string;
    expect(cfg.getInfraConfigByDirName(base)?.infraRootPath).toBe(ws);
    rmSync(ws, { recursive: true, force: true });
  });

  it("unsets the active dir when the active workspace is deleted", () => {
    const ws = mkdtempSync(join(tmpdir(), "del-ws-"));
    const cfg = new IxoraInfraConfig();
    cfg.createOrUpdateInfraConfig(ws, true);
    cfg.deleteInfra(ws);
    expect(cfg.activeInfraDir).toBeNull();
    expect(cfg.getActiveInfraConfig()).toBeNull();
    rmSync(ws, { recursive: true, force: true });
  });
});
