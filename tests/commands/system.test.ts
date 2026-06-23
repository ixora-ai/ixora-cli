import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  writeFileSync,
  existsSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  SAMPLE_ENV,
  SAMPLE_SYSTEMS_YAML,
  SAMPLE_SYSTEMS_YAML_SINGLE,
} from "../helpers/fixtures.js";

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/constants.js")
  >("../../src/lib/constants.js");
  const tmpDir = mkdtempSync(join(tmpdir(), "ixora-sys-cmd-"));
  return {
    ...actual,
    IXORA_DIR: tmpDir,
    ENV_FILE: join(tmpDir, ".env"),
    COMPOSE_FILE: join(tmpDir, "docker-compose.yml"),
    SYSTEMS_CONFIG: join(tmpDir, "ixora-systems.yaml"),
  };
});

const writeComposeFileMock = vi.fn();
vi.mock("../../src/lib/compose.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/compose.js")>(
    "../../src/lib/compose.js",
  );
  return {
    ...actual,
    writeComposeFile: writeComposeFileMock,
  };
});

// Every interactive prompt throws — the non-interactive `system add` test
// relies on this to prove flag parsing never falls back to a prompt.
vi.mock("@inquirer/prompts", () => {
  const fail = (name: string) => () => {
    throw new Error(`unexpected interactive prompt: ${name}`);
  };
  return {
    input: fail("input"),
    password: fail("password"),
    select: fail("select"),
    confirm: fail("confirm"),
  };
});

