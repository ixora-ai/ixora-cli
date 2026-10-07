import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { CLI_NAME } from "../../src/lib/flavor.js";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createProgram } from "../../src/cli.js";

describe("CLI program", () => {
  it("creates a program with correct name", () => {
    const program = createProgram();
    expect(program.name()).toBe(CLI_NAME);
  });

  it("exposes the stack group at top level", () => {
    const program = createProgram();
    const topNames = program.commands.map((c) => c.name());
    expect(topNames).toContain("stack");
  });

  it("stack group contains every relocated command", () => {
    const program = createProgram();
    const stackCmd = program.commands.find((c) => c.name() === "stack");
    expect(stackCmd).toBeDefined();
    const stackSubNames = stackCmd!.commands.map((c) => c.name());

    expect(stackSubNames).toContain("install");
    expect(stackSubNames).toContain("register");
    expect(stackSubNames).toContain("start");
    expect(stackSubNames).toContain("stop");
    expect(stackSubNames).toContain("restart");
    expect(stackSubNames).toContain("status");
    expect(stackSubNames).toContain("upgrade");
    expect(stackSubNames).toContain("uninstall");
    expect(stackSubNames).toContain("logs");
    expect(stackSubNames).toContain("version");
    expect(stackSubNames).toContain("config");
    expect(stackSubNames).toContain("packs");
    expect(stackSubNames).toContain("add");
    expect(stackSubNames).toContain("remove");
    expect(stackSubNames).toContain("list");
    // Model configuration lives in `ixora models`, against the instance's API.
    expect(stackSubNames).not.toContain("models");
  });

  it("stack packs has list and select subcommands", () => {
    const program = createProgram();
    const stackCmd = program.commands.find((c) => c.name() === "stack");
    const packsCmd = stackCmd!.commands.find((c) => c.name() === "packs");
    expect(packsCmd).toBeDefined();
    const subNames = packsCmd!.commands.map((c) => c.name());
    expect(subNames).toContain("list");
    expect(subNames).toContain("select");
  });

  it("stack config has subcommands", () => {
    const program = createProgram();
    const stackCmd = program.commands.find((c) => c.name() === "stack");
    const configCmd = stackCmd!.commands.find((c) => c.name() === "config");
    expect(configCmd).toBeDefined();
    const subNames = configCmd!.commands.map((c) => c.name());
    expect(subNames).toContain("show");
    expect(subNames).toContain("set");
    expect(subNames).toContain("edit");
  });

  it("exposes the instances group at top level with its subcommands", () => {
    const program = createProgram();
    const topNames = program.commands.map((c) => c.name());
    expect(topNames).toContain("instances");
    const instancesCmd = program.commands.find(
      (c) => c.name() === "instances",
    )!;
    const subNames = instancesCmd.commands.map((c) => c.name());
    expect(subNames).toContain("list");
    expect(subNames).toContain("add");
    expect(subNames).toContain("remove");
    expect(subNames).toContain("default");
  });

  it("exposes stack deployment options on the stack group, not at top level", () => {
    const program = createProgram();
    const topLevelNames = program.options.map((o) => o.long);
    const stackCmd = program.commands.find((c) => c.name() === "stack")!;
    const stackOptionNames = stackCmd.options.map((o) => o.long);

    for (const flag of ["--profile", "--runtime"]) {
      expect(stackOptionNames).toContain(flag);
      expect(topLevelNames).not.toContain(flag);
    }

    // --packs is a leaf option on `install` and `packs select`, not the group.
    const installCmd = stackCmd.commands.find((c) => c.name() === "install")!;
    expect(installCmd.options.map((o) => o.long)).toContain("--packs");
    expect(stackOptionNames).not.toContain("--packs");
  });

  it("puts each stack flag only on the subcommands that honour it", () => {
    const stackCmd = createProgram().commands.find((c) => c.name() === "stack")!;
    const flagsOf = (name: string) =>
      stackCmd.commands.find((c) => c.name() === name)!.options.map((o) => o.long);

    for (const flag of ["--image-version", "--no-pull", "--purge"]) {
      expect(stackCmd.options.map((o) => o.long)).not.toContain(flag);
    }
    expect(flagsOf("install")).toEqual(
      expect.arrayContaining(["--image-version", "--no-pull"]),
    );
    expect(flagsOf("upgrade")).toEqual(
      expect.arrayContaining(["--image-version", "--no-pull"]),
    );
    expect(flagsOf("uninstall")).toEqual(["--purge"]);
    for (const name of ["start", "stop", "restart", "status", "logs"]) {
      expect(flagsOf(name)).toEqual([]);
    }
  });

  it("rejects a stack flag on a command that would ignore it", async () => {
    const program = createProgram();
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
    try {
      await expect(
        program.parseAsync(["node", "test", "stack", "start", "--no-pull"]),
      ).rejects.toThrow("__exit__");
      const stderr = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
      expect(stderr).toMatch(/^Error: unknown option '--no-pull'/m);
    } finally {
      stderrSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  it("help text matches v1: -o compact scope, instances list, upgrade example", () => {
    const program = createProgram();
    const output = program.options.find((o) => o.long === "--output")!;
    expect(output.description).toContain(
      "compact applies to run, continue, resume and runs of agents, teams and workflows",
    );
    const instances = program.commands.find((c) => c.name() === "instances")!;
    const list = instances.commands.find((c) => c.name() === "list")!;
    expect(list.description()).not.toContain("running indicator");
    const stackCmd = program.commands.find((c) => c.name() === "stack")!;
    const upgrade = stackCmd.commands.find((c) => c.name() === "upgrade")!;
    expect(upgrade.registeredArguments[0].description).not.toContain("0.0.11");
    const register = stackCmd.commands.find((c) => c.name() === "register")!;
    expect(register.description()).not.toMatch(/preview/i);
  });

  it("registers hidden top-level hints for stack-only commands", () => {
    const program = createProgram();
    const hintNames = [
      "install",
      "register",
      "start",
      "stop",
      "restart",
      "upgrade",
      "uninstall",
      "logs",
      "config",
      "system",
      "version",
    ];
    for (const name of hintNames) {
      const cmd = program.commands.find((c) => c.name() === name);
      expect(cmd, `top-level hint for '${name}' must exist`).toBeDefined();
      // Hidden so they don't pollute `--help`.
      // commander exposes the hidden flag via the internal `_hidden` property.
      expect(
        (cmd as unknown as { _hidden: boolean })._hidden,
        `hint '${name}' must be hidden`,
      ).toBe(true);
    }
  });

  it("hint shim points at the stack subcommand and exits non-zero", async () => {
    const program = createProgram();
    const errSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    // The shim calls process.exit(1) directly. Throw from the mock so the
    // shim aborts cleanly without killing vitest.
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation((() => {
        throw new Error("__exit__");
      }) as never);
    let exitCode: number | undefined;
    try {
      await program.parseAsync(["node", "test", "restart"]);
    } catch (e) {
      if ((e as Error).message !== "__exit__") throw e;
      exitCode = exitSpy.mock.calls[0]?.[0] as number;
    }
    expect(exitCode).toBe(1);
    const stderr = errSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(stderr).toContain(`${CLI_NAME} stack restart`);
    expect(stderr).toContain(`${CLI_NAME} stack --help`);
    errSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it("normalizes Commander's own parser errors to the Error: prefix and exits 1", async () => {
    // Guards the `error:` → `Error:` rewrite branch of applyOutputConfig's
    // outputError hook; the unprefixed cmd.error() branch is covered by the
    // evals-run / docs-show validation tests.
    const program = createProgram();
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation((() => {
        throw new Error("__exit__");
      }) as never);
    try {
      await expect(
        program.parseAsync(["node", "test", "--bogus"]),
      ).rejects.toThrow("__exit__");
      const stderr = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
      expect(stderr).toMatch(/^Error: unknown option '--bogus'/m);
      expect(stderr).not.toMatch(/^error:/m);
      expect(stderr).toMatch(/\(run with --help for usage\)/);
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      stderrSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  it("assigns top-level commands to the Management, Development, and Runtime help groups", () => {
    const program = createProgram();
    const groupOf = (name: string) =>
      program.commands.find((c) => c.name() === name)?.helpGroup();

    for (const name of [
      "instances",
      "stack",
      "whoami",
      "login",
      "logout",
      "ui",
      "users",
      "roles",
      "service-accounts",
      "mcp",
      "connections",
      "toolkits",
      "secrets",
      "audit",
      "features",
      "help",
    ]) {
      expect(groupOf(name), `'${name}' should be in Management`).toBe(
        "Management:",
      );
    }
    for (const name of ["workspace", "skills", "explore"]) {
      expect(groupOf(name), `'${name}' should be in Development`).toBe(
        "Development:",
      );
    }
    for (const name of [
      "chat",
      "agents",
      "teams",
      "traces",
      "sessions",
      "knowledge",
      "models",
      "docs",
    ]) {
      expect(groupOf(name), `'${name}' should be in Runtime`).toBe("Runtime:");
    }
  });

  it("orders the visible sections and leads Runtime with chat", () => {
    // Point at a config that doesn't exist so gated features (workspace)
    // resolve to their defaults regardless of the developer's ~/.ixora.
    const noCfg = join(tmpdir(), "ixora-cli-test-no-config", "config.yaml");
    const visibleIn = (
      program: ReturnType<typeof createProgram>,
      group: string,
    ) =>
      program.commands
        .filter(
          (c) =>
            c.helpGroup() === group &&
            !(c as unknown as { _hidden: boolean })._hidden,
        )
        .map((c) => c.name());

    delete process.env.IXORA_FEATURE_WORKSPACE;
    const dflt = createProgram({ featureConfigPath: noCfg });
    expect(visibleIn(dflt, "Management:")).toEqual([
      "instances",
      "stack",
      "whoami",
      "login",
      "logout",
      "ui",
      "users",
      "roles",
      "service-accounts",
      "mcp",
      "connections",
      "toolkits",
      "secrets",
      "audit",
      "features",
      "help",
    ]);
    // workspace is gated off by default, leaving skills and explore in Development.
    expect(visibleIn(dflt, "Development:")).toEqual(["skills", "explore"]);
    expect(visibleIn(dflt, "Runtime:")[0]).toBe("chat");

    // Enabling the workspace feature restores it at the head of Development.
    process.env.IXORA_FEATURE_WORKSPACE = "1";
    try {
      const withWs = createProgram({ featureConfigPath: noCfg });
      expect(visibleIn(withWs, "Development:")).toEqual([
        "workspace",
        "skills",
        "explore",
      ]);
    } finally {
      delete process.env.IXORA_FEATURE_WORKSPACE;
    }
  });

  it("renders help sections in Management → Development → Runtime order", () => {
    const program = createProgram();
    const help = program.helpInformation();
    const management = help.indexOf("Management:");
    const development = help.indexOf("Development:");
    const runtime = help.indexOf("Runtime:");
    expect(management).toBeGreaterThan(-1);
    expect(development).toBeGreaterThan(management);
    expect(runtime).toBeGreaterThan(development);
  });

  it("appends an Examples section to the top-level help", () => {
    const program = createProgram();
    let out = "";
    program.configureOutput({ writeOut: (s) => (out += s) });
    program.outputHelp();
    expect(out).toContain("Examples:");
    expect(out).toContain("ixora agents run");
    expect(out).toContain("ixora sessions list");
    expect(out).toContain("ixora status");
  });

  it("scopes the Examples section to the root — subcommands omit it", () => {
    const program = createProgram();
    const sessions = program.commands.find((c) => c.name() === "sessions")!;
    let out = "";
    sessions.configureOutput({ writeOut: (s) => (out += s) });
    sessions.outputHelp();
    expect(out).not.toContain("Examples:");
  });

  it("parses --help without error", () => {
    const program = createProgram();
    program.exitOverride();
    try {
      program.parse(["node", "test", "--help"]);
    } catch (e: any) {
      // Commander throws on --help with exitOverride
      expect(e.code).toBe("commander.helpDisplayed");
    }
  });
});

describe("CLI feature gating", () => {
  const GATED = ["workflows", "evals", "approvals", "schedules", "workspace"];
  const ENV_KEYS = [
    "IXORA_FEATURE_WORKFLOWS",
    "IXORA_FEATURE_EVALS",
    "IXORA_FEATURE_APPROVALS",
    "IXORA_FEATURE_SCHEDULES",
    "IXORA_FEATURE_WORKSPACE",
  ];
  let tmpDir: string;
  let cfg: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "ixora-gate-"));
    cfg = join(tmpDir, "config.yaml");
    for (const k of ENV_KEYS) delete process.env[k];
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    for (const k of ENV_KEYS) delete process.env[k];
  });

  function isHidden(cmd: unknown): boolean {
    return (cmd as { _hidden: boolean })._hidden === true;
  }

  // Run the CLI with process.exit/console.error/stdout mocked. Mirrors the
  // hint-shim harness above: the exit mock throws "__exit__" so the action
  // aborts cleanly without killing vitest.
  async function runCli(
    argv: string[],
    opts?: { featureConfigPath?: string },
  ): Promise<{ exitCode?: number; stderr: string; stdout: string }> {
    const program = createProgram({ featureConfigPath: cfg, ...opts });
    const errLines: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((...a) => {
      errLines.push(a.join(" "));
    });
    const out: string[] = [];
    const outSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(((s: unknown) => {
        out.push(String(s));
        return true;
      }) as never);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
    let exitCode: number | undefined;
    try {
      await program.parseAsync(["node", "test", ...argv]);
    } catch (e) {
      if ((e as Error).message !== "__exit__") throw e;
      exitCode = exitSpy.mock.calls[0]?.[0] as number;
    } finally {
      errSpy.mockRestore();
      outSpy.mockRestore();
      exitSpy.mockRestore();
    }
    return { exitCode, stderr: errLines.join("\n"), stdout: out.join("") };
  }

  it("hides the gated commands by default and exposes them as hidden stubs", () => {
    const program = createProgram({ featureConfigPath: cfg });
    for (const name of GATED) {
      const cmd = program.commands.find((c) => c.name() === name);
      expect(cmd, `stub for '${name}' must exist`).toBeDefined();
      expect(isHidden(cmd), `'${name}' must be hidden when disabled`).toBe(true);
    }
  });

  it("exposes the (never-gated) features command", () => {
    const program = createProgram({ featureConfigPath: cfg });
    const features = program.commands.find((c) => c.name() === "features");
    expect(features).toBeDefined();
    expect(isHidden(features)).toBe(false);
    const subs = features!.commands.map((c) => c.name());
    expect(subs).toEqual(expect.arrayContaining(["list", "enable", "disable"]));
  });

  it("a disabled command errors with the enable hint and exits 1", async () => {
    const { exitCode, stderr } = await runCli(["workflows", "list"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("disabled");
    expect(stderr).toContain("ixora features enable workflows");
  });

  it("a disabled command's --help and -h error (not a help screen / exit 0)", async () => {
    for (const flag of ["--help", "-h"]) {
      const { exitCode, stderr } = await runCli(["workflows", flag]);
      expect(exitCode, `'workflows ${flag}' must exit 1`).toBe(1);
      expect(stderr).toContain("ixora features enable workflows");
    }
  });

  it("`help <disabled>` errors with the enable hint, not a stub help screen", async () => {
    const { exitCode, stderr } = await runCli(["help", "workflows"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("ixora features enable workflows");
  });

  it("an env override mounts the real command (visible, with subcommands)", () => {
    process.env.IXORA_FEATURE_WORKFLOWS = "1";
    const program = createProgram({ featureConfigPath: cfg });
    const wf = program.commands.find((c) => c.name() === "workflows");
    expect(wf).toBeDefined();
    expect(isHidden(wf)).toBe(false);
    expect(wf!.commands.map((c) => c.name())).toEqual(
      expect.arrayContaining(["list", "run"]),
    );
  });

  it("a config-file flag mounts the real command", () => {
    writeFileSync(cfg, "features:\n  workflows: true\n");
    const program = createProgram({ featureConfigPath: cfg });
    const wf = program.commands.find((c) => c.name() === "workflows");
    expect(isHidden(wf)).toBe(false);
    expect(wf!.commands.map((c) => c.name())).toContain("run");
  });

  it("the disabled workspace stub answers to the deprecated `infra` alias", async () => {
    const { exitCode, stderr } = await runCli(["infra", "create"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("ixora features enable workspace");
  });

  it("enabling workspace mounts the real command with its subcommands", () => {
    process.env.IXORA_FEATURE_WORKSPACE = "1";
    const program = createProgram({ featureConfigPath: cfg });
    const ws = program.commands.find((c) => c.name() === "workspace");
    expect(ws).toBeDefined();
    expect(isHidden(ws)).toBe(false);
    expect(ws!.commands.map((c) => c.name())).toContain("create");
    expect(ws!.aliases()).toContain("infra");
  });

  it("env override outranks the config file in both directions", () => {
    writeFileSync(cfg, "features:\n  workflows: true\n");
    process.env.IXORA_FEATURE_WORKFLOWS = "0";
    let wf = createProgram({ featureConfigPath: cfg }).commands.find(
      (c) => c.name() === "workflows",
    );
    expect(isHidden(wf)).toBe(true); // env off wins over config on

    writeFileSync(cfg, "features:\n  workflows: false\n");
    process.env.IXORA_FEATURE_WORKFLOWS = "1";
    wf = createProgram({ featureConfigPath: cfg }).commands.find(
      (c) => c.name() === "workflows",
    );
    expect(isHidden(wf)).toBe(false); // env on wins over config off
  });

  it("help --json omits disabled features from commands and lists them in disabledFeatures", async () => {
    writeFileSync(cfg, "features:\n  workflows: true\n");
    const { stdout } = await runCli(["help", "--json"]);
    const tree = JSON.parse(stdout);
    const topNames = tree.commands.map((c: { name: string }) => c.name);
    expect(topNames).toContain("workflows"); // enabled → in the tree
    expect(topNames).not.toContain("evals"); // disabled → hidden
    const disabled = tree.disabledFeatures.map((d: { name: string }) => d.name);
    expect(disabled).toEqual(
      expect.arrayContaining(["evals", "approvals", "schedules"]),
    );
    expect(disabled).not.toContain("workflows");
    expect(tree.disabledFeatures[0]).toHaveProperty("enable");
  });
});
