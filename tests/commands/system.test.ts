import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DEFAULT_API_PORT } from "../../src/lib/flavor.js";
import {
  mkdtempSync,
  readFileSync,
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
    runCompose: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("../../src/lib/platform.js", () => ({
  detectComposeCmd: vi.fn().mockResolvedValue("docker compose"),
  verifyRuntimeRunning: vi.fn().mockResolvedValue(undefined),
  detectPlatform: vi.fn().mockReturnValue({}),
  getComposeParts: vi.fn().mockReturnValue(["docker", ["compose"]]),
  getRuntimeBin: vi.fn().mockReturnValue("docker"),
  persistRuntime: vi.fn(),
}));

// Only the wait is mocked; dieUnhealthy is real so the lifecycle tests see
// the actual stderr line and exit code the command produces.
vi.mock("../../src/lib/health.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/health.js")
  >("../../src/lib/health.js");
  return { ...actual, waitForHealthy: vi.fn().mockResolvedValue(true) };
});

// Every interactive prompt except `stack add`'s restart question throws —
// the `stack add --id --name` test relies on this to prove it asks for
// nothing else (in particular no IBM i credentials).
vi.mock("@inquirer/prompts", () => {
  const fail = (name: string) => () => {
    throw new Error(`unexpected interactive prompt: ${name}`);
  };
  return {
    input: fail("input"),
    password: fail("password"),
    select: fail("select"),
    confirm: vi.fn().mockResolvedValue(false),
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
      expect(output).toContain("Local stacks");
      expect(output).toContain("default");
      expect(output).toContain(`http://localhost:${DEFAULT_API_PORT}`);
      // Points users at the cross-kind directory.
      expect(output).toContain("ixora instances");
    });

    it("omits external entries (they live under `ixora instances`)", async () => {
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
      expect(output).toContain("No local stacks");
      expect(output).toContain("ixora instances");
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

    it("marks only a configured default and pluralizes the pack count", async () => {
      // No IXORA_DEFAULT_INSTANCE: the resolver has no `default` fallback, so
      // nothing gets the marker.
      writeFileSync(ENV_FILE, SAMPLE_ENV);
      writeFileSync(SYSTEMS_CONFIG, SAMPLE_SYSTEMS_YAML);
      const { writeUserProfile } = await import("../../src/lib/profiles.js");
      writeUserProfile("dev", { packs: ["core"] });
      writeUserProfile("prod", { packs: ["core", "security"] });

      const { cmdSystemList } = await import("../../src/commands/system.js");
      cmdSystemList();
      const lines = consoleSpy.mock.calls.map((c) => String(c[0]));
      const row = (id: string) =>
        lines.find((l) => l.trimStart().replace(/^\*\s+/, "").startsWith(`${id} `)) ?? "";
      expect(lines.some((l) => l.includes("*"))).toBe(false);
      expect(row("dev")).toContain("1 pack");
      expect(row("dev")).not.toContain("1 packs");
      expect(row("prod")).toContain("2 packs");

      consoleSpy.mockClear();
      writeFileSync(ENV_FILE, SAMPLE_ENV + "IXORA_DEFAULT_INSTANCE='dev'\n");
      cmdSystemList();
      const marked = consoleSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.includes("*"));
      expect(marked).toHaveLength(1);
      expect(marked[0]).toMatch(/\*\s+dev /);
    });

    it("shows empty message when no managed stacks", async () => {
      writeFileSync(ENV_FILE, "IXORA_PROFILE='full'\n");
      if (existsSync(SYSTEMS_CONFIG)) unlinkSync(SYSTEMS_CONFIG);

      const { cmdSystemList } = await import("../../src/commands/system.js");
      cmdSystemList();

      const output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(output).toContain("No local stacks");
    });
  });

  describe("cmdSystemAdd", () => {
    it("registers a stack instance without IBM i credentials and points at connections add", async () => {
      writeFileSync(ENV_FILE, "IXORA_PROFILE='full'\n");
      writeFileSync(SYSTEMS_CONFIG, SAMPLE_SYSTEMS_YAML_SINGLE);

      const { cmdSystemAdd } = await import("../../src/commands/system.js");
      await cmdSystemAdd({ id: "lab", name: "Lab" });

      const { readSystems } = await import("../../src/lib/systems.js");
      expect(readSystems().find((s) => s.id === "lab")).toEqual({
        id: "lab",
        name: "Lab",
        kind: "stack",
      });
      expect(readFileSync(ENV_FILE, "utf-8")).not.toContain("SYSTEM_LAB_");
      const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(output).toContain("Restart to apply");
      expect(output).toContain(
        "ixora --instance lab connections add --host <host> --user <USER>",
      );
    });
  });

  describe("cmdSystemRemove", () => {
    it("removes a system", async () => {
      writeFileSync(ENV_FILE, "SYSTEM_DEV_HOST='h'\n");
      writeFileSync(SYSTEMS_CONFIG, SAMPLE_SYSTEMS_YAML);

      const { cmdSystemRemove } = await import("../../src/commands/system.js");
      cmdSystemRemove("dev");

      const output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(output).toContain("Removed instance");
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

  describe("assertManaged (lifecycle guard)", () => {
    it("rejects a workspace instance and points at `ixora workspace up|down`", async () => {
      const { assertManaged } = await import("../../src/commands/system.js");
      const sys = {
        id: "myagent",
        name: "myagent",
        kind: "workspace" as const,
        workspace: "/tmp/acmedev-agent",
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
      expect(exitSpy).toHaveBeenCalledWith(1);
      const errMsg = stderrSpy.mock.calls.map((c) => c[0]).join("");
      expect(errMsg).toMatch(/workspace instance, not a local stack/);
      expect(errMsg).toContain("/tmp/acmedev-agent");
      expect(errMsg).toContain("ixora workspace up|down");

      exitSpy.mockRestore();
      stderrSpy.mockRestore();
    });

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
      expect(errMsg).toMatch(/ixora --instance cloud agents list/);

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

  // `ixora stack start|restart <instance-id>` dispatches here (cli.ts routes a
  // configured id to cmdSystemStart/cmdSystemRestart). Like the whole-stack
  // path, a failed health wait must end in exit 2, not a success line.
  describe("cmdSystemStart / cmdSystemRestart (health wait)", () => {
    let exitSpy: ReturnType<typeof vi.spyOn>;
    let errSpy: ReturnType<typeof vi.spyOn>;

    const output = () =>
      consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");

    beforeEach(() => {
      writeFileSync(ENV_FILE, SAMPLE_ENV);
      writeFileSync(SYSTEMS_CONFIG, SAMPLE_SYSTEMS_YAML);
      exitSpy = vi
        .spyOn(process, "exit")
        .mockImplementation(((code?: number) => {
          throw new Error(`process.exit(${code})`);
        }) as never);
      errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => {
      exitSpy.mockRestore();
      errSpy.mockRestore();
    });

    it("waits on the instance's own api service and reports it started", async () => {
      const { waitForHealthy } = await import("../../src/lib/health.js");
      const { cmdSystemStart } = await import("../../src/commands/system.js");

      await cmdSystemStart("prod");

      expect(waitForHealthy).toHaveBeenCalledWith("docker compose", {
        service: "api-prod",
      });
      expect(output()).toContain("Instance 'prod' started");
    });

    it("exits 2 instead of claiming the instance started when the wait fails", async () => {
      const { waitForHealthy } = await import("../../src/lib/health.js");
      const { cmdSystemStart } = await import("../../src/commands/system.js");

      vi.mocked(waitForHealthy).mockResolvedValueOnce(false);
      await expect(cmdSystemStart("prod")).rejects.toThrow("process.exit(2)");

      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("Error:"));
      expect(errSpy).toHaveBeenCalledWith(
        expect.stringContaining("did not become healthy"),
      );
      expect(output()).not.toContain("Instance 'prod' started");
    });

    it("exits 2 instead of claiming the instance restarted when the wait fails", async () => {
      const { waitForHealthy } = await import("../../src/lib/health.js");
      const { cmdSystemRestart } = await import("../../src/commands/system.js");

      vi.mocked(waitForHealthy).mockResolvedValueOnce(false);
      await expect(cmdSystemRestart("prod")).rejects.toThrow(
        "process.exit(2)",
      );

      expect(waitForHealthy).toHaveBeenCalledWith("docker compose", {
        service: "api-prod",
      });
      expect(errSpy).toHaveBeenCalledWith(
        expect.stringContaining("did not become healthy"),
      );
      expect(output()).not.toContain("Instance 'prod' restarted");
    });
  });
});
