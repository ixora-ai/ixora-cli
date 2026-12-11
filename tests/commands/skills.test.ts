import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock execa so `npx` is never actually spawned. Both the `npx --version`
// prereq probe and the `npx skills add …` install resolve to a no-op.
vi.mock("execa", () => ({ execa: vi.fn().mockResolvedValue({ exitCode: 0 }) }));

const { execa } = await import("execa");
const { buildSkillsArgv, buildSkillsUpdateArgv } = await import(
  "../../src/commands/skills.js"
);
const { createProgram } = await import("../../src/cli.js");
const { bundledSkillsDir, SKILLS_CLI_VERSION } = await import(
  "../../src/lib/constants.js"
);

const mockedExeca = vi.mocked(execa);

describe("buildSkillsArgv — scoping guarantee", () => {
  it("defaults to `skills@<ver> add <bundled plugin dir>` with no flags", () => {
    expect(buildSkillsArgv({})).toEqual([
      `skills@${SKILLS_CLI_VERSION}`,
      "add",
      bundledSkillsDir(),
    ]);
  });

  it("appends -g for --global", () => {
    expect(buildSkillsArgv({ global: true })).toEqual([
      `skills@${SKILLS_CLI_VERSION}`,
      "add",
      bundledSkillsDir(),
      "-g",
    ]);
  });

  it("appends -y for --yes", () => {
    expect(buildSkillsArgv({ yes: true })).toEqual([
      `skills@${SKILLS_CLI_VERSION}`,
      "add",
      bundledSkillsDir(),
      "-y",
    ]);
  });

  it("appends --agent for targeted agents", () => {
    expect(buildSkillsArgv({ agent: ["claude-code", "cursor"] })).toEqual([
      `skills@${SKILLS_CLI_VERSION}`,
      "add",
      bundledSkillsDir(),
      "--agent",
      "claude-code",
      "cursor",
    ]);
  });

  it("appends all flags", () => {
    expect(
      buildSkillsArgv({ global: true, yes: true, agent: ["claude-code"] }),
    ).toEqual([
      `skills@${SKILLS_CLI_VERSION}`,
      "add",
      bundledSkillsDir(),
      "-g",
      "-y",
      "--agent",
      "claude-code",
    ]);
  });

  it("always targets the bundled plugin and nothing else, for every flag combo", () => {
    for (const opts of [
      {},
      { global: true },
      { yes: true },
      { global: true, yes: true },
    ]) {
      const argv = buildSkillsArgv(opts);
      // The bundled source path is always present, immediately after `add`, and
      // is the only non-flag argument — there is no input that can redirect it.
      expect(argv[1]).toBe("add");
      expect(argv[2]).toBe(bundledSkillsDir());
      expect(argv.filter((a) => !a.startsWith("-") && a !== "add")).toEqual([
        `skills@${SKILLS_CLI_VERSION}`,
        bundledSkillsDir(),
      ]);
    }
  });
});

describe("ixora skills install — spawns scoped npx", () => {
  beforeEach(() => {
    mockedExeca.mockClear();
    mockedExeca.mockResolvedValue({ exitCode: 0 } as never);
  });

  function installArgv(): string[] | undefined {
    return mockedExeca.mock.calls
      .map((c) => c[1] as string[])
      .find((argv) => Array.isArray(argv) && argv.includes("add"));
  }

  it("runs `npx skills add <bundled plugin dir>`", async () => {
    await createProgram().parseAsync(["node", "ixora", "skills", "install"]);

    const addCall = mockedExeca.mock.calls.find(
      (c) => Array.isArray(c[1]) && (c[1] as string[]).includes("add"),
    );
    expect(addCall?.[0]).toBe("npx");
    expect(addCall?.[1]).toEqual([
      `skills@${SKILLS_CLI_VERSION}`,
      "add",
      bundledSkillsDir(),
    ]);
    expect(addCall?.[2]).toMatchObject({ stdio: "inherit" });
  });

  it("maps --global/--yes but never changes the source", async () => {
    await createProgram().parseAsync([
      "node",
      "ixora",
      "skills",
      "install",
      "--global",
      "--yes",
    ]);

    const argv = installArgv();
    expect(argv?.[2]).toBe(bundledSkillsDir());
    expect(argv).toContain("-g");
    expect(argv).toContain("-y");
  });

  it("forwards --agent to the spawned add", async () => {
    await createProgram().parseAsync([
      "node",
      "ixora",
      "skills",
      "install",
      "--agent",
      "claude-code",
    ]);

    const argv = installArgv();
    expect(argv?.[2]).toBe(bundledSkillsDir());
    expect(argv).toContain("--agent");
    expect(argv).toContain("claude-code");
  });
});

