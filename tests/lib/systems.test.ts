import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  readSystems,
  systemCount,
  systemIdExists,
  totalSystemCount,
  addSystem,
  removeSystem,
  getManagedSystems,
  indexAmongManaged,
  getWorkspaceSystems,
  findWorkspaceSystem,
} from "../../src/lib/systems.js";
import {
  SAMPLE_SYSTEMS_YAML,
  SAMPLE_SYSTEMS_YAML_SINGLE,
} from "../helpers/fixtures.js";

describe("systems", () => {
  let tmpDir: string;
  let configFile: string;
  let envFile: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "ixora-sys-"));
    configFile = join(tmpDir, "ixora-systems.yaml");
    envFile = join(tmpDir, ".env");
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("readSystems", () => {
    it("returns empty array for missing file", () => {
      expect(readSystems(configFile)).toEqual([]);
    });

    it("parses pre-kind YAMLs as stack (back-compat)", () => {
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);
      const systems = readSystems(configFile);

      expect(systems).toHaveLength(3);
      // Stale `mode:` lines in old YAML are ignored; a pre-kind entry
      // defaults to a local stack instance.
      expect(systems[0]).toEqual({
        id: "default",
        name: "myibmi.example.com",
        kind: "stack",
      });
      expect(systems[1]).toEqual({
        id: "dev",
        name: "Development",
        kind: "stack",
      });
      expect(systems[2]).toEqual({
        id: "prod",
        name: "Production",
        kind: "stack",
      });
    });

    it("normalizes a legacy on-disk kind:managed entry to kind:stack (back-compat)", () => {
      writeFileSync(
        configFile,
        `systems:
  - id: legacy
    name: 'Legacy'
    kind: managed
    mode: full
`,
      );
      const systems = readSystems(configFile);
      expect(systems).toHaveLength(1);
      expect(systems[0]).toEqual({
        id: "legacy",
        name: "Legacy",
        kind: "stack",
      });
    });

    it("parses single system", () => {
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML_SINGLE);
      const systems = readSystems(configFile);

      expect(systems).toHaveLength(1);
      expect(systems[0].id).toBe("default");
      expect(systems[0].name).toBe("myibmi.example.com");
      expect(systems[0].kind).toBe("stack");
    });

    it("parses external entries with url", () => {
      writeFileSync(
        configFile,
        `systems:
  - id: prod1
    name: 'Production'
    kind: managed
    mode: full
  - id: personal
    name: 'Personal AgentOS'
    kind: external
    url: 'http://localhost:8080'
  - id: cloud
    name: 'Cloud AgentOS'
    kind: external
    url: 'https://agentos.example.com'
`,
      );
      const systems = readSystems(configFile);

      expect(systems).toHaveLength(3);
      expect(systems[1]).toEqual({
        id: "personal",
        name: "Personal AgentOS",
        kind: "external",
        url: "http://localhost:8080",
      });
      expect(systems[2]).toEqual({
        id: "cloud",
        name: "Cloud AgentOS",
        kind: "external",
        url: "https://agentos.example.com",
      });
    });

    it("skips malformed external entries (no url)", () => {
      writeFileSync(
        configFile,
        `systems:
  - id: prod1
    name: 'Production'
    kind: managed
    mode: full
  - id: broken
    name: 'External Without URL'
    kind: external
  - id: ok
    name: 'OK'
    kind: managed
    mode: full
`,
      );
      const systems = readSystems(configFile);
      expect(systems.map((s) => s.id)).toEqual(["prod1", "ok"]);
    });
  });

  describe("systemCount", () => {
    it("returns 0 for missing file", () => {
      expect(systemCount(configFile)).toBe(0);
    });

    it("counts systems correctly", () => {
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);
      expect(systemCount(configFile)).toBe(3);
    });
  });

  describe("systemIdExists", () => {
    it("returns false for missing file", () => {
      expect(systemIdExists("dev", configFile)).toBe(false);
    });

    it("returns true for existing system", () => {
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);
      expect(systemIdExists("default", configFile)).toBe(true);
      expect(systemIdExists("dev", configFile)).toBe(true);
      expect(systemIdExists("prod", configFile)).toBe(true);
    });

    it("returns false for non-existing system", () => {
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);
      expect(systemIdExists("staging", configFile)).toBe(false);
    });
  });

  describe("totalSystemCount", () => {
    it("counts all systems from YAML", () => {
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);
      expect(totalSystemCount(envFile, configFile)).toBe(3);
    });

    it("returns 1 with single system", () => {
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML_SINGLE);
      expect(totalSystemCount(envFile, configFile)).toBe(1);
    });

    it("returns 0 with no YAML file", () => {
      expect(totalSystemCount(envFile, configFile)).toBe(0);
    });
  });

  describe("getManagedSystems / indexAmongManaged", () => {
    it("filters to managed and indexes managed-only", () => {
      writeFileSync(
        configFile,
        `systems:
  - id: prod1
    name: 'P'
    kind: managed
    mode: full
  - id: personal
    name: 'X'
    kind: external
    url: 'http://localhost:8080'
  - id: sandbox
    name: 'S'
    kind: managed
    mode: custom
  - id: cloud
    name: 'C'
    kind: external
    url: 'https://x'
`,
      );
      const systems = readSystems(configFile);
      const managed = getManagedSystems(systems);

      expect(managed.map((s) => s.id)).toEqual(["prod1", "sandbox"]);
      // External entries do not consume port slots — sandbox is still index 1.
      expect(indexAmongManaged(systems, systems[2])).toBe(1);
      // External entries return -1 (no port slot).
      expect(indexAmongManaged(systems, systems[1])).toBe(-1);
    });
  });

  describe("addSystem (managed)", () => {
    it("creates new config file with first system and writes kind: stack", () => {
      writeFileSync(envFile, "");
      addSystem(
        {
          id: "test",
          name: "Test System",
          host: "test.ibmi.com",
          port: "8076",
          user: "TESTUSER",
          pass: "testpass",
        },
        envFile,
        configFile,
      );

      const systems = readSystems(configFile);
      expect(systems).toHaveLength(1);
      expect(systems[0].id).toBe("test");
      expect(systems[0].kind).toBe("stack");

      const yaml = readFileSync(configFile, "utf-8");
      expect(yaml).toContain("kind: stack");
      expect(yaml).not.toContain("mode:");

      const envContent = readFileSync(envFile, "utf-8");
      expect(envContent).toContain("SYSTEM_TEST_HOST='test.ibmi.com'");
      expect(envContent).toContain("SYSTEM_TEST_USER='TESTUSER'");
    });

    it("appends to existing config", () => {
      writeFileSync(envFile, "");
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML_SINGLE);

      addSystem(
        {
          id: "new-sys",
          name: "New System",
          mode: "full",
          host: "new.ibmi.com",
          port: "8076",
          user: "USER2",
          pass: "pass2",
        },
        envFile,
        configFile,
      );

      expect(systemCount(configFile)).toBe(2);
    });

    it("converts id with hyphens to uppercase env keys", () => {
      writeFileSync(envFile, "");
      addSystem(
        {
          id: "my-system",
          name: "My System",
          mode: "full",
          host: "host",
          port: "8076",
          user: "user",
          pass: "pass",
        },
        envFile,
        configFile,
      );

      const envContent = readFileSync(envFile, "utf-8");
      expect(envContent).toContain("SYSTEM_MY_SYSTEM_HOST='host'");
    });
  });

  describe("config file newline integrity (regression)", () => {
    it("does not concatenate a new entry onto a file with no trailing newline", () => {
      writeFileSync(envFile, "");
      // Simulate a file left without a trailing newline (hand-edit, or a prior
      // remove that dropped it).
      writeFileSync(
        configFile,
        `systems:\n  - id: a\n    name: 'A'\n    kind: external\n    url: 'http://localhost:8001'`,
      );

      addSystem(
        { id: "b", name: "B", kind: "workspace", workspace: "/tmp/ws-b" },
        envFile,
        configFile,
      );

      const systems = readSystems(configFile);
      expect(systems.map((s) => s.id).sort()).toEqual(["a", "b"]);
      expect(systems.find((s) => s.id === "a")).toMatchObject({
        kind: "external",
        url: "http://localhost:8001",
      });
      expect(systems.find((s) => s.id === "b")).toMatchObject({
        kind: "workspace",
        workspace: "/tmp/ws-b",
      });
    });

    it("remove-last-then-add round-trips cleanly (no mangled YAML)", () => {
      writeFileSync(envFile, "");
      addSystem(
        {
          id: "keep",
          name: "Keep",
          mode: "full",
          host: "h",
          port: "8076",
          user: "u",
          pass: "p",
        },
        envFile,
        configFile,
      );
      addSystem(
        { id: "temp", name: "Temp", kind: "external", url: "http://localhost:8001" },
        envFile,
        configFile,
      );

      // Removing the LAST entry used to drop the trailing newline...
      removeSystem("temp", envFile, configFile);
      // ...so this append used to concatenate onto 'keep'.
      addSystem(
        { id: "added", name: "Added", kind: "external", url: "http://localhost:8002" },
        envFile,
        configFile,
      );

      const systems = readSystems(configFile);
      expect(systems.map((s) => s.id).sort()).toEqual(["added", "keep"]);
      expect(systems.find((s) => s.id === "added")).toMatchObject({
        kind: "external",
        url: "http://localhost:8002",
      });
      expect(systems.find((s) => s.id === "keep")).toMatchObject({
        kind: "stack",
      });
    });
  });

  describe("addSystem (external)", () => {
    it("writes kind: external + url, no IBM i creds", () => {
      writeFileSync(envFile, "");
      addSystem(
        {
          id: "personal",
          name: "Personal AgentOS",
          kind: "external",
          url: "http://localhost:8080",
        },
        envFile,
        configFile,
      );

      const systems = readSystems(configFile);
      expect(systems).toHaveLength(1);
      expect(systems[0]).toEqual({
        id: "personal",
        name: "Personal AgentOS",
        kind: "external",
        url: "http://localhost:8080",
      });

      const yaml = readFileSync(configFile, "utf-8");
      expect(yaml).toContain("kind: external");
      expect(yaml).toContain("url: 'http://localhost:8080'");
      expect(yaml).not.toContain("mode:");

      const envContent = readFileSync(envFile, "utf-8");
      expect(envContent).not.toContain("SYSTEM_PERSONAL_HOST");
      expect(envContent).not.toContain("SYSTEM_PERSONAL_USER");
    });

    it("stores optional API key in .env when provided", () => {
      writeFileSync(envFile, "");
      addSystem(
        {
          id: "cloud",
          name: "Cloud",
          kind: "external",
          url: "https://agentos.example.com",
          key: "sk-secret-123",
        },
        envFile,
        configFile,
      );

      const envContent = readFileSync(envFile, "utf-8");
      expect(envContent).toContain("SYSTEM_CLOUD_AGENTOS_KEY='sk-secret-123'");
    });
  });

  describe("removeSystem", () => {
    it("removes a managed system from config", () => {
      writeFileSync(
        envFile,
        "SYSTEM_DEV_HOST='dev.ibmi.com'\nSYSTEM_DEV_USER='user'\n",
      );
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      removeSystem("dev", envFile, configFile);

      const systems = readSystems(configFile);
      expect(systems).toHaveLength(2);
      expect(systems.map((s) => s.id)).toEqual(["default", "prod"]);
    });

    it("removes an external system and its AGENTOS_KEY", () => {
      writeFileSync(envFile, "SYSTEM_CLOUD_AGENTOS_KEY='sk-x'\nOTHER='keep'\n");
      writeFileSync(
        configFile,
        `systems:
  - id: cloud
    name: 'Cloud'
    kind: external
    url: 'https://x'
`,
      );

      removeSystem("cloud", envFile, configFile);

      expect(readSystems(configFile)).toHaveLength(0);
      const envContent = readFileSync(envFile, "utf-8");
      expect(envContent).not.toContain("SYSTEM_CLOUD_");
      expect(envContent).toContain("OTHER='keep'");
    });

    it("removes credentials from env", () => {
      writeFileSync(
        envFile,
        "SYSTEM_DEV_HOST='h'\nSYSTEM_DEV_USER='u'\nSYSTEM_DEV_PASS='p'\nOTHER='keep'\n",
      );
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      removeSystem("dev", envFile, configFile);

      const envContent = readFileSync(envFile, "utf-8");
      expect(envContent).not.toContain("SYSTEM_DEV_");
      expect(envContent).toContain("OTHER='keep'");
    });

    it("throws for missing file", () => {
      expect(() => removeSystem("test", envFile, configFile)).toThrow(
        "No instances configured",
      );
    });

    it("throws for non-existing system", () => {
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);
      expect(() => removeSystem("nonexistent", envFile, configFile)).toThrow(
        /Instance 'nonexistent' not found\. Configured: .+/,
      );
    });
  });

  describe("workspace systems", () => {
    it("parses a kind:workspace entry with workspace and port", () => {
      writeFileSync(
        configFile,
        `systems:
  - id: cool-agent
    name: 'Cool Agent'
    kind: workspace
    workspace: '/Users/me/work/cool-agent'
    port: 9001
`,
      );
      const [sys] = readSystems(configFile);
      expect(sys).toEqual({
        id: "cool-agent",
        name: "Cool Agent",
        kind: "workspace",
        workspace: "/Users/me/work/cool-agent",
        port: 9001,
      });
    });

    it("normalizes a legacy kind:template entry to kind:workspace (back-compat)", () => {
      writeFileSync(
        configFile,
        `systems:
  - id: legacy-agent
    name: 'Legacy Agent'
    kind: template
    workspace: '/Users/me/work/legacy-agent'
    port: 9002
`,
      );
      const [sys] = readSystems(configFile);
      expect(sys).toEqual({
        id: "legacy-agent",
        name: "Legacy Agent",
        kind: "workspace",
        workspace: "/Users/me/work/legacy-agent",
        port: 9002,
      });
    });

    it("parses a workspace entry without port (port undefined)", () => {
      writeFileSync(
        configFile,
        `systems:
  - id: t1
    name: 't1'
    kind: workspace
    workspace: '/ws/t1'
`,
      );
      const [sys] = readSystems(configFile);
      expect(sys).toMatchObject({ kind: "workspace", workspace: "/ws/t1" });
      expect((sys as { port?: number }).port).toBeUndefined();
    });

    it("skips a malformed workspace entry with no workspace", () => {
      writeFileSync(
        configFile,
        `systems:
  - id: broken
    name: 'broken'
    kind: workspace
  - id: ok
    name: 'ok'
    kind: external
    url: 'http://localhost:8080'
`,
      );
      const systems = readSystems(configFile);
      expect(systems.map((s) => s.id)).toEqual(["ok"]);
    });

    it("addSystem writes the exact workspace YAML (port omitted at default)", () => {
      addSystem(
        {
          id: "cool-agent",
          name: "Cool Agent",
          kind: "workspace",
          workspace: "/Users/me/work/cool-agent",
        },
        envFile,
        configFile,
      );
      const yaml = readFileSync(configFile, "utf-8");
      expect(yaml).toContain("  - id: cool-agent");
      expect(yaml).toContain("    kind: workspace");
      expect(yaml).toContain("    workspace: '/Users/me/work/cool-agent'");
      expect(yaml).not.toContain("    port:");
    });

    it("addSystem emits port line only when non-default", () => {
      addSystem(
        { id: "t", name: "t", kind: "workspace", workspace: "/ws/t", port: 9100 },
        envFile,
        configFile,
      );
      expect(readFileSync(configFile, "utf-8")).toContain("    port: 9100");
    });

    it("round-trips through addSystem → readSystems", () => {
      addSystem(
        { id: "t", name: "T", kind: "workspace", workspace: "/ws/t", port: 9100 },
        envFile,
        configFile,
      );
      expect(readSystems(configFile)).toEqual([
        { id: "t", name: "T", kind: "workspace", workspace: "/ws/t", port: 9100 },
      ]);
    });

    it("removeSystem drops a workspace block and its AGENTOS key", () => {
      addSystem(
        {
          id: "t",
          name: "T",
          kind: "workspace",
          workspace: "/ws/t",
          key: "secret",
        },
        envFile,
        configFile,
      );
      expect(readFileSync(envFile, "utf-8")).toContain("SYSTEM_T_AGENTOS_KEY");
      removeSystem("t", envFile, configFile);
      expect(readSystems(configFile)).toEqual([]);
      expect(readFileSync(envFile, "utf-8")).not.toContain(
        "SYSTEM_T_AGENTOS_KEY",
      );
    });

    it("getWorkspaceSystems filters to workspace kind only", () => {
      writeFileSync(
        configFile,
        `systems:
  - id: m
    name: 'm'
    kind: managed
    mode: full
  - id: t
    name: 't'
    kind: workspace
    workspace: '/ws/t'
`,
      );
      expect(getWorkspaceSystems(readSystems(configFile)).map((s) => s.id)).toEqual(
        ["t"],
      );
    });

    it("findWorkspaceSystem matches on resolved path (trailing slash)", () => {
      addSystem(
        { id: "t", name: "T", kind: "workspace", workspace: "/ws/t" },
        envFile,
        configFile,
      );
      expect(findWorkspaceSystem("/ws/t/", configFile)?.id).toBe("t");
      expect(findWorkspaceSystem("/ws/other", configFile)).toBeUndefined();
    });

    it("does not shift managed port indices (workspace excluded from managed subset)", () => {
      writeFileSync(
        configFile,
        `systems:
  - id: a
    name: 'a'
    kind: managed
    mode: full
  - id: tpl
    name: 'tpl'
    kind: workspace
    workspace: '/ws/tpl'
  - id: b
    name: 'b'
    kind: managed
    mode: full
`,
      );
      const systems = readSystems(configFile);
      const b = systems.find((s) => s.id === "b")!;
      // a=0, b=1 — the interleaved workspace must not consume a slot.
      expect(indexAmongManaged(systems, b)).toBe(1);
    });
  });
});
