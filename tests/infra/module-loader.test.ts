import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, it, expect } from "vitest";

import {
  findResourceFiles,
  importWorkspaceModule,
} from "../../src/infra/module-loader.js";
import { InfraConfig } from "../../src/infra/config.js";

let root: string;
let infraDir: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ixora-infra-loader-"));
  infraDir = join(root, "infra");
  mkdirSync(join(infraDir, "ignore"), { recursive: true });
  mkdirSync(join(infraDir, "node_modules"), { recursive: true });

  writeFileSync(join(infraDir, "group.mjs"), "export const x = 1;\n");
  writeFileSync(join(infraDir, "notes.txt"), "not a module\n");
  writeFileSync(join(infraDir, "types.d.ts"), "export type T = number;\n");
  writeFileSync(join(infraDir, "ignore", "skip.mjs"), "export const y = 2;\n");
  writeFileSync(join(infraDir, "node_modules", "dep.mjs"), "export const z = 3;\n");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("findResourceFiles", () => {
  it("includes supported modules and skips ignored dirs, .txt and .d.ts", () => {
    const files = findResourceFiles(infraDir).map((f) => f.replace(`${infraDir}/`, ""));
    expect(files).toEqual(["group.mjs"]);
  });
});

describe("importWorkspaceModule", () => {
  it("imports a .mjs workspace module natively", async () => {
    const mod = await importWorkspaceModule(join(infraDir, "group.mjs"));
    expect(mod.x).toBe(1);
  });
});

describe("InfraConfig.getResources", () => {
  it("collects enabled branded InfraResources, filtered by env/infra", async () => {
    const wsRoot = mkdtempSync(join(tmpdir(), "ixora-infra-ws-"));
    const ws = join(wsRoot, "infra");
    mkdirSync(ws, { recursive: true });
    writeFileSync(
      join(ws, "resources.mjs"),
      [
        "export const dev = { __infraKind: 'resources', enabled: true, env: 'dev', infra: 'docker', setInfraSettings() {} };",
        "export const prd = { __infraKind: 'resources', enabled: true, env: 'prd', infra: 'docker', setInfraSettings() {} };",
        "export const off = { __infraKind: 'resources', enabled: false, env: 'dev', infra: 'docker', setInfraSettings() {} };",
      ].join("\n"),
    );

    const cfg = new InfraConfig({ infraRootPath: wsRoot });
    const groups = await cfg.getResources("dev", "docker");
    expect(groups).toHaveLength(1);
    expect((groups[0] as unknown as { env: string }).env).toBe("dev");

    rmSync(wsRoot, { recursive: true, force: true });
  });
});

describe("InfraConfig.ensureInfraSettings", () => {
  it("loads settings without executing or crashing on sibling resource modules", async () => {
    // Regression: ensureInfraSettings must import ONLY the settings file (like
    // agno's infra_settings), so a broken sibling module can't take down a
    // settings-only command such as `ixora workspace config`.
    const wsRoot = mkdtempSync(join(tmpdir(), "ixora-infra-settings-"));
    const ws = join(wsRoot, "infra");
    mkdirSync(ws, { recursive: true });
    // Embed the exact workspace root the InfraConfig is given (avoids macOS
    // /var -> /private/var symlink resolution that ESM applies to import.meta.url).
    writeFileSync(
      join(ws, "settings.mjs"),
      `export const settings = { __infraKind: 'settings', infraName: 't', infraRoot: ${JSON.stringify(wsRoot)} };\n`,
    );
    // Importing this module throws — it must NOT be loaded by ensureInfraSettings.
    writeFileSync(join(ws, "broken.mjs"), "throw new Error('boom on import');\n");

    const cfg = new InfraConfig({ infraRootPath: wsRoot });
    const settings = await cfg.ensureInfraSettings();
    expect(settings).not.toBeNull();
    expect(settings?.infraName).toBe("t");

    rmSync(wsRoot, { recursive: true, force: true });
  });
});