describe("ixora skills install — rejects stray source argument", () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockedExeca.mockClear();
    exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit:${code ?? 0}`);
    }) as never);
    stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    stderrSpy.mockRestore();
  });

  it("errors on `skills install other/repo` and never spawns npx", async () => {
    await expect(
      createProgram().parseAsync([
        "node",
        "ixora",
        "skills",
        "install",
        "other/repo",
      ]),
    ).rejects.toThrow(/exit:1/);

    // The excess-argument guard fires before any spawn.
    const ranAdd = mockedExeca.mock.calls.some(
      (c) => Array.isArray(c[1]) && (c[1] as string[]).includes("add"),
    );
    expect(ranAdd).toBe(false);
  });
});

describe("ixora skills list", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
  });

  it("emits both bundled skills as JSON", async () => {
    await createProgram().parseAsync([
      "node",
      "ixora",
      "skills",
      "list",
      "--json",
    ]);

    const written = stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
    const parsed = JSON.parse(written) as {
      data: { name: string; description: string }[];
    };
    expect(parsed.data.map((s) => s.name)).toEqual([
      "use-ixora",
      "build-ixora-agent",
    ]);
  });
});

describe("buildSkillsUpdateArgv — scoping guarantee", () => {
  it("re-installs the named skills from the bundle, project-scoped", () => {
    expect(buildSkillsUpdateArgv(["use-ixora"], {})).toEqual([
      `skills@${SKILLS_CLI_VERSION}`,
      "add",
      bundledSkillsDir(),
      "--skill",
      "use-ixora",
      "-y",
    ]);
  });

  it("uses -g for --global", () => {
    expect(
      buildSkillsUpdateArgv(["use-ixora", "build-ixora-agent"], { global: true }),
    ).toEqual([
      `skills@${SKILLS_CLI_VERSION}`,
      "add",
      bundledSkillsDir(),
      "--skill",
      "use-ixora",
      "--skill",
      "build-ixora-agent",
      "-g",
      "-y",
    ]);
  });

  it("forwards --agent when targeting agents", () => {
    expect(
      buildSkillsUpdateArgv(["use-ixora"], { agent: ["claude-code"] }),
    ).toEqual([
      `skills@${SKILLS_CLI_VERSION}`,
      "add",
      bundledSkillsDir(),
      "--skill",
      "use-ixora",
      "-y",
      "--agent",
      "claude-code",
    ]);
  });

  it("only ever re-installs the given names from the bundle", () => {
    const argv = buildSkillsUpdateArgv(["use-ixora"], { global: true });
    expect(argv[1]).toBe("add");
    expect(argv[2]).toBe(bundledSkillsDir());
    // The only non-flag args are the version spec, the bundle path, and the
    // caller-supplied names — never every installed skill.
    expect(argv.filter((a) => !a.startsWith("-") && a !== "add")).toEqual([
      `skills@${SKILLS_CLI_VERSION}`,
      bundledSkillsDir(),
      "use-ixora",
    ]);
  });
});

describe("ixora skills update — spawns scoped npx", () => {
  // Mock `npx skills list --json` to report both Ixora skills plus an unrelated
  // one; everything else (npx --version, the re-install spawn) is a no-op success.
  function mockInstalled(names: string[]): void {
    mockedExeca.mockReset();
    mockedExeca.mockImplementation(((_cmd: string, argv?: string[]) => {
      if (Array.isArray(argv) && argv.includes("list")) {
        return Promise.resolve({
          stdout: JSON.stringify(names.map((name) => ({ name }))),
        });
      }
      return Promise.resolve({ exitCode: 0 });
    }) as never);
  }

  // The re-install is the only spawn carrying `add` in the update flow.
  function resyncArgv(): string[] | undefined {
    return mockedExeca.mock.calls
      .map((c) => c[1] as string[])
      .find((argv) => Array.isArray(argv) && argv.includes("add"));
  }

  it("with --yes re-installs all installed Ixora skills, project-scoped", async () => {
    mockInstalled(["use-ixora", "build-ixora-agent", "some-other-skill"]);

    await createProgram().parseAsync([
      "node",
      "ixora",
      "skills",
      "update",
      "--yes",
    ]);

    // The list query is scoped to project (-p), matching the update scope.
    const listCall = mockedExeca.mock.calls.find(
      (c) => Array.isArray(c[1]) && (c[1] as string[]).includes("list"),
    );
    expect(listCall?.[1]).toContain("-p");

    // Only the two Ixora skills are re-installed — the unrelated skill is filtered.
    expect(resyncArgv()).toEqual([
      `skills@${SKILLS_CLI_VERSION}`,
      "add",
      bundledSkillsDir(),
      "--skill",
      "use-ixora",
      "--skill",
      "build-ixora-agent",
      "-y",
    ]);
  });

  it("with --global lists and re-installs in global scope", async () => {
    mockInstalled(["use-ixora"]);

    await createProgram().parseAsync([
      "node",
      "ixora",
      "skills",
      "update",
      "--global",
      "--yes",
    ]);

    const listCall = mockedExeca.mock.calls.find(
      (c) => Array.isArray(c[1]) && (c[1] as string[]).includes("list"),
    );
    expect(listCall?.[1]).toContain("-g");
    expect(resyncArgv()).toEqual([
      `skills@${SKILLS_CLI_VERSION}`,
      "add",
      bundledSkillsDir(),
      "--skill",
      "use-ixora",
      "-g",
      "-y",
    ]);
  });

  it("forwards --agent to the re-install", async () => {
    mockInstalled(["use-ixora"]);

    await createProgram().parseAsync([
      "node",
      "ixora",
      "skills",
      "update",
      "--yes",
      "--agent",
      "claude-code",
    ]);

    const argv = resyncArgv();
    expect(argv).toContain("--agent");
    expect(argv).toContain("claude-code");
  });

  it("skips the picker in a non-TTY even without --yes", async () => {
    // vitest runs without a TTY, so the update is non-interactive here.
    mockInstalled(["use-ixora", "build-ixora-agent"]);

    await createProgram().parseAsync(["node", "ixora", "skills", "update"]);

    expect(resyncArgv()).toEqual([
      `skills@${SKILLS_CLI_VERSION}`,
      "add",
      bundledSkillsDir(),
      "--skill",
      "use-ixora",
      "--skill",
      "build-ixora-agent",
      "-y",
    ]);
  });
});

describe("ixora skills update — errors when nothing is installed", () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockedExeca.mockReset();
    mockedExeca.mockImplementation(((_cmd: string, argv?: string[]) => {
      if (Array.isArray(argv) && argv.includes("list")) {
        return Promise.resolve({ stdout: "[]" });
      }
      return Promise.resolve({ exitCode: 0 });
    }) as never);
    exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit:${code ?? 0}`);
    }) as never);
    stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    stderrSpy.mockRestore();
  });

  it("exits 1 and never re-installs", async () => {
    await expect(
      createProgram().parseAsync([
        "node",
        "ixora",
        "skills",
        "update",
        "--yes",
      ]),
    ).rejects.toThrow(/exit:1/);

    const ranResync = mockedExeca.mock.calls.some(
      (c) => Array.isArray(c[1]) && (c[1] as string[]).includes("add"),
    );
    expect(ranResync).toBe(false);
  });
});
