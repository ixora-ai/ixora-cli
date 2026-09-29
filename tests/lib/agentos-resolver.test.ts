import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { DEFAULT_API_PORT } from "../../src/lib/flavor.js";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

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
    get COMPOSE_FILE() {
      return join(tmpDir, "docker-compose.yml");
    },
  };
});

const selectFn = vi.fn();
vi.mock("@inquirer/prompts", async () => {
  const actual =
    await vi.importActual<typeof import("@inquirer/prompts")>("@inquirer/prompts");
  return { ...actual, select: selectFn };
});

const {
  resolveAgentOSTarget,
  resolveAgentOSTargetOrExit,
  ResolverError,
  runningSystemsFromPsJson,
} = await import("../../src/lib/agentos-resolver.js");
const { Command } = await import("commander");
const { setAgentOSContext } = await import("../../src/lib/agentos-context.js");
const { getClient, resetClient } = await import(
  "../../src/lib/agentos-client.js"
);
const { DOCKER_PS_NDJSON, PODMAN_PS_JSON } = await import(
  "../helpers/fixtures.js"
);

function runningOf(...ids: string[]): () => Promise<Set<string>> {
  return async () => new Set(ids);
}

describe("runningSystemsFromPsJson", () => {
  it("extracts api-<id> systems from docker compose v2 NDJSON", () => {
    expect(runningSystemsFromPsJson(DOCKER_PS_NDJSON)).toEqual(
      new Set(["default"]),
    );
  });

  it("extracts api-<id> systems from podman-compose ps JSON (service in labels)", () => {
    expect(runningSystemsFromPsJson(PODMAN_PS_JSON)).toEqual(
      new Set(["default"]),
    );
  });

  it("ignores non-running and non-api services", () => {
    const out = JSON.stringify([
      { Service: "api-dev", State: "exited" },
      { Service: "ui", State: "running" },
    ]);
    expect(runningSystemsFromPsJson(out)).toEqual(new Set());
  });

  it("returns empty set for empty output", () => {
    expect(runningSystemsFromPsJson("")).toEqual(new Set());
  });
});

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

  it("--url override skips system resolution entirely", async () => {
    const ctx = await resolveAgentOSTarget(
      { url: "http://example:9000" },
      { discoverRunning: runningOf() },
    );
    expect(ctx.baseUrl).toBe("http://example:9000");
    expect(ctx.instanceId).toBeUndefined();
  });

  it("picks the only running managed system implicitly", async () => {
    writeFileSync(
      configFile,
      `systems:
  - id: prod1
    name: 'P'
    kind: managed
    mode: full
`,
    );
    const ctx = await resolveAgentOSTarget(
      {},
      { discoverRunning: runningOf("prod1") },
    );
    expect(ctx.instanceId).toBe("prod1");
    expect(ctx.baseUrl).toBe(`http://localhost:${DEFAULT_API_PORT}`);
  });

  it("picks the only external system implicitly (no docker required)", async () => {
    writeFileSync(
      configFile,
      `systems:
  - id: personal
    name: 'X'
    kind: external
    url: 'http://localhost:8080'
`,
    );
    const ctx = await resolveAgentOSTarget(
      {},
      { discoverRunning: runningOf() },
    );
    expect(ctx.instanceId).toBe("personal");
    expect(ctx.baseUrl).toBe("http://localhost:8080");
  });

  it("requires --instance when 1 managed running + 1 external (ambiguous)", async () => {
    writeFileSync(
      configFile,
      `systems:
  - id: prod1
    name: 'P'
    kind: managed
    mode: full
  - id: cloud
    name: 'C'
    kind: external
    url: 'https://x'
`,
    );

    const err = await resolveAgentOSTarget(
      {},
      { discoverRunning: runningOf("prod1") },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ResolverError);
    if (!(err instanceof ResolverError)) throw new Error("unreachable");
    expect(err.reason).toBe("ambiguous");
    expect(err.message).toMatch(/Multiple instances are available/);
    expect(err.available?.map((s) => s.id)).toEqual(["prod1", "cloud"]);
    expect(err.defaultSystemId).toBeUndefined();
  });

  it("ambiguous ResolverError carries the configured-but-unavailable default", async () => {
    writeFileSync(
      configFile,
      `systems:
  - id: prod1
    name: 'P'
    kind: managed
    mode: full
  - id: cloud
    name: 'C'
    kind: external
    url: 'https://x'
`,
    );
    writeFileSync(envFile, "IXORA_DEFAULT_INSTANCE='gone'\n");

    const err = await resolveAgentOSTarget(
      {},
      { discoverRunning: runningOf("prod1") },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ResolverError);
    if (!(err instanceof ResolverError)) throw new Error("unreachable");
    expect(err.reason).toBe("ambiguous");
    expect(err.message).toMatch(
      /Default instance 'gone' is configured but not currently available/,
    );
    expect(err.defaultSystemId).toBe("gone");
  });

  it("--instance targets external without requiring a running container", async () => {
    writeFileSync(
      configFile,
      `systems:
  - id: prod1
    name: 'P'
    kind: managed
    mode: full
  - id: cloud
    name: 'C'
    kind: external
    url: 'https://agentos.example.com'
`,
    );
    const ctx = await resolveAgentOSTarget(
      { instance: "cloud" },
      { discoverRunning: runningOf("prod1") },
    );
    expect(ctx.instanceId).toBe("cloud");
    expect(ctx.baseUrl).toBe("https://agentos.example.com");
  });

  it("--instance on a not-running managed system errors clearly", async () => {
    writeFileSync(
      configFile,
      `systems:
  - id: prod1
    name: 'P'
    kind: managed
    mode: full
`,
    );

    const err = await resolveAgentOSTarget(
      { instance: "prod1" },
      { discoverRunning: runningOf() },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ResolverError);
    if (!(err instanceof ResolverError)) throw new Error("unreachable");
    expect(err.reason).toBe("not-running");
    expect(err.message).toMatch(/is not running/);
    expect(err.available).toBeUndefined();
  });

  it("port stability: external between two managed does NOT shift the second managed's port", async () => {
    writeFileSync(
      configFile,
      `systems:
  - id: prod1
    name: 'P'
    kind: managed
    mode: full
  - id: cloud
    name: 'C'
    kind: external
    url: 'https://x'
  - id: sandbox
    name: 'S'
    kind: managed
    mode: full
`,
    );
    const ctx = await resolveAgentOSTarget(
      { instance: "sandbox" },
      { discoverRunning: runningOf("sandbox") },
    );
    // sandbox is the 2nd managed entry → base + 1 (not base + 2 by raw index).
    expect(ctx.baseUrl).toBe(`http://localhost:${DEFAULT_API_PORT + 1}`);
  });

  it("--key flag overrides SYSTEM_<ID>_AGENTOS_KEY env", async () => {
    writeFileSync(
      configFile,
      `systems:
  - id: cloud
    name: 'C'
    kind: external
    url: 'https://x'
`,
    );
    writeFileSync(envFile, "SYSTEM_CLOUD_AGENTOS_KEY='stored'\n");

    const ctx = await resolveAgentOSTarget(
      { instance: "cloud", key: "override" },
      { discoverRunning: runningOf() },
    );
    expect(ctx.securityKey).toBe("override");
  });

  it("env auth key flows through for external systems", async () => {
    writeFileSync(
      configFile,
      `systems:
  - id: cloud
    name: 'C'
    kind: external
    url: 'https://x'
`,
    );
    writeFileSync(envFile, "SYSTEM_CLOUD_AGENTOS_KEY='sk-from-env'\n");

    const ctx = await resolveAgentOSTarget(
      { instance: "cloud" },
      { discoverRunning: runningOf() },
    );
    expect(ctx.securityKey).toBe("sk-from-env");
  });

  it("IXORA_DEFAULT_INSTANCE picks ambiguous case when set and available", async () => {
    writeFileSync(
      configFile,
      `systems:
  - id: prod1
    name: 'P'
    kind: managed
    mode: full
  - id: cloud
    name: 'C'
    kind: external
    url: 'https://x'
`,
    );
    writeFileSync(envFile, "IXORA_DEFAULT_INSTANCE='cloud'\n");

    const ctx = await resolveAgentOSTarget(
      {},
      { discoverRunning: runningOf("prod1") },
    );
    expect(ctx.instanceId).toBe("cloud");
  });

  it("honors the legacy IXORA_DEFAULT_SYSTEM when IXORA_DEFAULT_INSTANCE is absent (back-compat)", async () => {
    writeFileSync(
      configFile,
      `systems:
  - id: prod1
    name: 'P'
    kind: stack
  - id: cloud
    name: 'C'
    kind: external
    url: 'https://x'
`,
    );
    writeFileSync(envFile, "IXORA_DEFAULT_SYSTEM='cloud'\n");

    const ctx = await resolveAgentOSTarget(
      {},
      { discoverRunning: runningOf("prod1") },
    );
    expect(ctx.instanceId).toBe("cloud");
  });

  describe("resolveAgentOSTargetOrExit", () => {
    it("prints `Error:` to stderr and exits 1 on resolution failure", async () => {
      writeFileSync(
        configFile,
        `systems:
  - id: prod1
    name: 'P'
    kind: managed
    mode: full
  - id: cloud
    name: 'C'
    kind: external
    url: 'https://x'
`,
      );

      const exitSpy = vi
        .spyOn(process, "exit")
        .mockImplementation(((_code?: number) => {
          throw new Error("__exit__");
        }) as never);
      const stderrSpy = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);

      await expect(
        resolveAgentOSTargetOrExit(
          {},
          { discoverRunning: runningOf("prod1") },
        ),
      ).rejects.toThrow("__exit__");
      expect(exitSpy).toHaveBeenCalledWith(1);
      const errMsg = stderrSpy.mock.calls.map((c) => c[0]).join("");
      expect(errMsg).toMatch(/Error:/);
      expect(errMsg).toMatch(/Multiple instances are available/);

      exitSpy.mockRestore();
      stderrSpy.mockRestore();
    });

    it("returns the resolved context untouched on success", async () => {
      writeFileSync(
        configFile,
        `systems:
  - id: personal
    name: 'X'
    kind: external
    url: 'http://localhost:8080'
`,
      );
      const ctx = await resolveAgentOSTargetOrExit(
        {},
        { discoverRunning: runningOf() },
      );
      expect(ctx.instanceId).toBe("personal");
      expect(ctx.baseUrl).toBe("http://localhost:8080");
    });
  });
});

