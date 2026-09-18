import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Asserts the `agents init/create/apply/update/delete` subcommands on the v1
// manifest flow:
//   * spec resolution from -f file / flags, flag overrides winning, local file
//     forms (instructions {file}, ibmi_files, --ibmi-tools) inlined client-side
//   * POST /components:compile, then agno's native routes: POST /components
//     (create), GET …/configs/current + guarded POST …/configs (apply/update)
//   * unchanged detection, guard conflicts (409), already-exists / archived
//   * --dry-run compiles but never writes
//   * client-side validation (unknown keys, bad model, --options) before any request

const requestFn = vi.fn();
const agentsGetFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    agents = { get: agentsGetFn };
  }
  class StubError extends Error {}
  class APIError extends Error {
    status: number;
    constructor(status: number, message = "") {
      super(message);
      this.status = status;
    }
  }
  return {
    AgentOSClient,
    APIError,
    AuthenticationError: StubError,
    BadRequestError: StubError,
    InternalServerError: StubError,
    NotFoundError: StubError,
    RateLimitError: StubError,
    RemoteServerUnavailableError: StubError,
    UnprocessableEntityError: StubError,
  };
});

const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");
const { APIError } = await import("@worksofadam/agentos-sdk");

const BASE = ["--url", "http://test"];
const MODEL = "anthropic:claude-sonnet-4-6";

type Call = { method: string; path: string; body?: Record<string, unknown> };

function compiledFor(manifest: Record<string, unknown>, id: string | null) {
  return {
    component: {
      component_id: id,
      component_type: "agent",
      name: manifest.name ?? "Demo Agent",
      description: manifest.description ?? "",
      metadata: { ixora: { manifest_version: "ixora/v1" } },
      config: { name: manifest.name ?? "Demo Agent", instructions: manifest.instructions ?? "", tools: [] },
      stage: manifest.stage ?? "published",
    },
    warnings: [],
    resolved: { model: MODEL, toolsets: [], ibmi_tools: 0, skills: [] },
  };
}

/**
 * Route the mocked SDK request() by method+path. `current` is what
 * GET /components/{id}/configs/current answers (null → 404).
 */
function routeRequests(opts: {
  current?: { version: number; stage: string; config: Record<string, unknown> } | null;
  archived?: boolean;
  createError?: Error;
  configError?: Error;
  compileId?: string | null | "from-manifest";
}) {
  const calls: Call[] = [];
  requestFn.mockImplementation(async (method: string, path: string, options?: { body?: unknown }) => {
    const body = options?.body as Record<string, unknown> | undefined;
    calls.push({ method, path, body });
    if (path === "/components:compile") {
      const manifest = (body?.manifest ?? {}) as Record<string, unknown>;
      const id =
        opts.compileId === undefined || opts.compileId === "from-manifest"
          ? ((manifest.id as string | undefined) ?? null)
          : opts.compileId;
      return compiledFor(manifest, id);
    }
    if (method === "GET" && path.endsWith("/configs/current")) {
      if (!opts.current) throw new APIError(404, "not found");
      return { component_id: "x", ...opts.current };
    }
    if (method === "GET" && path.includes("include_deleted=true")) {
      return { component_id: "x", deleted_at: opts.archived ? 1 : null };
    }
    if (method === "POST" && path === "/components") {
      if (opts.createError) throw opts.createError;
      return { component_id: (body?.component_id as string) ?? "minted-id", current_version: 1 };
    }
    if (method === "POST" && path.endsWith("/configs")) {
      if (opts.configError) throw opts.configError;
      return { version: (opts.current?.version ?? 0) + 1 };
    }
    throw new Error(`unexpected request ${method} ${path}`);
  });
  return calls;
}

let tmpDir: string;

function tmpFile(name: string, contents: string): string {
  const p = join(tmpDir, name);
  writeFileSync(p, contents);
  return p;
}

/**
 * Drive `ixora agents …`. `-o table` pins the human-facing path — tests run
 * without a TTY, where the default output is JSON — unless the test passes its
 * own `-o`.
 */
async function run(...args: string[]): Promise<void> {
  const program = createProgram();
  const fmt = args.includes("-o") ? [] : ["-o", "table"];
  await program.parseAsync(["node", "ixora", "agents", ...args, ...fmt, ...BASE]);
}

