import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CLI_NAME } from "../../src/lib/flavor.js";

let tmpDir: string;
let configFile: string;
let envFile: string;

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

const selectFn = vi.fn();
vi.mock("@inquirer/prompts", async () => {
  const actual =
    await vi.importActual<typeof import("@inquirer/prompts")>("@inquirer/prompts");
  return { ...actual, select: selectFn };
});

const { resolveAgentOSTarget, resolveAgentOSTargetOrExit, ResolverError } =
  await import("../../src/lib/agentos-resolver.js");
const { Command } = await import("commander");
const { setAgentOSContext } = await import("../../src/lib/agentos-context.js");
const { getClient, resetClient } = await import(
  "../../src/lib/agentos-client.js"
);

const TWO = `systems:
  - id: local
    name: 'L'
    url: 'http://localhost:8000'
  - id: cloud
    name: 'C'
    url: 'https://x.example.com'
`;

describe("resolveAgentOSTarget", () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "ixora-resolve-"));
    configFile = join(tmpDir, "ixora-systems.yaml");
    envFile = join(tmpDir, ".env");
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it("--url override skips instance resolution entirely", async () => {
    const ctx = await resolveAgentOSTarget({ url: "http://example:9000" });
    expect(ctx.baseUrl).toBe("http://example:9000");
    expect(ctx.instanceId).toBeUndefined();
  });

  it("says how to register one when none is configured", async () => {
    const err = await resolveAgentOSTarget({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ResolverError);
    if (!(err instanceof ResolverError)) throw new Error("unreachable");
    expect(err.reason).toBe("no-systems");
    expect(err.message).toContain(`${CLI_NAME} instances add`);
    expect(err.message).not.toContain("stack");
  });

  it("names 0.x entries when they are all the file holds", async () => {
    writeFileSync(configFile, `systems:\n  - id: default\n    name: 'Default'\n    kind: stack\n`);
    const err = await resolveAgentOSTarget({}).catch((e: unknown) => e);
    if (!(err instanceof ResolverError)) throw new Error("expected a ResolverError");
    expect(err.reason).toBe("no-systems");
    expect(err.message).toContain("default in");
    expect(err.message).toContain(`${CLI_NAME} instances remove <id>`);
    expect(err.message).toContain("release-notes/v1.md");
  });

  it("picks the only configured instance and uses its URL as given", async () => {
    writeFileSync(
      configFile,
      `systems:
  - id: personal
    name: 'X'
    url: 'http://localhost:8080'
`,
    );
    const ctx = await resolveAgentOSTarget({});
    expect(ctx.instanceId).toBe("personal");
    expect(ctx.baseUrl).toBe("http://localhost:8080");
  });

  it("never runs a container command: a local instance is a URL like any other", async () => {
    writeFileSync(configFile, TWO);
    const ctx = await resolveAgentOSTarget({ instance: "local" });
    expect(ctx.baseUrl).toBe("http://localhost:8000");
  });

  it("requires --instance when 2+ are configured and no default is set", async () => {
    writeFileSync(configFile, TWO);
    const err = await resolveAgentOSTarget({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ResolverError);
    if (!(err instanceof ResolverError)) throw new Error("unreachable");
    expect(err.reason).toBe("ambiguous");
    expect(err.message).toMatch(/Multiple instances are configured/);
    expect(err.message).toContain("cloud (remote), local (local)");
    expect(err.available?.map((s) => s.id)).toEqual(["local", "cloud"]);
    expect(err.defaultSystemId).toBeUndefined();
  });

  it("ambiguous ResolverError carries a default that is not configured", async () => {
    writeFileSync(configFile, TWO);
    writeFileSync(envFile, "IXORA_DEFAULT_INSTANCE='gone'\n");
    const err = await resolveAgentOSTarget({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ResolverError);
    if (!(err instanceof ResolverError)) throw new Error("unreachable");
    expect(err.reason).toBe("ambiguous");
    expect(err.message).toMatch(/Default instance 'gone' is not configured/);
    expect(err.defaultSystemId).toBe("gone");
  });

  it("--instance names an unknown instance clearly", async () => {
    writeFileSync(configFile, TWO);
    const err = await resolveAgentOSTarget({ instance: "nope" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ResolverError);
    if (!(err instanceof ResolverError)) throw new Error("unreachable");
    expect(err.reason).toBe("unknown-system");
    expect(err.message).toContain("No such instance 'nope'");
  });

  it("--key flag overrides SYSTEM_<ID>_AGENTOS_KEY env", async () => {
    writeFileSync(configFile, TWO);
    writeFileSync(envFile, "SYSTEM_CLOUD_AGENTOS_KEY='stored'\n");
    const ctx = await resolveAgentOSTarget({ instance: "cloud", key: "override" });
    expect(ctx.securityKey).toBe("override");
  });

  it("the stored key flows through", async () => {
    writeFileSync(configFile, TWO);
    writeFileSync(envFile, "SYSTEM_CLOUD_AGENTOS_KEY='sk-from-env'\n");
    const ctx = await resolveAgentOSTarget({ instance: "cloud" });
    expect(ctx.securityKey).toBe("sk-from-env");
  });

  it("IXORA_DEFAULT_INSTANCE picks among 2+", async () => {
    writeFileSync(configFile, TWO);
    writeFileSync(envFile, "IXORA_DEFAULT_INSTANCE='cloud'\n");
    const ctx = await resolveAgentOSTarget({});
    expect(ctx.instanceId).toBe("cloud");
  });

  it("honors the legacy IXORA_DEFAULT_SYSTEM when IXORA_DEFAULT_INSTANCE is absent", async () => {
    writeFileSync(configFile, TWO);
    writeFileSync(envFile, "IXORA_DEFAULT_SYSTEM='cloud'\n");
    const ctx = await resolveAgentOSTarget({});
    expect(ctx.instanceId).toBe("cloud");
  });

  describe("resolveAgentOSTargetOrExit", () => {
    it("prints `Error:` to stderr and exits 1 on resolution failure", async () => {
      writeFileSync(configFile, TWO);
      const exitSpy = vi
        .spyOn(process, "exit")
        .mockImplementation(((_code?: number) => {
          throw new Error("__exit__");
        }) as never);
      const stderrSpy = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);

      await expect(resolveAgentOSTargetOrExit({})).rejects.toThrow("__exit__");
      expect(exitSpy).toHaveBeenCalledWith(1);
      const errMsg = stderrSpy.mock.calls.map((c) => c[0]).join("");
      expect(errMsg).toMatch(/Error:/);
      expect(errMsg).toMatch(/Multiple instances are configured/);

      exitSpy.mockRestore();
      stderrSpy.mockRestore();
    });

    it("returns the resolved context untouched on success", async () => {
      writeFileSync(
        configFile,
        `systems:
  - id: personal
    name: 'X'
    url: 'http://localhost:8080'
`,
      );
      const ctx = await resolveAgentOSTargetOrExit({});
      expect(ctx.instanceId).toBe("personal");
      expect(ctx.baseUrl).toBe("http://localhost:8080");
    });
  });
});

describe("resolveAgentOSTarget — choosing an instance at a terminal", () => {
  const ttyStreams = [process.stdin, process.stdout, process.stderr];
  const savedTTY = ttyStreams.map((s) =>
    Object.getOwnPropertyDescriptor(s, "isTTY"),
  );
  let fetchFn: ReturnType<typeof vi.fn>;
  let stderr: string;

  function setTTY(stdin: boolean, stderrTTY = stdin, stdout = stdin): void {
    const values = [stdin, stdout, stderrTTY];
    ttyStreams.forEach((s, i) =>
      Object.defineProperty(s, "isTTY", {
        value: values[i] ? true : undefined,
        configurable: true,
      }),
    );
  }

  /** `ixora list [global flags]`: resolves, then makes two requests. */
  async function runList(args: string[] = []): Promise<void> {
    const program = new Command()
      .option("-i, --instance <name>")
      .option("--url <url>")
      .option("--json [fields]")
      .option("-o, --output <format>")
      .exitOverride();
    program.hook("preAction", async (thisCmd, actionCmd) => {
      const o = thisCmd.opts();
      setAgentOSContext(
        await resolveAgentOSTargetOrExit(
          { instance: o.instance, url: o.url },
          { cmd: actionCmd },
        ),
      );
    });
    program.command("list").action(async (_opts, cmd: InstanceType<typeof Command>) => {
      await getClient(cmd).request("GET", "/agents");
      await getClient(cmd).request("GET", "/teams");
    });
    await program.parseAsync(["node", "ixora", "list", ...args]);
  }

  const requestedUrls = (): string[] =>
    fetchFn.mock.calls.map((c) => String(c[0] instanceof Request ? c[0].url : c[0]));
  const choiceNames = (): string[] =>
    (selectFn.mock.calls[0]![0] as { choices: Array<{ name: string }> }).choices.map(
      (c) => c.name.replace(/\u001b\[[0-9;]*m/g, ""),
    );

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "ixora-resolve-pick-"));
    configFile = join(tmpDir, "ixora-systems.yaml");
    envFile = join(tmpDir, ".env");
    // Config order differs from id order: the prompt lists alpha first.
    writeFileSync(
      configFile,
      `systems:
  - id: zeta
    name: 'Z'
    url: 'http://localhost:8000'
  - id: alpha
    name: 'A'
    url: 'https://alpha.test:9001'
`,
    );
    setTTY(true);
    resetClient();
    selectFn.mockReset();
    selectFn.mockImplementation(
      async (cfg: { choices: Array<{ value: { id: string } }> }) =>
        cfg.choices.find((c) => c.value.id === "zeta")!.value,
    );
    fetchFn = vi.fn(
      async () =>
        new Response("[]", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchFn);
    stderr = "";
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`__exit_${code}__`);
    }) as never);
  });

  afterEach(() => {
    ttyStreams.forEach((s, i) => {
      const d = savedTTY[i];
      if (d) Object.defineProperty(s, "isTTY", d);
      else delete (s as { isTTY?: boolean }).isTTY;
    });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("asks once, lists instances as the error does, and every request goes to the pick", async () => {
    await runList();

    expect(selectFn).toHaveBeenCalledTimes(1);
    expect(selectFn.mock.calls[0]![0]).toMatchObject({ message: "Instance" });
    expect(choiceNames()).toEqual([
      "alpha  remote  https://alpha.test:9001",
      "zeta  local  http://localhost:8000",
    ]);
    const urls = requestedUrls();
    expect(urls).toHaveLength(2);
    for (const url of urls) expect(url.startsWith("http://localhost:8000/")).toBe(true);
    expect(stderr).toContain(`Tip: set a default with: ${CLI_NAME} instances default zeta\n`);
  });

  it.each([
    ["stdin is piped", () => setTTY(false, true, true), []],
    ["stderr is redirected", () => setTTY(true, false, true), []],
    ["-o json", () => setTTY(true), ["-o", "json"]],
    ["-o compact", () => setTTY(true), ["-o", "compact"]],
    ["--json", () => setTTY(true), ["--json"]],
  ] as Array<[string, () => void, string[]]>)(
    "keeps the ambiguity error when %s",
    async (_why, setup, args) => {
      setup();
      await expect(runList(args)).rejects.toThrow("__exit_1__");
      expect(selectFn).not.toHaveBeenCalled();
      expect(fetchFn).not.toHaveBeenCalled();
      expect(stderr).toContain(
        `Multiple instances are configured. Specify --instance <name>.\nTip: configure a default with \`${CLI_NAME} instances default <id>\`.\nConfigured: alpha (remote), zeta (local)\n`,
      );
    },
  );

  it("--url and --instance never ask", async () => {
    await runList(["--url", "https://direct.test:7000"]);
    await runList(["-i", "alpha"]);
    expect(selectFn).not.toHaveBeenCalled();
    expect(requestedUrls().map((u) => new URL(u).host)).toEqual([
      "direct.test:7000",
      "direct.test:7000",
      "direct.test:7000",
      "direct.test:7000",
    ]);
  });

  it("names a configured default that is not configured", async () => {
    writeFileSync(envFile, "IXORA_DEFAULT_INSTANCE='gone'\n");
    await runList();
    expect(selectFn.mock.calls[0]![0]).toMatchObject({
      message: "Instance (default 'gone' is not configured)",
    });
    expect(stderr).toContain(`Tip: set a default with: ${CLI_NAME} instances default zeta`);
  });

  it("a configured default is used without asking and without the tip", async () => {
    writeFileSync(envFile, "IXORA_DEFAULT_INSTANCE='alpha'\n");
    await runList();
    expect(selectFn).not.toHaveBeenCalled();
    expect(stderr).not.toContain("Tip:");
    expect(requestedUrls()[0]).toMatch(/^https:\/\/alpha\.test:9001\//);
  });

  it("Ctrl-C at the question propagates the prompt cancellation", async () => {
    const cancelled = Object.assign(new Error("User force closed the prompt"), {
      name: "ExitPromptError",
    });
    selectFn.mockRejectedValue(cancelled);
    await expect(runList()).rejects.toBe(cancelled);
    expect(process.exit).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