describe("resolveAgentOSTarget — workspace systems", () => {
  let wsDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "ixora-tpl-resolve-"));
    configFile = join(tmpDir, "ixora-systems.yaml");
    envFile = join(tmpDir, ".env");
    wsDir = join(tmpDir, "cool-agent");
    mkdirSync(wsDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  const writeTemplate = (workspace: string = wsDir): void => {
    writeFileSync(
      configFile,
      `systems:
  - id: cool-agent
    name: 'Cool Agent'
    kind: workspace
    workspace: '${workspace}'
`,
    );
  };

  const endpointOf =
    (baseUrl: string | null) =>
    async (): Promise<{ baseUrl: string; publishedPort: number } | null> =>
      baseUrl
        ? { baseUrl, publishedPort: Number(baseUrl.split(":").pop()) }
        : null;

  it("picks a running workspace implicitly and uses its discovered URL", async () => {
    writeTemplate();
    const ctx = await resolveAgentOSTarget(
      {},
      {
        discoverRunning: runningOf(),
        discoverWorkspace: endpointOf("http://localhost:18099"),
      },
    );
    expect(ctx.instanceId).toBe("cool-agent");
    expect(ctx.baseUrl).toBe("http://localhost:18099");
  });

  it("excludes a stopped workspace from the available set", async () => {
    writeFileSync(
      configFile,
      `systems:
  - id: prod1
    name: 'P'
    kind: managed
    mode: full
  - id: cool-agent
    name: 'Cool Agent'
    kind: workspace
    workspace: '${wsDir}'
`,
    );
    const ctx = await resolveAgentOSTarget(
      {},
      {
        discoverRunning: runningOf("prod1"),
        discoverWorkspace: endpointOf(null), // workspace stopped
      },
    );
    expect(ctx.instanceId).toBe("prod1");
  });

  it("--instance on a stopped workspace fails with workspace-not-running + workspace up hint", async () => {
    writeTemplate();
    const err = await resolveAgentOSTarget(
      { instance: "cool-agent" },
      { discoverRunning: runningOf(), discoverWorkspace: endpointOf(null) },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ResolverError);
    expect((err as InstanceType<typeof ResolverError>).reason).toBe(
      "workspace-not-running",
    );
    expect((err as Error).message).toContain("ixora workspace up");
  });

  it("--instance on a workspace whose workspace is gone says to remove it (no probe)", async () => {
    writeTemplate(join(tmpDir, "deleted-workspace"));
    const probe = vi.fn(endpointOf("http://localhost:18099"));
    const err = await resolveAgentOSTarget(
      { instance: "cool-agent" },
      { discoverRunning: runningOf(), discoverWorkspace: probe },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ResolverError);
    expect((err as Error).message).toContain("no longer exists");
    expect(probe).not.toHaveBeenCalled();
  });

  it("labels workspaces as (workspace) in the ambiguity error", async () => {
    writeFileSync(
      configFile,
      `systems:
  - id: prod1
    name: 'P'
    kind: managed
    mode: full
  - id: cool-agent
    name: 'Cool Agent'
    kind: workspace
    workspace: '${wsDir}'
`,
    );
    const err = await resolveAgentOSTarget(
      {},
      {
        discoverRunning: runningOf("prod1"),
        discoverWorkspace: endpointOf("http://localhost:18099"),
      },
    ).catch((e: unknown) => e);
    expect((err as InstanceType<typeof ResolverError>).reason).toBe("ambiguous");
    expect((err as Error).message).toContain("cool-agent (workspace)");
  });

  it("none-available lists a stopped workspace with its start hint", async () => {
    writeTemplate();
    const err = await resolveAgentOSTarget(
      {},
      { discoverRunning: runningOf(), discoverWorkspace: endpointOf(null) },
    ).catch((e: unknown) => e);
    expect((err as InstanceType<typeof ResolverError>).reason).toBe(
      "none-available",
    );
    expect((err as Error).message).toContain("ixora workspace up");
  });
});