describe("system commands", () => {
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

  describe("cmdSystemList (managed-only)", () => {
    it("lists managed stacks with their computed local URL", async () => {
      writeFileSync(ENV_FILE, SAMPLE_ENV);
      writeFileSync(SYSTEMS_CONFIG, SAMPLE_SYSTEMS_YAML_SINGLE);
      const { cmdSystemList } = await import("../../src/commands/system.js");
      cmdSystemList();

      const output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(output).toContain("Managed stacks");
      expect(output).toContain("default");
      expect(output).toContain("http://localhost:18000");
      // Points users at the cross-kind directory.
      expect(output).toContain("ixora agentos");
    });

    it("omits external entries (they live under `ixora agentos`)", async () => {
      writeFileSync(ENV_FILE, "IXORA_PROFILE='full'\n");
      writeFileSync(
        SYSTEMS_CONFIG,
        `systems:
  - id: cloud
    name: 'Cloud AgentOS'
    kind: external
    url: 'https://agentos.example.com'
`,
      );

      const { cmdSystemList } = await import("../../src/commands/system.js");
      cmdSystemList();

      const output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(output).not.toContain("https://agentos.example.com");
      expect(output).toContain("No managed stacks");
      expect(output).toContain("ixora agentos");
    });

    it("shows multiple managed systems", async () => {
      writeFileSync(ENV_FILE, SAMPLE_ENV);
      writeFileSync(SYSTEMS_CONFIG, SAMPLE_SYSTEMS_YAML);

      const { cmdSystemList } = await import("../../src/commands/system.js");
      cmdSystemList();

      const output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(output).toContain("default");
      expect(output).toContain("dev");
      expect(output).toContain("prod");
    });

    it("shows empty message when no managed stacks", async () => {
      writeFileSync(ENV_FILE, "IXORA_PROFILE='full'\n");
      if (existsSync(SYSTEMS_CONFIG)) unlinkSync(SYSTEMS_CONFIG);

      const { cmdSystemList } = await import("../../src/commands/system.js");
      cmdSystemList();

      const output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(output).toContain("No managed stacks");
    });
  });

  describe("cmdSystemRemove", () => {
    it("removes a system", async () => {
      writeFileSync(ENV_FILE, "SYSTEM_DEV_HOST='h'\n");
      writeFileSync(SYSTEMS_CONFIG, SAMPLE_SYSTEMS_YAML);

      const { cmdSystemRemove } = await import("../../src/commands/system.js");
      cmdSystemRemove("dev");

      const output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(output).toContain("Removed system");
    });

    it("regenerates compose file when a managed system is removed", async () => {
      writeFileSync(ENV_FILE, "SYSTEM_DEV_HOST='h'\n");
      writeFileSync(SYSTEMS_CONFIG, SAMPLE_SYSTEMS_YAML);
      writeComposeFileMock.mockClear();

      const { cmdSystemRemove } = await import("../../src/commands/system.js");
      cmdSystemRemove("dev");

      expect(writeComposeFileMock).toHaveBeenCalledTimes(1);
    });

    it("does NOT regenerate compose file when an external system is removed", async () => {
      writeFileSync(ENV_FILE, "SYSTEM_CLOUD_AGENTOS_KEY='k'\n");
      writeFileSync(
        SYSTEMS_CONFIG,
        `systems:
  - id: cloud
    name: 'Cloud'
    kind: external
    url: 'https://agentos.example.com'
`,
      );
      writeComposeFileMock.mockClear();

      const { cmdSystemRemove } = await import("../../src/commands/system.js");
      cmdSystemRemove("cloud");

      expect(writeComposeFileMock).not.toHaveBeenCalled();
    });

    it("does NOT regenerate compose and prints the infra-delete hint for a template", async () => {
      writeFileSync(ENV_FILE, "IXORA_PROFILE='full'\n");
      writeFileSync(
        SYSTEMS_CONFIG,
        `systems:
  - id: myagent
    name: 'myagent'
    kind: workspace
    workspace: '/tmp/ixora-myagent'
`,
      );
      writeComposeFileMock.mockClear();

      const { cmdSystemRemove } = await import("../../src/commands/system.js");
      cmdSystemRemove("myagent");

      // Template removal must NOT shift managed port indices...
      expect(writeComposeFileMock).not.toHaveBeenCalled();
      // ...and must point the user at the workspace cleanup command.
      const output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(output).toContain("ixora workspace delete");
    });
  });

  describe("cmdSystemAdd — external flags redirect to agentos", () => {
    it("rejects `--kind external` / `--agentos-url` with a redirect, writing nothing", async () => {
      if (existsSync(SYSTEMS_CONFIG)) unlinkSync(SYSTEMS_CONFIG);
      writeFileSync(ENV_FILE, "IXORA_PROFILE='full'\n");

      const errSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      let thrownCode: number | undefined;
      const exitSpy = vi
        .spyOn(process, "exit")
        .mockImplementation(((code?: number) => {
          thrownCode = code;
          throw new Error("__exit__");
        }) as never);

      const { createProgram } = await import("../../src/cli.js");
      await expect(
        createProgram().parseAsync([
          "node",
          "ixora",
          "stack",
          "system",
          "add",
          "--kind",
          "external",
          "--agentos-url",
          "https://agentos.example.com",
        ]),
      ).rejects.toThrow("__exit__");

      const errMsg = errSpy.mock.calls.map((c) => c.join(" ")).join("\n");
      expect(errMsg).toMatch(/ixora agentos add/);
      // User/input error → exit 1.
      expect(thrownCode).toBe(1);

      // Nothing was provisioned.
      const { readSystems } = await import("../../src/lib/systems.js");
      expect(readSystems()).toEqual([]);

      errSpy.mockRestore();
      exitSpy.mockRestore();
    });

    it("`stack system default` redirects to `ixora agentos default` and exits 1", async () => {
      writeFileSync(ENV_FILE, "IXORA_PROFILE='full'\n");

      const errSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      let thrownCode: number | undefined;
      const exitSpy = vi
        .spyOn(process, "exit")
        .mockImplementation(((code?: number) => {
          thrownCode = code;
          throw new Error("__exit__");
        }) as never);

      const { createProgram } = await import("../../src/cli.js");
      await expect(
        createProgram().parseAsync([
          "node",
          "ixora",
          "stack",
          "system",
          "default",
          "prod",
        ]),
      ).rejects.toThrow("__exit__");

      const errMsg = errSpy.mock.calls.map((c) => c.join(" ")).join("\n");
      expect(errMsg).toMatch(/ixora agentos default/);
      expect(thrownCode).toBe(1);

      errSpy.mockRestore();
      exitSpy.mockRestore();
    });
  });

  describe("assertManaged (lifecycle guard)", () => {
    it("exits non-zero with hint when run against an external system", async () => {
      writeFileSync(ENV_FILE, "IXORA_PROFILE='full'\n");
      writeFileSync(
        SYSTEMS_CONFIG,
        `systems:
  - id: cloud
    name: 'Cloud'
    kind: external
    url: 'https://agentos.example.com'
`,
      );

      const { assertManaged } = await import("../../src/commands/system.js");
      const sys = {
        id: "cloud",
        name: "Cloud",
        kind: "external" as const,
        url: "https://agentos.example.com",
      };

      const exitSpy = vi
        .spyOn(process, "exit")
        .mockImplementation(((_code?: number) => {
          throw new Error("__exit__");
        }) as never);
      const stderrSpy = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);

      expect(() => assertManaged(sys)).toThrow("__exit__");
      const errMsg = stderrSpy.mock.calls.map((c) => c[0]).join("");
      expect(errMsg).toMatch(/external AgentOS endpoint/);
      expect(errMsg).toMatch(/https:\/\/agentos.example.com/);
      expect(errMsg).toMatch(/ixora --system cloud agents list/);

      exitSpy.mockRestore();
      stderrSpy.mockRestore();
    });

    it("passes through for a managed system", async () => {
      const { assertManaged } = await import("../../src/commands/system.js");
      const sys = {
        id: "prod1",
        name: "Prod",
        kind: "managed" as const,
        mode: "full" as const,
      };

      expect(() => assertManaged(sys)).not.toThrow();
    });
  });
});
