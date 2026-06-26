import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock execa so `npx` is never actually spawned. Both the `npx --version`
// prereq probe and the `npx skills add …` install resolve to a no-op.
vi.mock("execa", () => ({ execa: vi.fn().mockResolvedValue({ exitCode: 0 }) }));

const { execa } = await import("execa");
const { buildSkillsArgv } = await import("../../src/commands/skills.js");
const { createProgram } = await import("../../src/cli.js");
const { IXORA_SKILLS_REPO, SKILLS_CLI_VERSION } = await import(
  "../../src/lib/constants.js"
);

const mockedExeca = vi.mocked(execa);

describe("buildSkillsArgv — scoping guarantee", () => {
  it("defaults to `skills@<ver> add <repo>` with no flags", () => {
    expect(buildSkillsArgv({})).toEqual([
      `skills@${SKILLS_CLI_VERSION}`,
      "add",
      IXORA_SKILLS_REPO,
    ]);
  });

  it("appends -g for --global", () => {
    expect(buildSkillsArgv({ global: true })).toEqual([
      `skills@${SKILLS_CLI_VERSION}`,
      "add",
      IXORA_SKILLS_REPO,
      "-g",
    ]);
  });

  it("appends -y for --yes", () => {
    expect(buildSkillsArgv({ yes: true })).toEqual([
      `skills@${SKILLS_CLI_VERSION}`,
      "add",
      IXORA_SKILLS_REPO,
      "-y",
    ]);
  });

  it("appends both flags", () => {
    expect(buildSkillsArgv({ global: true, yes: true })).toEqual([
      `skills@${SKILLS_CLI_VERSION}`,
      "add",
      IXORA_SKILLS_REPO,
      "-g",
      "-y",
    ]);
  });

  it("always targets the Ixora repo and nothing else, for every flag combo", () => {
    for (const opts of [
      {},
      { global: true },
      { yes: true },
      { global: true, yes: true },
    ]) {
      const argv = buildSkillsArgv(opts);
      // The source repo is always present, immediately after `add`, and is the
      // only non-flag argument — there is no input that can redirect it.
      expect(argv[1]).toBe("add");
      expect(argv[2]).toBe(IXORA_SKILLS_REPO);
      expect(argv.filter((a) => !a.startsWith("-") && a !== "add")).toEqual([
        `skills@${SKILLS_CLI_VERSION}`,
        IXORA_SKILLS_REPO,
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

  it("runs `npx skills add ibmi-agi/ixora-cli`", async () => {
    await createProgram().parseAsync(["node", "ixora", "skills", "install"]);

    const addCall = mockedExeca.mock.calls.find(
      (c) => Array.isArray(c[1]) && (c[1] as string[]).includes("add"),
    );
    expect(addCall?.[0]).toBe("npx");
    expect(addCall?.[1]).toEqual([
      `skills@${SKILLS_CLI_VERSION}`,
      "add",
      IXORA_SKILLS_REPO,
    ]);
    expect(addCall?.[2]).toMatchObject({ stdio: "inherit" });
  });

  it("maps --global/--yes but never changes the repo", async () => {
    await createProgram().parseAsync([
      "node",
      "ixora",
      "skills",
      "install",
      "--global",
      "--yes",
    ]);

    const argv = installArgv();
    expect(argv?.[2]).toBe(IXORA_SKILLS_REPO);
    expect(argv).toContain("-g");
    expect(argv).toContain("-y");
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
      "build-ibmi-agent",
    ]);
  });
});
