import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let tmpDir: string;
let configFile: string;
let envFile: string;

// Systems registry → temp file.
vi.mock("../../src/lib/constants.js", async (importOriginal) => {
  const mod = (await importOriginal()) as typeof import(
    "../../src/lib/constants.js"
  );
  return {
    ...mod,
    get SYSTEMS_CONFIG() {
      return configFile;
    },
    get ENV_FILE() {
      return envFile;
    },
  };
});

// Infra workspace registry → temp dir/file (deleteInfra persists through it).
vi.mock("../../src/infra/constants.js", async (importOriginal) => {
  const mod = (await importOriginal()) as typeof import(
    "../../src/infra/constants.js"
  );
  return {
    ...mod,
    get INFRA_CONFIG_DIR() {
      return tmpDir;
    },
    get INFRA_CONFIG_FILE() {
      return join(tmpDir, "infra-config.json");
    },
  };
});

const { registerWorkspaceSystem, deleteInfra } = await import(
  "../../src/infra/operator.js"
);
const { readSystems, findWorkspaceSystem } = await import(
  "../../src/lib/systems.js"
);
const { IxoraInfraConfig } = await import("../../src/infra/cli-config.js");
const { InfraConfig } = await import("../../src/infra/config.js");

describe("operator — workspace system lifecycle", () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "ixora-op-"));
    configFile = join(tmpDir, "ixora-systems.yaml");
    envFile = join(tmpDir, ".env");
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe("registerWorkspaceSystem", () => {
    it("registers a workspace system with id derived from the dir basename", () => {
      const ws = join(tmpDir, "cool-agent");
      mkdirSync(ws);
      const id = registerWorkspaceSystem(ws);
      expect(id).toBe("cool-agent");
      const systems = readSystems(configFile);
      expect(systems).toEqual([
        { id: "cool-agent", name: "cool-agent", kind: "workspace", workspace: ws },
      ]);
    });

    it("persists a non-default port when provided", () => {
      const ws = join(tmpDir, "porty");
      mkdirSync(ws);
      registerWorkspaceSystem(ws, 8080);
      const sys = readSystems(configFile).find((s) => s.id === "porty");
      expect(sys).toMatchObject({
        kind: "workspace",
        workspace: ws,
        port: 8080,
      });
    });

    it("omits the port for the default 8000 (clean entry)", () => {
      const ws = join(tmpDir, "defporty");
      mkdirSync(ws);
      registerWorkspaceSystem(ws, 8000);
      const sys = readSystems(configFile).find((s) => s.id === "defporty");
      expect(sys).toMatchObject({ kind: "workspace", workspace: ws });
      expect((sys as { port?: number }).port).toBeUndefined();
    });

    it("is idempotent for the same workspace (no duplicate)", () => {
      const ws = join(tmpDir, "cool-agent");
      mkdirSync(ws);
      const first = registerWorkspaceSystem(ws);
      const second = registerWorkspaceSystem(ws);
      expect(second).toBe(first);
      expect(readSystems(configFile)).toHaveLength(1);
    });

    it("suffixes the id when the basename collides with another workspace", () => {
      const a = join(tmpDir, "a", "cool-agent");
      const b = join(tmpDir, "b", "cool-agent");
      mkdirSync(a, { recursive: true });
      mkdirSync(b, { recursive: true });
      expect(registerWorkspaceSystem(a)).toBe("cool-agent");
      expect(registerWorkspaceSystem(b)).toBe("cool-agent-2");
      expect(readSystems(configFile)).toHaveLength(2);
    });

    it("skips registration for a workspace path containing a quote", () => {
      const ws = join(tmpDir, "we're-agent");
      mkdirSync(ws);
      expect(registerWorkspaceSystem(ws)).toBeNull();
      expect(readSystems(configFile)).toEqual([]);
    });
  });

  describe("deleteInfra", () => {
    it("removes the matching workspace system entry", () => {
      const ws = join(tmpDir, "cool-agent");
      mkdirSync(ws);
      registerWorkspaceSystem(ws);
      expect(findWorkspaceSystem(ws, configFile)).toBeDefined();

      const config = new IxoraInfraConfig(
        ws,
        new Map([[ws, new InfraConfig({ infraRootPath: ws })]]),
      );
      deleteInfra(config, [ws]);

      expect(findWorkspaceSystem(ws, configFile)).toBeUndefined();
      expect(readSystems(configFile)).toEqual([]);
    });
  });
});
