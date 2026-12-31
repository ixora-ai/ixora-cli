import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Team manifests (ixora/v3, kind: Team):
//   * teams apply <dir|file> sends {manifest, files, source} to POST /teams:apply;
//     --dry-run and `teams diff` send it to POST /teams:diff
//   * the report names each member and the version the team pins
//   * teams create builds the manifest from flags and sends expected_version 0,
//     so the server refuses it (409 version_conflict) when the team exists
//   * teams delete archives a stored team only, through DELETE /components/{id}
//   * teams get adds the member table (GET /teams/{id}/members) for a stored team
//   * refusals print the server's sentence as is; member_run_denied adds the scope hint,
//     on apply and create and on teams run and continue

const requestFn = vi.fn();
const componentsGetFn = vi.fn();
const componentsDeleteFn = vi.fn();
const teamsGetFn = vi.fn();
const teamsRunFn = vi.fn();
const teamsContinueFn = vi.fn();

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    components = { get: componentsGetFn, delete: componentsDeleteFn };
    teams = { get: teamsGetFn, run: teamsRunFn, continue: teamsContinueFn };
  }
  class StubError extends Error {}
  class APIError extends Error {
    status: number;
    errorId?: string;
    constructor(
      status: number,
      message = "",
      _requestId?: string,
      _headers?: Record<string, string>,
      options?: { errorId?: string },
    ) {
      super(message);
      this.status = status;
      this.errorId = options?.errorId;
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
const { APIError } = await import("@ibm/agentos-sdk");

const BASE = ["--url", "http://test:28000"];
const TEAM =
  "apiVersion: ixora/v3\nkind: Team\nid: shop-team\nname: Shop Team\nmembers: [sales-analyst, support-desk]\n";

type Call = { method: string; path: string; body?: Record<string, unknown> };

function member(id: string, name: string, patch: Record<string, unknown> = {}) {
  return {
    agent_id: id,
    name,
    pinned_version: 2,
    previous_pinned_version: null,
    current_version: 2,
    state: "current",
    ...patch,
  };
}

function result(patch: Record<string, unknown> = {}) {
  return {
    team_id: "shop-team",
    action: "created",
    version: 1,
    previous_version: null,
    source: { ref: null, commit: null, dirty: false },
    previous_source: null,
    changes: [],
    warnings: [],
    members: [member("sales-analyst", "Sales Analyst"), member("support-desk", "Support Desk")],
    ...patch,
  };
}

function routeRequests(opts: {
  apply?: Record<string, unknown>;
  diff?: Record<string, unknown>;
  error?: Error;
  members?: unknown;
} = {}) {
  const calls: Call[] = [];
  requestFn.mockImplementation(async (method: string, path: string, options?: { body?: unknown }) => {
    calls.push({ method, path, body: options?.body as Record<string, unknown> | undefined });
    if (path === "/teams:apply" || path === "/teams:diff") {
      if (opts.error) throw opts.error;
      return path === "/teams:diff" ? (opts.diff ?? result({ version: null })) : (opts.apply ?? result());
    }
    if (path.endsWith("/members")) {
      if (opts.members === undefined) throw new APIError(404, "Stored team not found", undefined, undefined, { errorId: "team_not_found" });
      return opts.members;
    }
    throw new Error(`unexpected request ${method} ${path}`);
  });
  return calls;
}

let tmpDir: string;

function write(rel: string, contents: string): string {
  const p = join(tmpDir, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, contents);
  return p;
}

async function run(...args: string[]): Promise<void> {
  const fmt = args.includes("-o") ? [] : ["-o", "table"];
  await createProgram().parseAsync(["node", "ixora", "teams", ...args, ...fmt, ...BASE]);
}

describe("teams apply/diff/create/delete", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    requestFn.mockReset();
    // No stored row by default: get shows no Owner row.
    componentsGetFn.mockReset().mockRejectedValue(new APIError(404, "Component not found"));
    componentsDeleteFn.mockReset();
    teamsGetFn.mockReset();
    teamsRunFn.mockReset();
    teamsContinueFn.mockReset();
    tmpDir = mkdtempSync(join(tmpdir(), "ixora-teams-"));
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
  const exits = async (fn: () => Promise<void>) => {
    await fn().catch((err: Error) => {
      if (err.message !== "__exit__") throw err;
    });
  };

  it("apply <dir> sends team.yaml, its instructions file and the source, and reports each pin", async () => {
    const calls = routeRequests();
    write("instructions.md", "Delegate.\n");
    write("README.md", "not part of the bundle\n");
    write("team.yaml", `${TEAM}instructions: { file: ./instructions.md }\n`);
    await run("apply", tmpDir);

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /teams:apply"]);
    expect(calls[0]?.body).toEqual({
      manifest: {
        apiVersion: "ixora/v3",
        kind: "Team",
        id: "shop-team",
        name: "Shop Team",
        members: ["sales-analyst", "support-desk"],
        instructions: { file: "instructions.md" },
      },
      files: { "instructions.md": "Delegate.\n" },
      source: { ref: null, commit: null, dirty: false },
    });
    expect(stdout()).toBe(
      [
        "Applied shop-team version 1 on test:28000",
        "  member     sales-analyst  Sales Analyst  pinned at version 2",
        "  member     support-desk   Support Desk   pinned at version 2",
        "Run it: ixora teams run shop-team '<message>'",
        "",
      ].join("\n"),
    );
    expect(process.exitCode).toBe(0);
  });

  it("apply --dry-run and diff send the bundle to /teams:diff and show the would-be pins", async () => {
    const calls = routeRequests();
    const file = write("team.yaml", TEAM);
    await run("apply", file, "--dry-run");
    await run("diff", file);
    expect(calls.map((c) => c.path)).toEqual(["/teams:diff", "/teams:diff"]);
    expect(stdout()).toContain("shop-team on test:28000: new team → files outside git\n");
    expect(stdout()).toContain("  member     sales-analyst  Sales Analyst  would pin version 2\n");
  });

  it("a re-pin shows each member's move, and --expect-version is sent", async () => {
    const calls = routeRequests({
      apply: result({
        action: "repinned",
        version: 2,
        previous_version: 1,
        members: [
          member("sales-analyst", "Sales Analyst", { pinned_version: 4, previous_pinned_version: 2, current_version: 4 }),
          member("support-desk", "Support Desk", { previous_pinned_version: 2 }),
        ],
      }),
    });
    await run("apply", write("team.yaml", TEAM), "--expect-version", "1");
    expect(calls[0]?.body?.expected_version).toBe(1);
    expect(stdout()).toContain("Re-pinned shop-team version 2 on test:28000\n");
    expect(stdout()).toContain("sales-analyst  Sales Analyst  pinned at version 2 → 4\n");
    expect(stdout()).toContain("support-desk   Support Desk   pinned at version 2\n");
  });

  it("an unchanged apply prints one line; -o json prints the server's answer", async () => {
    routeRequests({ apply: result({ action: "unchanged", version: 1, previous_version: 1 }) });
    const file = write("team.yaml", TEAM);
    await run("apply", file);
    expect(stdout()).toBe("shop-team unchanged at version 1 on test:28000\n");
    stdoutSpy.mockClear();
    await run("apply", file, "-o", "json");
    expect(JSON.parse(stdout()).action).toBe("unchanged");
  });

  it("an update lists the changes and prints the warnings on stderr", async () => {
    routeRequests({
      apply: result({
        action: "updated",
        version: 3,
        previous_version: 2,
        changes: [{ class: "surface", summary: "mode coordinate → route" }],
        warnings: ["model 'x:y' is not in this instance's catalog; the leader runs on the instance default."],
      }),
    });
    await run("apply", write("team.yaml", TEAM));
    expect(stdout()).toContain("Applied shop-team version 3 on test:28000\n  surface    mode coordinate → route\n");
    expect(stderr()).toContain("Warning: model 'x:y' is not in this instance's catalog");
  });

  it("an admin's apply over another owner's team prints the owner notice, and JSON carries owner", async () => {
    const notice = "Owned by alice, not you: this apply changes their team and the owner stays alice.";
    routeRequests({
      apply: result({ action: "updated", version: 2, previous_version: 1, owner: "alice", warnings: [notice] }),
      diff: result({ action: "updated", version: null, previous_version: 1, owner: "alice", warnings: [notice] }),
    });
    const file = write("team.yaml", TEAM);
    await run("apply", file);
    expect(stderr()).toContain(`Warning: ${notice}`);

    stderrSpy.mockClear();
    await run("diff", file);
    expect(stderr()).toContain(`Warning: ${notice}`);

    stdoutSpy.mockClear();
    await run("apply", file, "-o", "json");
    expect(JSON.parse(stdout()).owner).toBe("alice");
  });

  it("an agent manifest is pointed at agents apply, and a team manifest at teams apply, before any request", async () => {
    const calls = routeRequests();
    await run("apply", write("a/agent.yaml", "apiVersion: ixora/v3\nkind: Agent\nid: x\nname: X\n"));
    expect(stderr()).toContain("Error: This is an agent manifest (kind: Agent). Apply it with `ixora agents apply`.");
    expect(process.exitCode).toBe(1);

    stderrSpy.mockClear();
    process.exitCode = 0;
    await createProgram().parseAsync([
      "node", "ixora", "agents", "apply", write("t/agent.yaml", TEAM), "-o", "table", ...BASE,
    ]);
    expect(stderr()).toContain("This is a team manifest (kind: Team). Apply it with `ixora teams apply`.");
    expect(process.exitCode).toBe(1);
    expect(calls).toEqual([]);
  });

  it("apply <dir> sends team.md's body as the leader's instructions, then its instructions file", async () => {
    const calls = routeRequests();
    write("shared.md", "Be brief.\n");
    write("team.md", `---\n${TEAM}instructions: { file: shared.md }\n---\n\nDelegate.\n`);
    await run("apply", tmpDir);
    expect(calls[0]?.body).toMatchObject({
      manifest: { kind: "Team", id: "shop-team", instructions: "Delegate.\n\nBe brief.\n" },
      files: {},
    });
  });

  it("a folder without a manifest is a user error", async () => {
    routeRequests();
    await run("apply", tmpDir);
    expect(stderr()).toContain(`Error: No team.md or team.yaml in ${tmpDir}.`);
    expect(process.exitCode).toBe(1);
  });

  it("server refusals print as is: not_agent_owner, manifest_invalid, team_id_taken", async () => {
    const file = write("team.yaml", TEAM);
    for (const [status, errorId, sentence] of [
      [403, "not_agent_owner", "shop-team is owned by devuser: only its owner or an admin may change it"],
      [400, "manifest_invalid", "member 'ghost' is not an applied ixora/v3 agent you may see"],
      [409, "team_id_taken", "'sales-analyst' is an agent defined by a manifest; choose another id."],
    ] as const) {
      stderrSpy.mockClear();
      process.exitCode = 0;
      routeRequests({ error: new APIError(status, sentence, undefined, undefined, { errorId }) });
      await exits(() => run("apply", file));
      expect(stderr()).toBe(`Error: ${sentence}\n`);
      expect(process.exitCode).toBe(1);
    }
  });

  it("team_archived names the command that restores the team", async () => {
    const sentence = "'shop-team' is archived; restore it (POST /components/shop-team/restore) or choose another id.";
    routeRequests({ error: new APIError(409, sentence, undefined, undefined, { errorId: "team_archived" }) });
    await run("apply", write("team.yaml", TEAM));
    expect(stderr()).toBe(
      `Error: ${sentence}\n  ixora components restore shop-team\n`,
    );
    expect(process.exitCode).toBe(1);
  });

  it("an archived component of the other kind is team_id_taken, with no restore command", async () => {
    const sentence = "'shop-team' is an archived agent defined by a manifest; choose another id.";
    routeRequests({ error: new APIError(409, sentence, undefined, undefined, { errorId: "team_id_taken" }) });
    await run("apply", write("team.yaml", TEAM));
    expect(stderr()).toBe(`Error: ${sentence}\n`);
    expect(process.exitCode).toBe(1);
  });

  it("apply and create print member_run_denied with the scope hint", async () => {
    const sentence =
      "Team shop-team names agent sales-analyst, which you may not run: a team's members need agents:sales-analyst:run, as its runs do.";
    const hint =
      "  Ask an admin for a role that holds agents:sales-analyst:run: ixora roles edit <role> --add agents:sales-analyst:run";
    for (const args of [["apply", write("team.yaml", TEAM)], ["create", "shop-team", "--member", "sales-analyst"]]) {
      stderrSpy.mockClear();
      process.exitCode = 0;
      routeRequests({ error: new APIError(403, sentence, undefined, undefined, { errorId: "member_run_denied" }) });
      await exits(() => run(...args));
      expect(stderr()).toBe(`Error: ${sentence}\n${hint}\n`);
      expect(process.exitCode).toBe(1);
    }
  });

  it("teams run and continue print member_run_denied with the scope hint, and exit 1", async () => {
    const sentence =
      "Team shop-team runs agent sales-analyst, which you may not run: running the team needs agents:sales-analyst:run as well as the team's run scope.";
    const denied = () => new APIError(403, sentence, undefined, undefined, { errorId: "member_run_denied" });
    const expected = `Error: ${sentence}\n  Ask an admin for a role that holds agents:sales-analyst:run: ixora roles edit <role> --add agents:sales-analyst:run\n`;

    teamsRunFn.mockRejectedValue(denied());
    await exits(() => run("run", "shop-team", "hello"));
    expect(stderr()).toContain(expected);
    expect(process.exitCode).toBe(1);

    stderrSpy.mockClear();
    process.exitCode = 0;
    teamsContinueFn.mockRejectedValue(denied());
    await exits(() => run("continue", "shop-team", "run-1", "more", "--session-id", "s-1"));
    expect(stderr()).toBe(expected);
    expect(process.exitCode).toBe(1);
  });

  it("create builds the manifest from flags and applies it with expected_version 0", async () => {
    const calls = routeRequests();
    await run(
      "create", "shop-team",
      "--member", "sales-analyst", "--member", "support-desk",
      "--instructions", "Delegate.", "--mode", "route",
    );
    expect(calls.map((c) => c.path)).toEqual(["/teams:apply"]);
    expect(calls[0]?.body).toEqual({
      manifest: {
        apiVersion: "ixora/v3",
        kind: "Team",
        id: "shop-team",
        name: "Shop Team",
        instructions: "Delegate.",
        mode: "route",
        members: ["sales-analyst", "support-desk"],
      },
      files: {},
      source: { ref: null, commit: null, dirty: false },
      expected_version: 0,
    });
    expect(stdout()).toContain("Applied shop-team version 1 on test:28000\n");
  });

  it("create refuses a team that exists, with or without --dry-run, and --dry-run writes nothing", async () => {
    const sentence =
      "Team 'shop-team' already exists at version 2, and this apply creates a team (expected_version 0). Apply it without expected_version 0 to change the team, or choose another id.";
    for (const flags of [[], ["--dry-run"]]) {
      stderrSpy.mockClear();
      process.exitCode = 0;
      const calls = routeRequests({
        error: new APIError(409, sentence, undefined, undefined, { errorId: "version_conflict" }),
      });
      await run("create", "shop-team", "--member", "sales-analyst", ...flags);
      expect(calls.map((c) => c.path)).toEqual([flags.length ? "/teams:diff" : "/teams:apply"]);
      expect(calls[0]?.body?.expected_version).toBe(0);
      expect(stderr()).toBe(
        "Error: Team 'shop-team' exists at version 2. `teams create` only creates a team: change it by applying its manifest with `ixora teams apply <manifest>`.\n",
      );
      expect(process.exitCode).toBe(1);
    }

    process.exitCode = 0;
    const dry = routeRequests();
    await run("create", "shop-team", "--member", "sales-analyst", "--dry-run");
    expect(dry.map((c) => c.path)).toEqual(["/teams:diff"]);
    expect(stdout()).toContain("shop-team on test:28000: new team");
  });

  it("create checks --mode before any request", async () => {
    const calls = routeRequests();
    await run("create", "shop-team", "--member", "sales-analyst", "--mode", "tasks");
    expect(stderr()).toContain("Error: --mode must be one of coordinate, route, broadcast, not 'tasks'.");
    expect(calls).toEqual([]);
  });

  it("delete archives a stored team through DELETE /components/{id}", async () => {
    componentsGetFn.mockResolvedValue({ component_id: "shop-team", component_type: "team" });
    await run("delete", "shop-team");
    expect(componentsDeleteFn).toHaveBeenCalledWith("shop-team");
    expect(stderr()).toContain(
      "Team shop-team archived (restore with `ixora components restore shop-team`). Its id stays taken, and its members are unchanged.",
    );
  });

  it("delete refuses an agent id and a team that is not stored, and --dry-run archives nothing", async () => {
    componentsGetFn.mockResolvedValue({ component_id: "sales-analyst", component_type: "agent" });
    await run("delete", "sales-analyst");
    expect(stderr()).toContain("'sales-analyst' is an agent, not a team.");
    expect(process.exitCode).toBe(1);

    process.exitCode = 0;
    componentsGetFn.mockRejectedValue(new APIError(404, "Component not found"));
    await run("delete", "superagent");
    expect(stderr()).toContain("Stored team 'superagent' not found.");
    expect(process.exitCode).toBe(1);

    process.exitCode = 0;
    componentsGetFn.mockResolvedValue({ component_id: "shop-team", component_type: "team" });
    await run("delete", "shop-team", "--dry-run");
    expect(componentsDeleteFn).not.toHaveBeenCalled();
  });

  it("get adds the member table and a note for each member that is not current", async () => {
    teamsGetFn.mockResolvedValue({ id: "shop-team", name: "Shop Team", mode: "coordinate", members: [] });
    routeRequests({
      members: [
        member("sales-analyst", "Sales Analyst", { current_version: 4, state: "blocked" }),
        member("support-desk", "Support Desk"),
      ],
    });
    await run("get", "shop-team");
    const out = stdout();
    expect(out).toContain("MEMBER         PINNED  CURRENT  STATE\nsales-analyst  2       4        blocked\nsupport-desk   2       2        current\n");
    expect(out).toContain(
      "sales-analyst changed its sources or tools after shop-team pinned it, so runs of shop-team are refused. Pin its current version: ixora teams apply <manifest>",
    );
  });

  it("get shows a member the caller may not see by its id and pin", async () => {
    teamsGetFn.mockResolvedValue({ id: "shop-team", members: [] });
    routeRequests({
      members: [member("bobs-draft", "", { name: null, current_version: null, state: "hidden" })],
    });
    await run("get", "shop-team");
    const out = stdout();
    expect(out).toContain("MEMBER      PINNED  CURRENT  STATE\nbobs-draft  2       -        hidden\n");
    expect(out).toContain("bobs-draft is an agent you may not see, so its name and current version are not shown.");
  });

  it("get shows the stored team's owner in an Owner row, and -o json adds owner", async () => {
    teamsGetFn.mockResolvedValue({ id: "shop-team", name: "Shop Team", mode: "coordinate", members: [] });
    componentsGetFn.mockResolvedValue({ component_id: "shop-team", component_type: "team", user_id: "alice" });
    routeRequests({ members: [member("sales-analyst", "Sales Analyst")] });
    await run("get", "shop-team");
    expect(stdout()).toMatch(/^Owner:\s+alice$/m);
    expect(componentsGetFn).toHaveBeenCalledWith("shop-team");

    stdoutSpy.mockClear();
    await run("get", "shop-team", "-o", "json");
    expect(JSON.parse(stdout()).owner).toBe("alice");
  });

  it("get of a code-defined team has no Owner row, and -o json has owner null", async () => {
    teamsGetFn.mockResolvedValue({ id: "superagent", name: "Ixora Assistant", mode: "coordinate", members: [] });
    routeRequests();
    await run("get", "superagent");
    expect(stdout()).not.toMatch(/^Owner:/m);

    stdoutSpy.mockClear();
    await run("get", "superagent", "-o", "json");
    expect(JSON.parse(stdout()).owner).toBeNull();
  });

  it("get -o json carries the pins as member_pins", async () => {
    teamsGetFn.mockResolvedValue({ id: "shop-team", members: [] });
    routeRequests({ members: [member("sales-analyst", "Sales Analyst")] });
    await run("get", "shop-team", "-o", "json");
    const body = JSON.parse(stdout());
    expect(body.member_pins[0].agent_id).toBe("sales-analyst");
  });
});