// 2+ available, no usable default: a command that can prompt (a terminal on
// stdin and stderr, table output) asks which instance; any other keeps the
// "ambiguous" error. The harness mirrors the root preAction hook: resolve once
// with the action command, stash the context, then the action's requests.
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
          { discoverRunning: runningOf("zeta"), cmd: actionCmd },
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
    // Config order differs from label order: the prompt lists alpha first.
    writeFileSync(
      configFile,
      `systems:
  - id: zeta
    name: 'Z'
    kind: stack
  - id: down
    name: 'D'
    kind: stack
  - id: alpha
    name: 'A'
    kind: external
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
      "alpha  external  https://alpha.test:9001",
      `zeta  stack  http://localhost:${DEFAULT_API_PORT}`,
    ]);
    const urls = requestedUrls();
    expect(urls).toHaveLength(2);
    for (const url of urls) expect(url.startsWith(`http://localhost:${DEFAULT_API_PORT}/`)).toBe(true);
    expect(stderr).toContain("Tip: set a default with: ixora instances default zeta\n");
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
        "Multiple instances are available. Specify --instance <name>.\nTip: configure a default with `ixora instances default <id>`.\nAvailable: alpha (external), zeta\n",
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

  it.each([
    ["down", "Instance (default 'down' is not running)"],
    ["gone", "Instance (default 'gone' is not configured)"],
  ])(
    "names a configured default %s that is not available",
    async (defaultId, message) => {
      writeFileSync(envFile, `IXORA_DEFAULT_INSTANCE='${defaultId}'\n`);
      await runList();
      expect(selectFn.mock.calls[0]![0]).toMatchObject({ message });
      expect(stderr).toContain("Tip: set a default with: ixora instances default zeta");
    },
  );

  it("an available default is used without asking and without the tip", async () => {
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