describe("agents init/create/apply/update/delete (manifest v1)", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    requestFn.mockReset();
    agentsGetFn.mockReset();
    agentsGetFn.mockResolvedValue({ id: "demo-agent" });
    tmpDir = mkdtempSync(join(tmpdir(), "ixora-agents-"));
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const stderr = () => stderrSpy.mock.calls.map((c) => String(c[0])).join("");
  const stdout = () => stdoutSpy.mock.calls.map((c) => String(c[0])).join("");

  // ---------------------------------------------------------------- create

  it("create compiles the manifest and POSTs the compiled body to /components", async () => {
    const calls = routeRequests({});
    const file = tmpFile(
      "agent.yaml",
      ["apiVersion: ixora/v1", "name: Demo Agent", `model: ${MODEL}`, "instructions: Be helpful."].join("\n"),
    );
    await run("create", "-f", file);

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /components:compile",
      "POST /components",
    ]);
    const manifest = calls[0]?.body?.manifest as Record<string, unknown>;
    expect(manifest).toEqual({
      apiVersion: "ixora/v1",
      name: "Demo Agent",
      model: MODEL,
      instructions: "Be helpful.",
    });
    expect(calls[0]?.body).not.toHaveProperty("base");
    // The create body is the compiled ComponentCreate verbatim (no id → agno mints).
    expect(calls[1]?.body?.component_id).toBeNull();
    expect(calls[1]?.body?.component_type).toBe("agent");
    expect(stderr()).toContain("Created agent 'minted-id' (stage=published, version=1)");
    expect(process.exitCode).toBe(0);
  });

  it("flags override file fields and map onto v1 keys", async () => {
    const calls = routeRequests({});
    mkdirSync(join(tmpDir, "tools"));
    tmpFile(
      "tools/jobs.yaml",
      "tools:\n  jobs:\n    source: default\n    description: d\n    statement: SELECT 1\n",
    );
    const file = tmpFile(
      "agent.yaml",
      ["name: From File", "model: anthropic:claude-haiku-4-5", "tools:", "  ibmi_files: [./tools/jobs.yaml]"].join("\n"),
    );
    const extra = tmpFile("extra.yaml", "extra:\n  source: default\n  description: d\n");
    await run(
      "create",
      "-f",
      file,
      "--name",
      "From Flag",
      "--model",
      MODEL,
      "--toolsets",
      "daily_health, db_performance",
      "--ibmi-tools",
      extra,
      "--skills",
      "ibmi,ops",
      "--learning",
      "true",
      "--options",
      '{"markdown":true}',
    );
    const manifest = calls[0]?.body?.manifest as Record<string, unknown>;
    expect(manifest.name).toBe("From Flag");
    expect(manifest.model).toBe(MODEL);
    expect(manifest.tools).toEqual({
      toolsets: ["daily_health", "db_performance"],
      ibmi: {
        extra: { source: "default", description: "d" },
        jobs: { source: "default", description: "d", statement: "SELECT 1" },
      },
    });
    expect(manifest.skills).toEqual(["ibmi", "ops"]);
    expect(manifest.learning).toBe(true);
    expect(manifest.options).toEqual({ markdown: true });
  });

  it("inlines instructions {file} relative to the manifest", async () => {
    const calls = routeRequests({});
    tmpFile("i.md", "Be terse.\n");
    const file = tmpFile("agent.yaml", "name: A\ninstructions: {file: ./i.md}\n");
    await run("create", "-f", file);
    expect((calls[0]?.body?.manifest as Record<string, unknown>).instructions).toBe("Be terse.\n");
  });

  it("flags-only create with non-TTY stdin does NOT block on stdin", async () => {
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    const calls = routeRequests({});
    await run("create", "--name", "Flags Only", "--model", MODEL);
    expect(calls[0]?.path).toBe("/components:compile");
  });

  it("create maps agno's 400 'not available' to an already-exists error", async () => {
    routeRequests({ createError: new APIError(400, "Component ID demo-agent is not available") });
    await run("create", "--id", "demo-agent", "--name", "Demo Agent", "--model", MODEL);
    expect(stderr()).toContain("Agent 'demo-agent' already exists. Use `ixora agents apply`");
    expect(process.exitCode).toBe(1);
  });

  it("create maps a taken archived id to the restore hint", async () => {
    routeRequests({ archived: true, createError: new APIError(409, "archived") });
    await run("create", "--id", "gone", "--name", "Gone", "--model", MODEL);
    expect(stderr()).toContain("Agent 'gone' is archived. Restore it with `ixora components restore gone`");
    expect(process.exitCode).toBe(1);
  });

  it("--dry-run compiles but never writes, and emits the compiled body", async () => {
    const calls = routeRequests({});
    await run("create", "--name", "Demo Agent", "--model", MODEL, "--dry-run");
    expect(calls.map((c) => c.path)).toEqual(["/components:compile"]);
    const out = JSON.parse(stdout());
    expect(out.dry_run).toBe(true);
    expect(out.action).toBe("agents.create");
    expect(out.payload.component.component_type).toBe("agent");
  });

  it.each([
    [["create", "-f", "MANIFEST"], "name: A\ninstructionz: x\n", "Unknown field(s) in manifest: instructionz"],
    [["create", "-f", "MANIFEST"], "name: A\nibmiTools: []\n", "Unknown field(s) in manifest: ibmiTools"],
    [["create", "-f", "MANIFEST"], "name: A\nmodel: claude-sonnet-4-6\n", "Invalid model"],
    [["create", "-f", "MANIFEST"], "name: A\ntools: {toolsetz: []}\n", "Unknown field(s) in tools: toolsetz"],
    [["create", "-f", "MANIFEST"], "name: A\nskills: [{path: ./s}]\n", "skills push"],
    [["create", "--name", "A", "--options", "{nope"], "", "Invalid JSON for --options"],
    [["create", "--name", "A", "--options", "[1]"], "", "--options must be a JSON object"],
    [["create", "--name", "A", "--ibmi-tools", "/nope/tools.yaml"], "", "--ibmi-tools path not found"],
  ])("rejects %j client-side before any request", async (args, manifest, fragment) => {
    const calls = routeRequests({});
    const argv = args.map((a) => (a === "MANIFEST" ? tmpFile("m.yaml", manifest) : a));
    await run(...argv);
    expect(calls).toHaveLength(0);
    expect(stderr()).toContain(fragment);
    expect(process.exitCode).toBe(1);
  });

  it("errors when no -f, TTY stdin, and no flags are given", async () => {
    const calls = routeRequests({});
    await run("create");
    expect(calls).toHaveLength(0);
    expect(stderr()).toContain("Provide a manifest via -f <file>, stdin, or flags");
    expect(process.exitCode).toBe(1);
  });

  // ----------------------------------------------------------------- apply

  it("apply creates when the component is absent", async () => {
    const calls = routeRequests({ current: null });
    const file = tmpFile("a.agent.yaml", `id: demo-agent\nname: Demo Agent\nmodel: ${MODEL}\n`);
    await run("apply", "-f", file);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /components:compile",
      "GET /components/demo-agent/configs/current",
      "GET /components/demo-agent?include_deleted=true",
      "POST /components",
    ]);
    expect(stderr()).toContain("Created agent 'demo-agent'");
  });

  it("apply reports unchanged and writes nothing when config and stage match", async () => {
    const config = { name: "Demo Agent", instructions: "", tools: [] };
    const calls = routeRequests({ current: { version: 3, stage: "published", config } });
    const file = tmpFile("a.agent.yaml", `id: demo-agent\nname: Demo Agent\n`);
    await run("apply", "-f", file, "-o", "json");
    expect(calls.map((c) => c.method)).toEqual(["POST", "GET"]);
    const out = JSON.parse(stdout());
    expect(out.action).toBe("unchanged");
    expect(out.version).toBe(3);
    expect(process.exitCode).toBe(0);
  });

  it("apply writes a guarded new version on a diff", async () => {
    const calls = routeRequests({
      current: { version: 3, stage: "published", config: { name: "Old", instructions: "", tools: [] } },
    });
    const file = tmpFile("a.agent.yaml", `id: demo-agent\nname: Demo Agent\n`);
    await run("apply", "-f", file);
    const write = calls[2];
    expect(write?.path).toBe("/components/demo-agent/configs");
    expect(write?.body?.guard).toEqual({ latest_version: 3 });
    expect(write?.body?.stage).toBe("published");
    expect(write?.body?.config).toEqual({ name: "Demo Agent", instructions: "", tools: [] });
    expect(stderr()).toContain("Updated agent 'demo-agent' (stage=published, version=4)");
  });

  it("apply surfaces a guard conflict as an actionable error", async () => {
    routeRequests({
      current: { version: 3, stage: "published", config: { name: "Old" } },
      configError: new APIError(409, "version conflict"),
    });
    const file = tmpFile("a.agent.yaml", `id: demo-agent\nname: Demo Agent\n`);
    await run("apply", "-f", file);
    expect(stderr()).toContain("changed while applying (expected latest version 3)");
    expect(process.exitCode).toBe(1);
  });

  it("apply without an id uses agno's slug and says so", async () => {
    const calls = routeRequests({ current: null });
    const file = tmpFile("a.agent.yaml", `name: Active Jobs Monitor\n`);
    await run("apply", "-f", file);
    expect((calls[0]?.body?.manifest as Record<string, unknown>).id).toBe("active-jobs-monitor");
    expect(stderr()).toContain("Pin `id: active-jobs-monitor`");
  });

  it("apply on an archived id points at restore", async () => {
    routeRequests({ current: null, archived: true });
    const file = tmpFile("a.agent.yaml", `id: gone\nname: Gone\n`);
    await run("apply", "-f", file);
    expect(stderr()).toContain("ixora components restore gone");
    expect(process.exitCode).toBe(1);
  });

  it("apply <dir> aborts before any request when one manifest is invalid", async () => {
    const calls = routeRequests({ current: null });
    const dir = join(tmpDir, "agents");
    mkdirSync(dir);
    writeFileSync(join(dir, "a.agent.yaml"), `id: a\nname: A\n`);
    writeFileSync(join(dir, "b.agent.yaml"), `id: b\nname: B\nbogus: 1\n`);
    await run("apply", "-f", dir);
    expect(calls).toHaveLength(0);
    expect(stderr()).toContain("Unknown field(s) in manifest: bogus");
    expect(process.exitCode).toBe(1);
  });

  it("apply <dir> --dry-run emits one document with a plans array", async () => {
    const calls = routeRequests({});
    const dir = join(tmpDir, "agents");
    mkdirSync(dir);
    writeFileSync(join(dir, "a.agent.yaml"), `id: a\nname: A\n`);
    writeFileSync(join(dir, "b.agent.yaml"), `id: b\nname: B\n`);
    await run("apply", "-f", dir, "--dry-run");
    expect(calls.map((c) => c.path)).toEqual(["/components:compile", "/components:compile"]);
    const out = JSON.parse(stdout());
    expect(out.dry_run).toBe(true);
    expect(out.plans.map((p: { target: string }) => p.target)).toEqual(["a", "b"]);
  });

  it("apply <dir> applies every manifest and prints a JSON array with -o json", async () => {
    routeRequests({ current: null });
    const dir = join(tmpDir, "agents");
    mkdirSync(dir);
    writeFileSync(join(dir, "a.agent.yaml"), `id: a\nname: A\n`);
    writeFileSync(join(dir, "b.agent.yaml"), `id: b\nname: B\n`);
    await run("apply", "-f", dir, "-o", "json");
    const out = JSON.parse(stdout());
    expect(out.map((r: { component_id: string; action: string }) => [r.component_id, r.action])).toEqual([
      ["a", "created"],
      ["b", "created"],
    ]);
  });

  // ---------------------------------------------------------------- update

  it("update compiles with base = the current config and writes a guarded version", async () => {
    const current = { version: 2, stage: "draft", config: { name: "Demo Agent", instructions: "old", tools: [] } };
    const calls = routeRequests({ current });
    await run("update", "demo-agent", "--instructions", "new", "--stage", "published");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /components/demo-agent/configs/current",
      "POST /components:compile",
      "POST /components/demo-agent/configs",
    ]);
    expect(calls[1]?.body?.base).toEqual(current.config);
    const manifest = calls[1]?.body?.manifest as Record<string, unknown>;
    expect(manifest).toEqual({ id: "demo-agent", instructions: "new", stage: "published" });
    expect(calls[2]?.body?.guard).toEqual({ latest_version: 2 });
    expect(stderr()).toContain("Updated agent 'demo-agent' (stage=published, version=3)");
  });

  it("update with no fields errors before any request", async () => {
    const calls = routeRequests({});
    await run("update", "demo-agent");
    expect(calls).toHaveLength(0);
    expect(stderr()).toContain("Provide at least one field to update");
    expect(process.exitCode).toBe(1);
  });

  it("update on a missing agent errors with the list hint", async () => {
    routeRequests({ current: null });
    await run("update", "ghost", "--instructions", "x");
    expect(stderr()).toContain("Agent 'ghost' not found. Run `ixora agents list`");
    expect(process.exitCode).toBe(1);
  });

  // ------------------------------------------------------------------ init

  it("init prints a scaffold that validates", async () => {
    await run("init", "--name", "Jobs Monitor");
    const text = stdout();
    expect(text).toContain("apiVersion: ixora/v1");
    expect(text).toContain("id: jobs-monitor");
    expect(requestFn).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------- delete

  it("delete skips DELETE when agents.get reports NotFound", async () => {
    agentsGetFn.mockRejectedValue(new APIError(404, "not found"));
    await run("delete", "ghost");
    expect(requestFn).not.toHaveBeenCalled();
    expect(stderr()).toMatch(/ghost/);
    expect(process.exitCode).toBe(1);
  });

  it("delete issues DELETE /agents/{id} when the agent exists", async () => {
    requestFn.mockResolvedValue(undefined);
    await run("delete", "demo-agent");
    const [method, path] = requestFn.mock.calls[0] ?? [];
    expect(method).toBe("DELETE");
    expect(path).toBe("/agents/demo-agent");
    expect(process.exitCode).toBe(0);
  });
});
