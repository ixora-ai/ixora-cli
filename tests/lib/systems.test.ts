import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  readSystems,
  systemCount,
  systemIdExists,
  invalidSystemIds,
  instanceLocation,
  addSystem,
  removeSystem,
  legacyEntriesMessage,
} from "../../src/lib/systems.js";
import { CLI_NAME, UPGRADE_GUIDE_URL } from "../../src/lib/constants.js";
import { SAMPLE_SYSTEMS_YAML } from "../helpers/fixtures.js";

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

    it("parses id, name and url", () => {
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);
      expect(readSystems(configFile)).toEqual([
        { id: "default", name: "myibmi.example.com", url: "http://localhost:8000" },
        { id: "dev", name: "Development", url: "https://dev.example.com" },
        { id: "prod", name: "Production", url: "https://prod.example.com" },
      ]);
    });

    it("ignores 0.x kind, mode, workspace and port lines", () => {
      writeFileSync(
        configFile,
        `systems:
  - id: cloud
    name: 'Cloud'
    kind: external
    mode: full
    url: 'https://agentos.example.com'
    port: 8000
`,
      );
      expect(readSystems(configFile)).toEqual([
        { id: "cloud", name: "Cloud", url: "https://agentos.example.com" },
      ]);
    });

    it("skips an entry with no URL (a 0.x stack or workspace entry)", () => {
      writeFileSync(
        configFile,
        `systems:
  - id: old
    name: 'Old'
    kind: stack
  - id: ws
    name: 'WS'
    kind: workspace
    workspace: '/tmp/ws'
  - id: cloud
    name: 'Cloud'
    url: 'https://agentos.example.com'
`,
      );
      expect(readSystems(configFile).map((s) => s.id)).toEqual(["cloud"]);
    });

    it.each([
      [
        "double-quoted values",
        `systems:\n  - id: "lab"\n    name: "Lab box"\n    url: "https://lab.example.com"\n`,
      ],
      [
        "plain values and comments",
        `# instances\nsystems:\n  # the lab\n  - id: lab # inline\n    name: Lab box\n    url: https://lab.example.com # inline\n`,
      ],
      [
        "entries at column 0",
        `systems:\n- id: lab\n  name: 'Lab box'\n  url: 'https://lab.example.com'\n`,
      ],
      [
        "a different indentation and field order",
        `systems:\n    -   url: 'https://lab.example.com'\n        id: lab\n        name: Lab box\n`,
      ],
      ["flow style", `systems: [{id: lab, name: Lab box, url: "https://lab.example.com"}]\n`],
    ])("reads %s", (_label, yaml) => {
      writeFileSync(configFile, yaml);
      expect(readSystems(configFile)).toEqual([
        { id: "lab", name: "Lab box", url: "https://lab.example.com" },
      ]);
    });

    it("reads a numeric id as text", () => {
      writeFileSync(configFile, `systems:\n  - id: 123\n    url: 'https://lab.example.com'\n`);
      expect(readSystems(configFile)).toEqual([
        { id: "123", name: "123", url: "https://lab.example.com" },
      ]);
    });

    it("throws for a file that is not valid YAML, naming the file", () => {
      writeFileSync(configFile, "systems:\n  - id: lab\n    url: [unclosed\n");
      expect(() => readSystems(configFile)).toThrow(configFile);
    });

    it("is empty for an empty file or one without systems", () => {
      writeFileSync(configFile, "");
      expect(readSystems(configFile)).toEqual([]);
      writeFileSync(configFile, "# nothing yet\nsystems:\n");
      expect(readSystems(configFile)).toEqual([]);
    });

    it("defaults the name to the id", () => {
      writeFileSync(configFile, `systems:\n  - id: lab\n    url: 'https://lab.example.com'\n`);
      expect(readSystems(configFile)).toEqual([
        { id: "lab", name: "lab", url: "https://lab.example.com" },
      ]);
    });
  });

  describe("legacyEntriesMessage", () => {
    it("is null when the file has no 0.x entries", () => {
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);
      expect(legacyEntriesMessage(configFile)).toBeNull();
    });

    it("names the 0.x entries, how to remove them, and the upgrade guide", () => {
      writeFileSync(configFile, `systems:\n  - id: default\n    name: 'Default'\n    kind: stack\n`);
      const message = legacyEntriesMessage(configFile)!;
      expect(message).toContain("default in");
      expect(message).toContain(`${CLI_NAME} instances remove <id>`);
      expect(message).toContain(UPGRADE_GUIDE_URL);
    });
  });

  describe("invalidSystemIds", () => {
    it("is empty for a missing file", () => {
      expect(invalidSystemIds(configFile)).toEqual([]);
    });

    it("names the entries readSystems skips", () => {
      writeFileSync(
        configFile,
        `systems:
  - id: old
    name: 'Old'
    kind: stack
  - id: cloud
    name: 'Cloud'
    url: 'https://agentos.example.com'
`,
      );
      expect(invalidSystemIds(configFile)).toEqual(["old"]);
    });
  });

  describe("systemCount / systemIdExists", () => {
    it("counts and finds configured instances", () => {
      expect(systemCount(configFile)).toBe(0);
      expect(systemIdExists("dev", configFile)).toBe(false);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);
      expect(systemCount(configFile)).toBe(3);
      expect(systemIdExists("dev", configFile)).toBe(true);
      expect(systemIdExists("nope", configFile)).toBe(false);
    });
  });

  describe("instanceLocation", () => {
    it.each([
      "http://localhost:8000",
      "http://LOCALHOST:8000",
      "http://ixora.localhost:8000",
      "http://127.0.0.1:8000",
      "http://127.1.2.3",
      "http://[::1]:8000",
    ])("%s is local", (url) => {
      expect(instanceLocation(url)).toBe("local");
    });

    it.each([
      "https://ixora.example.com",
      "http://192.168.1.20:8000",
      "http://10.0.0.5:8000",
      "http://localhost.example.com",
      "http://127.0.0.1.example.com",
      "not a url",
    ])("%s is remote", (url) => {
      expect(instanceLocation(url)).toBe("remote");
    });
  });

  describe("addSystem", () => {
    it("writes id, name and url (no kind) and no IBM i creds", () => {
      writeFileSync(envFile, "");
      addSystem(
        { id: "personal", name: "Personal AgentOS", url: "http://localhost:8080" },
        envFile,
        configFile,
      );

      expect(readSystems(configFile)).toEqual([
        { id: "personal", name: "Personal AgentOS", url: "http://localhost:8080" },
      ]);
      const yaml = readFileSync(configFile, "utf-8");
      expect(yaml).toContain("url: 'http://localhost:8080'");
      expect(yaml).not.toContain("kind:");
      expect(readFileSync(envFile, "utf-8")).toBe("");
    });

    it("stores an optional key in .env", () => {
      writeFileSync(envFile, "");
      addSystem(
        { id: "cloud", name: "Cloud", url: "https://agentos.example.com", key: "sk-secret-123" },
        envFile,
        configFile,
      );
      expect(readFileSync(envFile, "utf-8")).toContain("SYSTEM_CLOUD_AGENTOS_KEY='sk-secret-123'");
    });

    it("quotes single quotes in the name and URL as YAML does", () => {
      writeFileSync(envFile, "");
      addSystem({ id: "q", name: "Devuser's lab", url: "https://x.example.com/a'b" }, envFile, configFile);
      const yaml = readFileSync(configFile, "utf-8");
      expect(yaml).toContain("name: 'Devuser''s lab'");
      expect(readSystems(configFile)).toEqual([
        { id: "q", name: "Devuser's lab", url: "https://x.example.com/a'b" },
      ]);
    });

    it("keeps 0.x entries, comments and hand-written entries when adding", () => {
      writeFileSync(envFile, "");
      writeFileSync(
        configFile,
        `# my instances
systems:
- id: old
  name: Old
  kind: stack
- id: lab   # the lab box
  url: "https://lab.example.com"
`,
      );
      addSystem({ id: "new", name: "New", url: "http://localhost:8000" }, envFile, configFile);
      const yaml = readFileSync(configFile, "utf-8");
      expect(yaml).toContain("# my instances");
      expect(yaml).toContain("# the lab box");
      expect(invalidSystemIds(configFile)).toEqual(["old"]);
      expect(readSystems(configFile).map((s) => s.id)).toEqual(["lab", "new"]);
    });

    it("adds in block style to a list a remove emptied", () => {
      writeFileSync(envFile, "");
      addSystem({ id: "a", name: "A", url: "http://localhost:8001" }, envFile, configFile);
      removeSystem("a", envFile, configFile);
      addSystem({ id: "b", name: "B", url: "http://localhost:8002" }, envFile, configFile);
      const yaml = readFileSync(configFile, "utf-8");
      expect(yaml).toContain("  - id: b\n    name: 'B'\n    url: 'http://localhost:8002'\n");
      expect(readSystems(configFile).map((s) => s.id)).toEqual(["b"]);
    });

    it("refuses to change a file that is not valid YAML", () => {
      writeFileSync(envFile, "");
      writeFileSync(configFile, "systems:\n  - id: a\n    url: [unclosed\n");
      expect(() =>
        addSystem({ id: "b", name: "B", url: "http://localhost:8002" }, envFile, configFile),
      ).toThrow(/is not valid YAML/);
      expect(readFileSync(configFile, "utf-8")).toContain("[unclosed");
    });
  });

  describe("config file newline integrity (regression)", () => {
    it("does not concatenate a new entry onto a file with no trailing newline", () => {
      writeFileSync(envFile, "");
      // A file left without a trailing newline (hand-edit, or a prior remove
      // that dropped it).
      writeFileSync(
        configFile,
        `systems:\n  - id: a\n    name: 'A'\n    url: 'http://localhost:8001'`,
      );

      addSystem({ id: "b", name: "B", url: "http://localhost:8002" }, envFile, configFile);

      expect(readSystems(configFile)).toEqual([
        { id: "a", name: "A", url: "http://localhost:8001" },
        { id: "b", name: "B", url: "http://localhost:8002" },
      ]);
    });

    it("remove-last-then-add round-trips cleanly (no mangled YAML)", () => {
      writeFileSync(envFile, "");
      addSystem({ id: "keep", name: "Keep", url: "http://localhost:8000" }, envFile, configFile);
      addSystem({ id: "temp", name: "Temp", url: "http://localhost:8001" }, envFile, configFile);

      // Removing the LAST entry used to drop the trailing newline...
      removeSystem("temp", envFile, configFile);
      // ...so this append used to concatenate onto 'keep'.
      addSystem({ id: "added", name: "Added", url: "http://localhost:8002" }, envFile, configFile);

      expect(readSystems(configFile).map((s) => s.id)).toEqual(["keep", "added"]);
    });
  });

  describe("removeSystem", () => {
    it("removes the entry and its AGENTOS_KEY", () => {
      writeFileSync(envFile, "SYSTEM_DEV_AGENTOS_KEY='ixp_x'\nOTHER='keep'\n");
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      removeSystem("dev", envFile, configFile);

      expect(readSystems(configFile).map((s) => s.id)).toEqual(["default", "prod"]);
      const envContent = readFileSync(envFile, "utf-8");
      expect(envContent).not.toContain("SYSTEM_DEV_");
      expect(envContent).toContain("OTHER='keep'");
    });

    it("removes a 0.x entry with no URL too", () => {
      writeFileSync(envFile, "");
      writeFileSync(configFile, `systems:\n  - id: old\n    name: 'Old'\n    kind: stack\n`);
      removeSystem("old", envFile, configFile);
      expect(invalidSystemIds(configFile)).toEqual([]);
    });

    it("removes a 0.x entry's IBM i sign-on keys by exact name", () => {
      writeFileSync(
        envFile,
        [
          "SYSTEM_OLD_HOST='ibmi.acmedev.example.com'",
          "SYSTEM_OLD_PORT='8076'",
          "SYSTEM_OLD_USER='DEVUSER'",
          "SYSTEM_OLD_PASS='secret'",
          "SYSTEM_OLD_JDBC_OPTIONS='naming=system'",
          "SYSTEM_OLD_X_HOST='other.example.com'",
          "IXORA_DEFAULT_SYSTEM='old'",
          "OTHER='keep'",
          "",
        ].join("\n"),
      );
      writeFileSync(configFile, `systems:\n  - id: old\n    name: 'Old'\n    kind: stack\n`);
      removeSystem("old", envFile, configFile);
      const env = readFileSync(envFile, "utf-8");
      expect(env).not.toMatch(/SYSTEM_OLD_(HOST|PORT|USER|PASS|JDBC_OPTIONS)=/);
      expect(env).not.toContain("IXORA_DEFAULT_SYSTEM");
      // Instance `old-x` shares the SYSTEM_OLD_ prefix; its key stays.
      expect(env).toContain("SYSTEM_OLD_X_HOST='other.example.com'");
      expect(env).toContain("OTHER='keep'");
    });

    it("clears the default instance when it names the removed instance", () => {
      writeFileSync(envFile, "SYSTEM_DEV_AGENTOS_KEY='ixp_x'\nIXORA_DEFAULT_INSTANCE='dev'\n");
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);
      removeSystem("dev", envFile, configFile);
      expect(readFileSync(envFile, "utf-8")).not.toContain("IXORA_DEFAULT_INSTANCE");
    });

    it("keeps a default that names another instance", () => {
      writeFileSync(envFile, "IXORA_DEFAULT_INSTANCE='prod'\n");
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);
      removeSystem("dev", envFile, configFile);
      expect(readFileSync(envFile, "utf-8")).toContain("IXORA_DEFAULT_INSTANCE='prod'");
    });

    it("removes only the instance's own AGENTOS_KEY from env", () => {
      writeFileSync(
        envFile,
        "SYSTEM_DEV_AGENTOS_KEY='ixp_x'\nSYSTEM_DEVX_AGENTOS_KEY='ixp_y'\nSYSTEM_DEV_X_AGENTOS_KEY='ixp_z'\nOTHER='keep'\n",
      );
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      removeSystem("dev", envFile, configFile);

      const envContent = readFileSync(envFile, "utf-8");
      expect(envContent).not.toContain("SYSTEM_DEV_AGENTOS_KEY");
      expect(envContent).toContain("SYSTEM_DEVX_AGENTOS_KEY='ixp_y'");
      // Instance `dev-x` shares the SYSTEM_DEV_ prefix; its key stays.
      expect(envContent).toContain("SYSTEM_DEV_X_AGENTOS_KEY='ixp_z'");
      expect(envContent).toContain("OTHER='keep'");
    });

    it("keeps the AGENTOS_KEY with keepKey (the entry is being replaced)", () => {
      writeFileSync(envFile, "SYSTEM_DEV_AGENTOS_KEY='ixp_x'\n");
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      removeSystem("dev", envFile, configFile, { keepKey: true });

      expect(readSystems(configFile).map((s) => s.id)).toEqual(["default", "prod"]);
      expect(readFileSync(envFile, "utf-8")).toContain("SYSTEM_DEV_AGENTOS_KEY='ixp_x'");
    });

    it("throws for missing file", () => {
      expect(() => removeSystem("test", envFile, configFile)).toThrow("No instances configured");
    });

    it("throws for non-existing system", () => {
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);
      expect(() => removeSystem("nonexistent", envFile, configFile)).toThrow(
        /Instance 'nonexistent' not found\. Configured: .+/,
      );
    });
  });
});
