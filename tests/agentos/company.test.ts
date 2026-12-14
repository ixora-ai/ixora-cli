import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `ixora company` drives agno's Company OS routes (`/company/*`) through
// client.request. Every subcommand must send the documented method, path and
// body; the destructive verbs (goals delete, sources remove, routines
// archive) need --yes or a terminal to confirm in and honour --dry-run;
// `apply` validates the file client-side, and --dry-run never calls the server.

const requestFn = vi.fn();
const ctorFn = vi.fn();
const confirmFn = vi.fn();
const selectFn = vi.fn();

vi.mock("@ibm/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    constructor(options: unknown) {
      ctorFn(options);
    }
  }
  class APIError extends Error {
    status: number;
    errorId?: string;
    constructor(status: number, message = "") {
      super(message);
      this.status = status;
    }
  }
  class StubError extends Error {}
  return {
    AgentOSClient,
    APIError,
    AuthenticationError: StubError,
    BadRequestError: StubError,
    ConflictError: StubError,
    InternalServerError: StubError,
    NotFoundError: StubError,
    RateLimitError: StubError,
    RemoteServerUnavailableError: StubError,
    UnprocessableEntityError: StubError,
  };
});

vi.mock("@inquirer/prompts", () => ({
  checkbox: vi.fn(),
  confirm: confirmFn,
  input: vi.fn(),
  password: vi.fn(),
  select: selectFn,
}));

// A paused Routine run caches its pending tool calls for `agents continue`.
const tmpHome = mkdtempSync(join(tmpdir(), "ixora-company-"));
vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/constants.js")>(
    "../../src/lib/constants.js",
  );
  return { ...actual, IXORA_DIR: join(tmpHome, ".ixora") };
});

const { APIError } = await import("@ibm/agentos-sdk");
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");

const BASE = ["--url", "http://test"];
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const META = { page: 1, limit: 20, total_pages: 1, total_count: 1, search_time_ms: 0 };
const T = 1_789_640_525;
const PID = "8d1c1f7e-5b1a-4f7e-9a51-0c6f2f8f2a11";

const GOAL = {
  id: PID,
  name: "Payroll",
  objective: "Keep ACMEDEV payroll jobs healthy",
  user_id: "devuser",
  metadata: { archive_window_days: 14, routine_ids: ["r-1"] },
  created_at: T,
  updated_at: T,
  deleted_at: null,
  counts: {
    projects: 2,
    routines: 1,
    sources: 3,
    tasks: { backlog: 1, ready: 2, in_progress: 0, in_review: 1, done: 5, cancelled: 0 },
  },
};

const ROUTINE = {
  id: "r-1",
  user_id: "devuser",
  name: `${PID}.nightly`,
  description: null,
  method: "POST",
  endpoint: "/agents/miniagent/runs",
  cron: "0 2 * * *",
  cron_expr: "0 2 * * *",
  timezone: "UTC",
  timeout_seconds: 3600,
  enabled: true,
  next_run_at: T + 3600,
  managed_by: "company",
  target_type: "agent",
  target_id: "miniagent",
  payload: { message: "Operate only…", metadata: { goal_id: PID, template: "refresh", auto_accept: false } },
  schedule_type: "scheduled",
  routine_name: "nightly",
  goal_id: PID,
  goal_name: "Payroll",
  goal_status: "active",
  last_run: null,
  deleted_at: null,
  created_at: T,
  updated_at: T,
};

const SOURCE = {
  id: "s-1",
  goal_id: PID,
  type: "git",
  reference: "https://github.com/acme/payroll",
  credential_ref: "GITHUB_TOKEN",
  config: {},
  user_id: "devuser",
  created_at: T,
  updated_at: null,
  deleted_at: null,
};

describe("ixora company", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let ttyDesc: PropertyDescriptor | undefined;
  let errTtyDesc: PropertyDescriptor | undefined;

  const stdout = () => strip(outSpy.mock.calls.map((c) => String(c[0])).join(""));
  const stderr = () => strip(errSpy.mock.calls.map((c) => String(c[0])).join(""));
  const calls = () => requestFn.mock.calls.map((c) => [c[0], c[1]]);
  const sent = (method: string) => requestFn.mock.calls.find((c) => c[0] === method)?.[2]?.body;

  async function run(...args: string[]): Promise<void> {
    const program = createProgram();
    program.exitOverride();
    try {
      await program.parseAsync(["node", "ixora", "company", ...args, ...BASE]);
    } catch (err) {
      if (!(err instanceof Error && err.message === "__exit__")) throw err;
    }
  }

  function setTTY(value: boolean): void {
    Object.defineProperty(process.stdin, "isTTY", { value, configurable: true });
    Object.defineProperty(process.stderr, "isTTY", { value, configurable: true });
    if (value) process.env.IXORA_NO_IDENTITY = "1";
  }

  /** Answer requests by `METHOD /path`; an Error answer is thrown. */
  function serve(routes: Record<string, unknown>): void {
    requestFn.mockImplementation(async (method: string, path: string) => {
      const key = `${method} ${path}`;
      if (!(key in routes)) throw new Error(`unrouted ${key}`);
      const answer = routes[key];
      if (answer instanceof Error) throw answer;
      return answer;
    });
  }

  function setupFile(content: string, name = "company.yaml"): string {
    const dir = mkdtempSync(join(tmpdir(), "ixora-company-"));
    const file = join(dir, name);
    writeFileSync(file, content);
    return file;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    requestFn.mockReset();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    ttyDesc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    errTtyDesc = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
    setTTY(false);
    outSpy = vi.spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    errSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    if (ttyDesc) Object.defineProperty(process.stdin, "isTTY", ttyDesc);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
    if (errTtyDesc) Object.defineProperty(process.stderr, "isTTY", errTtyDesc);
    else delete (process.stderr as { isTTY?: boolean }).isTTY;
    delete process.env.IXORA_NO_IDENTITY;
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  // ── details ───────────────────────────────────────────────────────────────

  describe("show / set", () => {
    const DETAILS = { id: "company", name: "ACMEDEV", description: "IBM i shop", created_at: T, updated_at: T };

    it("show reads /company/details and prints the fields", async () => {
      serve({ "GET /company/details": DETAILS });
      await run("show", "-o", "table");
      expect(calls()).toEqual([["GET", "/company/details"]]);
      expect(stdout()).toMatch(/Name:\s+ACMEDEV/);
      expect(stdout()).toMatch(/Description:\s+IBM i shop/);
    });

    it("show passes the payload through under -o json", async () => {
      serve({ "GET /company/details": DETAILS });
      await run("show", "-o", "json");
      expect(JSON.parse(stdout())).toEqual(DETAILS);
    });

    it("set reads updated_at first and sends it as expected_updated_at", async () => {
      serve({ "GET /company/details": DETAILS, "PATCH /company/details": { ...DETAILS, name: "ACME" } });
      await run("set", "--name", "ACME", "--description", "", "-o", "table");
      expect(calls()).toEqual([
        ["GET", "/company/details"],
        ["PATCH", "/company/details"],
      ]);
      expect(sent("PATCH")).toEqual({ expected_updated_at: T, name: "ACME", description: null });
      expect(stderr()).toContain("Company details updated.");
    });

    it("set with nothing to change is a user error before any request", async () => {
      await run("set");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Nothing to change");
      expect(process.exitCode).toBe(1);
    });

    it("set reports a 409 as a concurrent edit", async () => {
      serve({
        "GET /company/details": DETAILS,
        "PATCH /company/details": new APIError(409, '{"detail":"Company details changed. Reload before saving your edits."}'),
      });
      await run("set", "--name", "ACME");
      expect(stderr()).toContain("changed while saving");
      expect(process.exitCode).toBe(1);
    });

    it("says the instance has no company when /company is not mounted", async () => {
      serve({ "GET /company/details": new APIError(404, '{"detail":"Not Found"}') });
      await run("show");
      expect(stderr()).toContain("does not serve Company OS");
      expect(process.exitCode).toBe(1);
    });
  });

  // ── goals ──────────────────────────────────────────────────────────────

  describe("goals", () => {
    it("list sends paging, sort and include_deleted as query parameters", async () => {
      serve({
        "GET /company/goals?limit=5&page=2&include_deleted=true&sort_by=updated_at&sort_order=asc": {
          data: [GOAL],
          meta: META,
        },
      });
      await run(
        "goals",
        "list",
        "--limit",
        "5",
        "--page",
        "2",
        "--include-deleted",
        "--sort-by",
        "updated_at",
        "--sort-order",
        "asc",
        "-o",
        "table",
      );
      expect(stdout()).toContain("Payroll");
      // projects 2, open tasks (backlog 1 + ready 2 + in_review 1) 4, routines 1, sources 3
      expect(stdout()).toMatch(/Payroll\s+2\s+4\s+1\s+3/);
    });

    it("list emits the {data, meta} envelope under -o json", async () => {
      serve({ "GET /company/goals?limit=20&page=1": { data: [GOAL], meta: META } });
      await run("goals", "list", "-o", "json");
      expect(JSON.parse(stdout())).toEqual({ data: [GOAL], meta: META });
    });

    it("rejects a bad --limit before any request", async () => {
      await run("goals", "list", "--limit", "0");
      expect(requestFn).not.toHaveBeenCalled();
      expect(process.exit).toHaveBeenCalledWith(1);
    });

    it("get reads one Goal", async () => {
      serve({ [`GET /company/goals/${PID}?include_deleted=true`]: GOAL });
      await run("goals", "get", PID, "--include-deleted", "-o", "table");
      expect(stdout()).toMatch(/Tasks:\s+backlog 1 · ready 2 · in_progress 0 · in_review 1 · done 5 · cancelled 0/);
      expect(stdout()).toMatch(/Routines:\s+1 \(r-1\)/);
      expect(stdout()).toMatch(/Sources:\s+3/);
    });

    it("get without an id and no terminal asks for the id without a request", async () => {
      await run("goals", "get");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Give a Goal ID");
      expect(stderr()).toContain("ixora company goals list");
      expect(process.exitCode).toBe(1);
    });

    it("get without an id in a terminal picks from the list", async () => {
      setTTY(true);
      serve({
        "GET /company/goals?limit=50": { data: [GOAL], meta: META },
        [`GET /company/goals/${PID}`]: GOAL,
      });
      selectFn.mockResolvedValueOnce(PID);
      await run("goals", "get", "-o", "table");
      expect(selectFn).toHaveBeenCalledOnce();
      expect(calls()).toContainEqual(["GET", `/company/goals/${PID}`]);
    });

    it("get prints the server's 404 detail with the list hint", async () => {
      serve({ "GET /company/goals/nope": new APIError(404, '{"detail":"Goal not found"}') });
      await run("goals", "get", "nope");
      expect(stderr()).toContain("Goal not found. Run `ixora company goals list`");
      expect(process.exitCode).toBe(1);
    });

    it("create posts name, objective and metadata", async () => {
      serve({ "POST /company/goals": GOAL });
      await run(
        "goals",
        "create",
        "--name",
        "Payroll",
        "--objective",
        "Keep payroll healthy",
        "--metadata",
        '{"archive_window_days": 30}',
        "-o",
        "table",
      );
      expect(sent("POST")).toEqual({
        name: "Payroll",
        objective: "Keep payroll healthy",
        metadata: { archive_window_days: 30 },
      });
      expect(stderr()).toContain(`Created Goal Payroll (${PID})`);
    });

    it("create refuses invalid --metadata JSON before any request", async () => {
      await run("goals", "create", "--name", "Payroll", "--metadata", "{nope");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Invalid JSON for --metadata");
      expect(process.exitCode).toBe(1);
    });

    it("update patches only the given fields; '' clears the objective", async () => {
      serve({ [`PATCH /company/goals/${PID}`]: GOAL });
      await run("goals", "update", PID, "--objective", "");
      expect(sent("PATCH")).toEqual({ objective: null });
    });

    it("update with nothing to change is a user error", async () => {
      await run("goals", "update", PID);
      expect(requestFn).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("delete with --yes archives the Goal", async () => {
      serve({ [`DELETE /company/goals/${PID}`]: undefined });
      await run("goals", "delete", PID, "--yes", "-o", "table");
      expect(calls()).toEqual([["DELETE", `/company/goals/${PID}`]]);
      expect(stderr()).toContain(`Archived Goal ${PID}`);
    });

    it("delete without --yes and no terminal refuses before any request", async () => {
      await run("goals", "delete", PID);
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Pass --yes");
      expect(process.exitCode).toBe(1);
    });

    it("delete in a terminal asks, and a no changes nothing", async () => {
      setTTY(true);
      confirmFn.mockResolvedValueOnce(false);
      await run("goals", "delete", PID, "-o", "table");
      expect(confirmFn).toHaveBeenCalledOnce();
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Nothing changed.");
    });

    it("delete --dry-run verifies the Goal and emits the plan without deleting", async () => {
      serve({ [`GET /company/goals/${PID}`]: GOAL });
      await run("goals", "delete", PID, "--dry-run");
      expect(calls()).toEqual([["GET", `/company/goals/${PID}`]]);
      expect(JSON.parse(stdout())).toEqual({ dry_run: true, action: "company.goals.delete", target: PID });
    });

    it("delete lists the active Tasks from the structured 409", async () => {
      serve({
        [`DELETE /company/goals/${PID}`]: new APIError(
          409,
          JSON.stringify({
            detail: { message: "Cannot archive with active Tasks", tasks: [{ id: "t-1", title: "Fix QSYSOPR noise" }] },
          }),
        ),
      });
      await run("goals", "delete", PID, "--yes");
      expect(stderr()).toContain("Cannot archive with active Tasks");
      expect(stderr()).toContain("t-1  Fix QSYSOPR noise");
      expect(process.exitCode).toBe(1);
    });

    it("delete words agno's plain 409 while a Routine of the Goal runs", async () => {
      serve({
        [`DELETE /company/goals/${PID}`]: new APIError(
          409,
          JSON.stringify({
            detail: "Routine r-1 is running. Wait for it to finish or cancel it before deleting its Goal.",
          }),
        ),
      });
      await run("goals", "delete", PID, "--yes");
      expect(stderr()).toBe(
        "Error: Routine r-1 is running. Wait for its run to finish, or stop it with `ixora company routines cancel r-1`, then archive the Goal again.\n",
      );
      expect(process.exitCode).toBe(1);
    });
  });

  // ── sources ───────────────────────────────────────────────────────────────

  describe("goals restore", () => {
    it("posts /restore and reports the restored Goal", async () => {
      serve({ [`POST /company/goals/${PID}/restore`]: GOAL });
      await run("goals", "restore", PID, "-o", "table");
      expect(calls()).toEqual([["POST", `/company/goals/${PID}/restore`]]);
      expect(stderr()).toContain(`Restored Goal Payroll (${PID}).`);
      expect(process.exitCode).toBe(0);
    });

    it("says so when the Goal is not archived", async () => {
      serve({ [`POST /company/goals/${PID}/restore`]: new APIError(409, '{"detail":"Goal is not archived"}') });
      await run("goals", "restore", PID);
      expect(stderr()).toContain("Error: Goal is not archived.");
      expect(process.exitCode).toBe(1);
    });

    it("points a missing Goal at the list with archived Goals", async () => {
      serve({ "POST /company/goals/nope/restore": new APIError(404, '{"detail":"Goal not found"}') });
      await run("goals", "restore", "nope");
      expect(stderr()).toContain("Goal not found. Run `ixora company goals list --include-deleted`");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("server refusals", () => {
    it("names the goals restore command when a Routine's Goal is archived", async () => {
      serve({
        "GET /company/routines/r-1": ROUTINE,
        "POST /company/routines/r-1/trigger": new APIError(
          404,
          JSON.stringify({
            detail: `The Routine's Goal is archived. Restore it with POST /company/goals/${PID}/restore, or pause or delete the Routine.`,
          }),
        ),
      });
      await run("routines", "trigger", "r-1");
      expect(stderr()).toContain(
        `Error: The Routine's Goal is archived. Restore it with \`ixora company goals restore ${PID}\`, or pause or archive the Routine.`,
      );
      expect(stderr()).not.toContain("POST /company");
      expect(stderr()).not.toContain("routines list");
      expect(process.exitCode).toBe(1);
    });

    it("words a Routine with no Goal stored without the API sentence", async () => {
      serve({
        "POST /company/routines/r-1/resume": new APIError(
          409,
          '{"detail":"Routine is missing its Goal metadata. It can be paused or deleted."}',
        ),
      });
      await run("routines", "resume", "r-1");
      expect(stderr()).toContain(
        "Error: Routine r-1 has no Goal stored, so it cannot run or change. Archive it with `ixora company routines archive r-1`.",
      );
      expect(stderr()).not.toContain("metadata");
      expect(process.exitCode).toBe(1);
    });

    it("words a missing Routine as a Routine, not a Schedule", async () => {
      serve({ "GET /company/routines/nope": new APIError(404, '{"detail":"Schedule not found"}') });
      await run("routines", "get", "nope");
      expect(stderr()).toContain("Error: Routine not found. Run `ixora company routines list`");
      expect(stderr()).not.toContain("Schedule");
      expect(process.exitCode).toBe(1);
    });

    it("hints at the list of the record that was missing, not the command's", async () => {
      serve({ "POST /company/routines": new APIError(404, '{"detail":"Routine not found"}') });
      await run("routines", "create", "--goal", PID, "--name", "x", "--template", "refresh");
      expect(stderr()).toContain("Run `ixora company routines list`");
    });

    it("reports a duplicate Routine name without the stored <goal_id>.<name>", async () => {
      serve({
        "POST /company/routines": new APIError(409, `{"detail":"Schedule with name '${PID}.weekly' already exists"}`),
      });
      await run("routines", "create", "--goal", PID, "--name", "weekly", "--template", "summary");
      expect(stderr()).toContain(`Error: A Routine named 'weekly' already exists on Goal ${PID}.`);
      expect(stderr()).not.toContain("Schedule");
      expect(process.exitCode).toBe(1);
    });

    it("reports a live run without naming the raw cancel route", async () => {
      serve({
        "POST /company/routines/r-1/archive": new APIError(
          409,
          '{"detail":"Wait for the run to stop, or cancel it with POST /company/routines/r-1/cancel"}',
        ),
      });
      await run("routines", "archive", "r-1", "--yes");
      expect(stderr()).toContain("A run of this Routine is in progress. Wait for it to finish");
      expect(stderr()).not.toContain("POST /company");
      expect(process.exitCode).toBe(1);
    });

    it("trigger on a paused Routine names the resume command", async () => {
      serve({
        "GET /company/routines/r-1": ROUTINE,
        "POST /company/routines/r-1/trigger": new APIError(409, '{"detail":"Routine is paused"}'),
      });
      await run("routines", "trigger", "r-1");
      expect(stderr()).toContain("Error: Routine is paused. Run `ixora company routines resume r-1`, then trigger it again.");
      expect(stderr()).not.toContain("API error");
      expect(process.exitCode).toBe(1);
    });

    it("pause on an on-demand Routine says why without the API prefix", async () => {
      serve({
        "POST /company/routines/r-1/pause": new APIError(409, '{"detail":"On-demand Routines cannot be paused"}'),
      });
      await run("routines", "pause", "r-1");
      expect(stderr()).toContain("Error: On-demand Routines cannot be paused: it has no schedule to pause.");
      expect(stderr()).not.toContain("API error");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("sources", () => {
    it("list filters by goal with paging", async () => {
      serve({ [`GET /company/sources?goal_id=${PID}&limit=20&page=1`]: { data: [SOURCE], meta: META } });
      await run("sources", "list", "--goal", PID, "-o", "table");
      expect(stdout()).toContain("https://github.com/acme/payroll");
      expect(stdout()).toContain("GITHUB_TOKEN");
    });

    it("add posts goal_id, type, reference, credential_ref and config", async () => {
      serve({ "POST /company/sources": SOURCE });
      await run(
        "sources",
        "add",
        "--goal",
        PID,
        "--type",
        "git",
        "--ref",
        "https://github.com/acme/payroll",
        "--credential-ref",
        "GITHUB_TOKEN",
        "--config",
        '{"branch": "main", "paths": ["docs"]}',
        "-o",
        "json",
      );
      expect(sent("POST")).toEqual({
        goal_id: PID,
        type: "git",
        reference: "https://github.com/acme/payroll",
        credential_ref: "GITHUB_TOKEN",
        config: { branch: "main", paths: ["docs"] },
      });
      expect(JSON.parse(stdout())).toEqual(SOURCE);
    });

    it("add takes the github and slack types", async () => {
      serve({ "POST /company/sources": { ...SOURCE, type: "github", reference: "acme/payroll" } });
      await run(
        "sources",
        "add",
        "--goal",
        PID,
        "--type",
        "github",
        "--ref",
        "acme/payroll",
        "--config",
        '{"kinds": ["issues"], "days": 14}',
        "-o",
        "table",
      );
      expect(sent("POST")).toEqual({
        goal_id: PID,
        type: "github",
        reference: "acme/payroll",
        config: { kinds: ["issues"], days: 14 },
      });
      expect(stderr()).toContain("Added github Source s-1");
      requestFn.mockClear();
      serve({ "POST /company/sources": { ...SOURCE, type: "slack", reference: "#ops" } });
      await run("sources", "add", "--goal", PID, "--type", "slack", "--ref", "#ops", "-o", "table");
      expect(sent("POST")).toEqual({ goal_id: PID, type: "slack", reference: "#ops" });
    });

    it("add help says github and slack need an admin", async () => {
      const sources = createProgram()
        .commands
        .find((c) => c.name() === "company")
        ?.commands.find((c) => c.name() === "sources");
      const add = sources?.commands.find((c) => c.name() === "add");
      expect(add?.helpInformation()).toContain("github and slack need an admin");
    });

    it("update patches the reference and config", async () => {
      serve({ "PATCH /company/sources/s-1": { ...SOURCE, reference: "https://github.com/acme/payroll2" } });
      await run(
        "sources",
        "update",
        "s-1",
        "--ref",
        "https://github.com/acme/payroll2",
        "--config",
        '{"branch": "dev"}',
        "-o",
        "table",
      );
      expect(sent("PATCH")).toEqual({ reference: "https://github.com/acme/payroll2", config: { branch: "dev" } });
      expect(stderr()).toContain("Updated git Source s-1.");
    });

    it("update --reset-config sends a null config", async () => {
      serve({ "PATCH /company/sources/s-1": SOURCE });
      await run("sources", "update", "s-1", "--reset-config", "-o", "json");
      expect(sent("PATCH")).toEqual({ config: null });
      expect(JSON.parse(stdout())).toEqual(SOURCE);
    });

    it("update refuses no change, a blank --ref, and --config with --reset-config before any request", async () => {
      await run("sources", "update", "s-1");
      expect(stderr()).toContain("Nothing to change");
      await run("sources", "update", "s-1", "--ref", " ");
      expect(stderr()).toContain("--ref must not be blank");
      await run("sources", "update", "s-1", "--config", "{}", "--reset-config");
      expect(stderr()).toContain("cannot be used with");
      expect(requestFn).not.toHaveBeenCalled();
    });

    it("update of a missing Source names the Source list", async () => {
      serve({ "PATCH /company/sources/nope": new APIError(404, "Source not found") });
      await run("sources", "update", "nope", "--ref", "x");
      expect(stderr()).toContain("Source not found. Run `ixora company sources list`");
      expect(process.exitCode).toBe(1);
    });

    it("add refuses an unknown --type before any request", async () => {
      await run("sources", "add", "--goal", PID, "--type", "svn", "--ref", "x");
      expect(requestFn).not.toHaveBeenCalled();
      expect(process.exit).toHaveBeenCalledWith(1);
    });

    it("remove with --yes deletes the Source", async () => {
      serve({ "DELETE /company/sources/s-1": undefined });
      await run("sources", "remove", "s-1", "--yes", "-o", "json");
      expect(calls()).toEqual([["DELETE", "/company/sources/s-1"]]);
      expect(JSON.parse(stdout())).toEqual({ source_id: "s-1", action: "removed" });
    });

    it("remove without --yes and no terminal refuses", async () => {
      await run("sources", "remove", "s-1");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Pass --yes");
      expect(process.exitCode).toBe(1);
    });

    it("remove --dry-run emits the plan without a request", async () => {
      await run("sources", "remove", "s-1", "--dry-run");
      expect(requestFn).not.toHaveBeenCalled();
      expect(JSON.parse(stdout())).toEqual({ dry_run: true, action: "company.sources.remove", target: "s-1" });
    });

    it("remove says how to bring the Source back", async () => {
      serve({ "DELETE /company/sources/s-1": undefined });
      await run("sources", "remove", "s-1", "--yes", "-o", "table");
      expect(stderr()).toContain("company sources restore s-1");
    });

    it("restore posts /restore", async () => {
      serve({ "POST /company/sources/s-1/restore": { id: "s-1", goal_id: PID, deleted_at: null } });
      await run("sources", "restore", "s-1", "-o", "table");
      expect(calls()).toEqual([["POST", "/company/sources/s-1/restore"]]);
      expect(stderr()).toContain("Restored Source s-1.");
      expect(process.exitCode).toBe(0);
    });

    it("restore of a Source that is not removed says so", async () => {
      serve({ "POST /company/sources/s-1/restore": new APIError(409, '{"detail":"Source is not archived"}') });
      await run("sources", "restore", "s-1");
      expect(stderr()).toContain("Source is not archived");
      expect(process.exitCode).toBe(1);
    });
  });

  // ── routines ──────────────────────────────────────────────────────────────

  describe("routines", () => {
    it("list sends filters and shows the Routine's own name", async () => {
      serve({
        [`GET /company/routines?goal_id=${PID}&limit=20&page=1&sort_by=next_run_at&sort_order=asc`]: {
          data: [ROUTINE],
          meta: META,
        },
      });
      await run("routines", "list", "--goal", PID, "--sort-by", "next_run_at", "--sort-order", "asc", "-o", "table");
      expect(stdout()).toMatch(/r-1\s+nightly\s/);
      expect(stdout()).toContain("0 2 * * *");
    });

    it("get reads one Routine", async () => {
      serve({ "GET /company/routines/r-1": ROUTINE });
      await run("routines", "get", "r-1", "-o", "table");
      expect(stdout()).toMatch(/Executor:\s+agent:miniagent/);
      expect(stdout()).toMatch(/Template:\s+refresh/);
    });

    it("shows the cron expression as cron only, in a table and under -o json", async () => {
      const { cron_expr: _earlier, ...shown } = ROUTINE;
      serve({
        "GET /company/routines/r-1": ROUTINE,
        "GET /company/routines?limit=20&page=1": { data: [ROUTINE], meta: META },
      });
      await run("routines", "get", "r-1", "-o", "table");
      expect(stdout()).toMatch(/Schedule:\s+0 2 \* \* \*/);
      outSpy.mockClear();
      await run("routines", "get", "r-1", "-o", "json");
      expect(JSON.parse(stdout())).toEqual(shown);
      outSpy.mockClear();
      await run("routines", "list", "-o", "json");
      expect(JSON.parse(stdout())).toEqual({ data: [shown], meta: META });
    });

    it("get without an id and no terminal asks for the id", async () => {
      await run("routines", "get");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Give a Routine ID");
      expect(process.exitCode).toBe(1);
    });

    it("create posts the Routine body", async () => {
      serve({ "POST /company/routines": ROUTINE });
      await run(
        "routines",
        "create",
        "--goal",
        PID,
        "--name",
        "nightly",
        "--template",
        "refresh",
        "--executor-type",
        "agent",
        "--executor-id",
        "ibmi-agent",
        "--cron",
        "0 2 * * *",
        "--timezone",
        "America/Chicago",
        "--disabled",
        "--auto-accept",
        "-o",
        "table",
      );
      expect(sent("POST")).toEqual({
        goal_id: PID,
        name: "nightly",
        template: "refresh",
        executor_type: "agent",
        executor_id: "ibmi-agent",
        cron: "0 2 * * *",
        timezone: "America/Chicago",
        enabled: false,
        auto_accept: true,
      });
      expect(stderr()).toContain("Created Routine nightly (r-1)");
    });

    it("create takes an --auto-accept policy object", async () => {
      serve({ "POST /company/routines": ROUTINE });
      await run(
        "routines",
        "create",
        "--goal",
        PID,
        "--name",
        "intake",
        "--instructions",
        "Turn new issues into Tasks",
        "--auto-accept",
        '{"max_open": 2}',
      );
      expect(sent("POST")).toEqual({
        goal_id: PID,
        name: "intake",
        instructions: "Turn new issues into Tasks",
        auto_accept: { max_open: 2 },
      });
    });

    it("create refuses a lone executor flag before any request", async () => {
      await run("routines", "create", "--goal", PID, "--name", "n", "--template", "refresh", "--executor-id", "x");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("together");
      expect(process.exitCode).toBe(1);
    });

    it("create needs instructions without a template", async () => {
      await run("routines", "create", "--goal", PID, "--name", "n");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("--instructions");
      expect(process.exitCode).toBe(1);
    });

    it("create sends --skill as skills in the order given, without instructions", async () => {
      serve({ "POST /company/routines": ROUTINE });
      await run("routines", "create", "--goal", PID, "--name", "intake", "--skill", "propose-task", "--skill", "scan-sources");
      expect(sent("POST")).toEqual({ goal_id: PID, name: "intake", skills: ["propose-task", "scan-sources"] });
    });

    it.each([
      ["an unknown skill", ["--skill", "triage"], "Expected one of: scan-sources, propose-task, report-finding."],
      ["a skill given twice", ["--skill", "scan-sources", "--skill", "scan-sources"], "scan-sources is given twice."],
    ])("create refuses %s before any request", async (_label, flags, message) => {
      await run("routines", "create", "--goal", PID, "--name", "n", ...flags);
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain(message);
      expect(process.exit).toHaveBeenCalledWith(1);
    });

    it("get shows the Routine's skills", async () => {
      const metadata = { ...ROUTINE.payload.metadata, template: null, skills: ["scan-sources", "propose-task"], instructions: "" };
      serve({ "GET /company/routines/r-1": { ...ROUTINE, payload: { ...ROUTINE.payload, metadata } } });
      await run("routines", "get", "r-1", "-o", "table");
      expect(stdout()).toMatch(/Skills:\s+scan-sources, propose-task/);
    });

    it("update sends only the changed fields; --on-demand clears cron; --no-auto-accept sends false", async () => {
      serve({ "PATCH /company/routines/r-1": ROUTINE });
      await run("routines", "update", "r-1", "--on-demand", "--no-auto-accept", "--instructions", "Check jobs");
      expect(sent("PATCH")).toEqual({ cron: null, auto_accept: false, instructions: "Check jobs" });
    });

    it("update refuses --cron with --on-demand", async () => {
      await run("routines", "update", "r-1", "--cron", "0 * * * *", "--on-demand");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("cannot be used with");
      expect(process.exit).toHaveBeenCalledWith(1);
    });

    it("update with nothing to change is a user error", async () => {
      await run("routines", "update", "r-1");
      expect(requestFn).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("trigger reads the Routine, then posts /trigger and prints the run", async () => {
      const RUN = { id: "run-1", schedule_id: "r-1", status: "success", run_id: "ar-1", triggered_at: T };
      serve({ "GET /company/routines/r-1": ROUTINE, "POST /company/routines/r-1/trigger": RUN });
      await run("routines", "trigger", "r-1", "-o", "json");
      expect(calls()).toEqual([
        ["GET", "/company/routines/r-1"],
        ["POST", "/company/routines/r-1/trigger"],
      ]);
      expect(JSON.parse(stdout())).toEqual(RUN);
    });

    it("trigger in a table prints the run and a success line", async () => {
      const RUN = { id: "run-1", status: "success", run_id: "ar-1", triggered_at: T, completed_at: T };
      serve({ "GET /company/routines/r-1": ROUTINE, "POST /company/routines/r-1/trigger": RUN });
      await run("routines", "trigger", "r-1", "-o", "table");
      expect(stdout()).toMatch(/Status:\s+success/);
      expect(stderr()).toContain("Routine nightly ran.");
      expect(process.exitCode).toBe(0);
    });

    it("trigger reports a failed run as an error in a table", async () => {
      const RUN = { id: "run-1", status: "failed", error: "All connection attempts failed", triggered_at: T };
      serve({ "GET /company/routines/r-1": ROUTINE, "POST /company/routines/r-1/trigger": RUN });
      await run("routines", "trigger", "r-1", "-o", "table");
      expect(stdout()).toMatch(/Status:\s+failed/);
      expect(stderr()).toContain("Error: Routine nightly run failed: All connection attempts failed.");
      expect(stderr()).not.toContain("ran.");
      expect(process.exitCode).toBe(1);
    });

    it("trigger shows a refused executor's detail, not its JSON body, in a table", async () => {
      const body = JSON.stringify({
        detail: "Agent ibmi-agent was applied before its sources were stored with the version. Apply its manifest again.",
        error_id: "agent_needs_apply",
        agent: "ibmi-agent",
      });
      const RUN = { id: "run-1", status: "failed", error: body, triggered_at: T };
      serve({ "GET /company/routines/r-1": ROUTINE, "POST /company/routines/r-1/trigger": RUN });
      await run("routines", "trigger", "r-1", "-o", "table");
      expect(stdout()).toMatch(/Error:\s+Agent ibmi-agent was applied before its sources were stored/);
      expect(stdout()).not.toContain("error_id");
      expect(process.exitCode).toBe(1);
    });

    it("trigger prints a non-success run under -o json and still exits 1", async () => {
      const RUN = { id: "run-1", status: "cancelled", error: null, triggered_at: T };
      serve({ "GET /company/routines/r-1": ROUTINE, "POST /company/routines/r-1/trigger": RUN });
      await run("routines", "trigger", "r-1", "-o", "json");
      expect(JSON.parse(stdout())).toEqual(RUN);
      expect(stderr()).toContain("Error: Routine nightly run cancelled.");
      expect(process.exitCode).toBe(1);
    });

    // The Routine run row carries only `requirements` (agno's
    // ScheduleRunResponse); trigger reads the executor run for the pause.
    const PENDING_CALL = {
      tool_call_id: "tc-1",
      tool_name: "end_job",
      tool_args: { job: "123456/QUSER/NIGHTLY" },
      requires_confirmation: true,
      confirmed: null,
    };
    const PAUSED_ROW = { id: "run-1", status: "paused", run_id: "ar-1", session_id: "s-1", error: null, triggered_at: T };

    it("trigger reports a paused agent run as waiting for approval and exits 4", async () => {
      serve({
        "GET /company/routines/r-1": ROUTINE,
        "POST /company/routines/r-1/trigger": PAUSED_ROW,
        "GET /agents/miniagent/runs/ar-1?session_id=s-1": {
          run_id: "ar-1",
          session_id: "s-1",
          status: "PAUSED",
          tools: [PENDING_CALL],
        },
      });
      await run("routines", "trigger", "r-1", "-o", "table");
      expect(stdout()).toMatch(/Status:\s+paused/);
      expect(stderr()).toContain("Routine nightly run is waiting for approval.");
      expect(stderr()).toContain("end_job");
      expect(stderr()).toContain("ixora agents continue ar-1 --confirm");
      expect(stderr()).not.toContain("Error:");
      expect(process.exitCode).toBe(4);
      const { readBackgroundRun } = await import("../../src/lib/agentos-background-runs.js");
      expect(readBackgroundRun("ar-1")).toMatchObject({
        resource_type: "agent",
        resource_id: "miniagent",
        session_id: "s-1",
        status: "PAUSED",
      });
    });

    it("trigger prints the teams continue command with the session for a team executor", async () => {
      serve({
        "GET /company/routines/r-1": { ...ROUTINE, target_type: "team", target_id: "ops-team" },
        "POST /company/routines/r-1/trigger": PAUSED_ROW,
        "GET /teams/ops-team/runs/ar-1?session_id=s-1": {
          run_id: "ar-1",
          session_id: "s-1",
          status: "PAUSED",
          requirements: [{ id: "req-1", tool_execution: PENDING_CALL }],
        },
      });
      await run("routines", "trigger", "r-1", "-o", "json");
      expect(JSON.parse(stdout())).toEqual(PAUSED_ROW);
      expect(stderr()).toContain("Routine nightly run is waiting for approval.");
      expect(stderr()).toContain(
        "ixora teams continue ops-team ar-1 --session-id s-1 --confirm",
      );
      expect(stderr()).not.toContain("Error:");
      expect(stderr()).not.toContain("Warning:");
      expect(process.exitCode).toBe(4);
    });

    it("trigger prints the workflows continue command from the executor run's step_requirements", async () => {
      serve({
        "GET /company/routines/r-1": { ...ROUTINE, target_type: "workflow", target_id: "wf-clean" },
        "POST /company/routines/r-1/trigger": { ...PAUSED_ROW, requirements: null },
        "GET /workflows/wf-clean/runs/ar-1?session_id=s-1": {
          run_id: "ar-1",
          session_id: "s-1",
          status: "PAUSED",
          step_requirements: [{ step_id: "st-1", step_name: "apply", confirmed: null }],
        },
      });
      await run("routines", "trigger", "r-1", "-o", "table");
      expect(stderr()).toContain("[Run Paused -- step 'apply' needs input]");
      expect(stderr()).toContain(
        "ixora workflows continue wf-clean ar-1 --session-id s-1 '<step_requirements JSON>'",
      );
      expect(stderr()).not.toContain("Warning:");
      expect(process.exitCode).toBe(4);
    });

    it("trigger waits the Routine's timeout_seconds plus poll slack", async () => {
      serve({
        "GET /company/routines/r-1": { ...ROUTINE, timeout_seconds: 600 },
        "POST /company/routines/r-1/trigger": { id: "run-1", status: "success" },
      });
      await run("routines", "trigger", "r-1", "-o", "json");
      expect(ctorFn.mock.calls.map((c) => (c[0] as { timeout: number }).timeout)).toContain(660_000);
    });

    it("trigger with --timeout keeps the shared client", async () => {
      serve({
        "GET /company/routines/r-1": ROUTINE,
        "POST /company/routines/r-1/trigger": { id: "run-1", status: "success" },
      });
      await run("routines", "trigger", "r-1", "-o", "json", "--timeout", "5");
      // Each client also builds a non-retrying twin (maxRetries 0) for
      // requests other than GET; count the clients the command asked for.
      const clients = ctorFn.mock.calls
        .map((c) => c[0] as { timeout: number; maxRetries?: number })
        .filter((options) => options.maxRetries !== 0);
      expect(clients.map((options) => options.timeout)).toEqual([5_000]);
    });

    it("trigger says the run continues when the wait times out", async () => {
      serve({
        "GET /company/routines/r-1": ROUTINE,
        "POST /company/routines/r-1/trigger": new APIError(0, "Request timed out after 5000ms"),
      });
      await run("routines", "trigger", "r-1", "--timeout", "5");
      expect(stderr()).toContain("still running on the server");
      expect(stderr()).toContain("ixora company routines runs r-1");
      expect(process.exitCode).toBe(1);
    });

    it("trigger --dry-run verifies the Routine without running it", async () => {
      serve({ "GET /company/routines/r-1": ROUTINE });
      await run("routines", "trigger", "r-1", "--dry-run");
      expect(calls()).toEqual([["GET", "/company/routines/r-1"]]);
      expect(JSON.parse(stdout())).toMatchObject({ dry_run: true, action: "company.routines.trigger" });
    });

    it.each(["pause", "resume"])("%s posts to its route", async (verb) => {
      serve({ [`POST /company/routines/r-1/${verb}`]: ROUTINE });
      await run("routines", verb, "r-1", "-o", "table");
      expect(calls()).toEqual([["POST", `/company/routines/r-1/${verb}`]]);
      expect(stderr()).toContain("Routine nightly (r-1)");
    });

    it("runs lists the run history with paging", async () => {
      serve({
        "GET /company/routines/r-1/runs?limit=10&page=2": {
          data: [{ id: "run-1", attempt: 1, status: "success", run_id: "ar-1", triggered_at: T }],
          meta: META,
        },
      });
      await run("routines", "runs", "r-1", "--limit", "10", "--page", "2", "-o", "table");
      expect(stdout()).toContain("run-1");
      expect(stdout()).toContain("success");
    });

    it("runs shows why a fire failed in a table", async () => {
      const refused = {
        id: "run-2",
        attempt: 1,
        status: "failed",
        status_code: 403,
        run_id: null,
        error: JSON.stringify({ detail: "Schedule owner 'devuser' no longer holds agents:run", error_id: "schedule_owner_denied" }),
        triggered_at: T,
      };
      const crashed = { id: "run-3", attempt: 1, status: "failed", error: "All connection attempts failed", triggered_at: T };
      serve({ "GET /company/routines/r-1/runs?limit=20&page=1": { data: [refused, crashed], meta: META } });
      await run("routines", "runs", "r-1", "-o", "table");
      expect(stdout()).toContain("403 schedule_owner_denied");
      expect(stdout()).toContain("All connection attempts failed");
    });

    it("archive with --yes posts /archive", async () => {
      serve({ "POST /company/routines/r-1/archive": { ...ROUTINE, deleted_at: T } });
      await run("routines", "archive", "r-1", "--yes", "-o", "table");
      expect(calls()).toEqual([["POST", "/company/routines/r-1/archive"]]);
      expect(stderr()).toContain("Archived Routine nightly");
      expect(stderr()).toContain("company routines restore r-1");
    });

    it("restore posts /restore and reports the restored Routine", async () => {
      serve({ "POST /company/routines/r-1/restore": ROUTINE });
      await run("routines", "restore", "r-1", "-o", "table");
      expect(calls()).toEqual([["POST", "/company/routines/r-1/restore"]]);
      expect(stderr()).toContain("Restored Routine nightly (r-1).");
      expect(process.exitCode).toBe(0);
    });

    it("archive without --yes and no terminal refuses", async () => {
      await run("routines", "archive", "r-1");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Pass --yes");
      expect(process.exitCode).toBe(1);
    });

    it("archive --dry-run verifies the Routine without archiving", async () => {
      serve({ "GET /company/routines/r-1": ROUTINE });
      await run("routines", "archive", "r-1", "--dry-run");
      expect(calls()).toEqual([["GET", "/company/routines/r-1"]]);
      expect(JSON.parse(stdout())).toEqual({ dry_run: true, action: "company.routines.archive", target: "r-1" });
    });
  });

  // ── apply ─────────────────────────────────────────────────────────────────

  describe("apply", () => {
    const YAML = [
      "name: Payroll",
      "objective: Keep ACMEDEV payroll jobs healthy",
      "sources:",
      "  - type: git",
      "    reference: https://github.com/acme/payroll",
      "    config: {branch: main}",
      "routines:",
      "  - name: nightly",
      "    template: refresh",
      '    cron: "0 2 * * *"',
      "",
    ].join("\n");
    const BODY = {
      name: "Payroll",
      objective: "Keep ACMEDEV payroll jobs healthy",
      sources: [{ type: "git", reference: "https://github.com/acme/payroll", config: { branch: "main" } }],
      routines: [{ name: "nightly", template: "refresh", cron: "0 2 * * *" }],
    };
    const SETUP = {
      id: "company-setup",
      name: "Payroll",
      objective: null,
      user_id: "devuser",
      metadata: { archive_window_days: 14, routine_ids: ["r-1"] },
      created_at: T,
      updated_at: T,
      deleted_at: null,
    };
    const NOT_FOUND = new APIError(404, '{"detail":"Goal not found"}');

    it("accepts a Routine with skills and no instructions", async () => {
      await run("apply", setupFile("name: P\nroutines:\n  - {name: r, skills: [scan-sources, propose-task]}\n"), "--dry-run");
      expect(requestFn).not.toHaveBeenCalled();
      expect(JSON.parse(stdout()).payload.routines).toEqual([{ name: "r", skills: ["scan-sources", "propose-task"] }]);
    });

    it("--dry-run prints the plan and calls nothing", async () => {
      await run("apply", setupFile(YAML), "--dry-run");
      expect(requestFn).not.toHaveBeenCalled();
      expect(JSON.parse(stdout())).toEqual({
        dry_run: true,
        action: "company.apply",
        target: "company-setup",
        payload: BODY,
      });
    });

    it("takes github and slack Sources", async () => {
      const file = setupFile(
        [
          "name: Payroll",
          "sources:",
          "  - {type: github, reference: acme/payroll, config: {kinds: [issues]}}",
          "  - {type: slack, reference: '#ops'}",
          "",
        ].join("\n"),
      );
      await run("apply", file, "--dry-run");
      expect(requestFn).not.toHaveBeenCalled();
      expect(JSON.parse(stdout()).payload.sources).toEqual([
        { type: "github", reference: "acme/payroll", config: { kinds: ["issues"] } },
        { type: "slack", reference: "#ops" },
      ]);
    });

    it("reads JSON files too", async () => {
      await run("apply", setupFile(JSON.stringify(BODY), "company.json"), "--dry-run");
      expect(JSON.parse(stdout()).payload).toEqual(BODY);
    });

    it("posts the file to /company/setup and reports a first creation", async () => {
      serve({
        "GET /company/goals/company-setup?include_deleted=true": NOT_FOUND,
        "POST /company/setup": SETUP,
      });
      await run("apply", setupFile(YAML), "-o", "table");
      expect(sent("POST")).toEqual(BODY);
      expect(stderr()).toContain("Created Goal Payroll (company-setup) with 1 new Routine.");
    });

    it("reports a re-apply: what was added, and that nothing existing changed", async () => {
      serve({
        "GET /company/goals/company-setup?include_deleted=true": SETUP,
        "POST /company/setup": { ...SETUP, metadata: { routine_ids: ["r-1", "r-2"] } },
      });
      await run("apply", setupFile(YAML), "-o", "table");
      expect(stderr()).toContain("already exists: added 1 new Routine");
      expect(stderr()).toContain("never changed by apply");
    });

    it("fails when company-setup is archived, naming the restore command", async () => {
      const archived = { ...SETUP, deleted_at: T };
      serve({
        "GET /company/goals/company-setup?include_deleted=true": archived,
        "POST /company/setup": archived,
      });
      await run("apply", setupFile(YAML), "-o", "table");
      expect(stderr()).toContain("Error: Goal company-setup is archived, so nothing was applied.");
      expect(stderr()).toContain("ixora company goals restore company-setup");
      expect(process.exitCode).toBe(1);
    });

    it("fails under -o json when company-setup is archived, after printing the row", async () => {
      const archived = { ...SETUP, deleted_at: T };
      serve({ "POST /company/setup": archived });
      await run("apply", setupFile(YAML), "-o", "json");
      expect(JSON.parse(stdout())).toEqual(archived);
      expect(stderr()).toContain("is archived, so nothing was applied");
      expect(process.exitCode).toBe(1);
    });

    it("passes the stored row through under -o json without reading the Goal first", async () => {
      serve({ "POST /company/setup": SETUP });
      await run("apply", setupFile(YAML), "-o", "json");
      expect(calls()).toEqual([["POST", "/company/setup"]]);
      expect(JSON.parse(stdout())).toEqual(SETUP);
      expect(process.exitCode).toBe(0);
    });

    it("still applies when the caller may not read Goals", async () => {
      serve({
        "GET /company/goals/company-setup?include_deleted=true": new APIError(403, '{"detail":"Insufficient permissions"}'),
        "POST /company/setup": SETUP,
      });
      await run("apply", setupFile(YAML), "-o", "table");
      expect(sent("POST")).toEqual(BODY);
      expect(stderr()).toContain("to Goal Payroll (company-setup).");
      expect(process.exitCode).toBe(0);
    });

    it("exits 1 when setup is refused because other Goals exist", async () => {
      serve({
        "GET /company/goals/company-setup?include_deleted=true": NOT_FOUND,
        "POST /company/setup": new APIError(409, '{"detail":"Company setup requires a deployment without Goals"}'),
      });
      await run("apply", setupFile(YAML), "-o", "table");
      expect(stderr()).toContain("Company setup requires a deployment without Goals");
      expect(stderr()).not.toContain("Created");
      expect(process.exitCode).toBe(1);
    });

    it.each([
      ["unknown top-level keys", "name: P\nowner: devuser\n", "unknown key owner"],
      ["a missing name", "objective: x\n", "name is required"],
      ["the agno 3.2 purpose key", "name: P\npurpose: x\n", "unknown key purpose"],
      ["an id", "id: mine\nname: P\n", "remove id and user_id"],
      ["a bad Source type", "name: P\nsources:\n  - type: svn\n    reference: x\n", "type must be git, github, markdown, website, slack"],
      ["cron under its earlier name", "name: P\nroutines:\n  - {name: r, template: refresh, cron_expr: '0 2 * * *'}\n", "unknown key cron_expr"],
      ["a Source without reference", "name: P\nsources:\n  - type: git\n", "reference is required"],
      ["unknown Source keys", "name: P\nsources:\n  - type: git\n    reference: x\n    token: abc\n", "unknown key token"],
      ["a Routine without instructions or template", "name: P\nroutines:\n  - name: r\n", "instructions are required"],
      ["a Routine with an empty skills list only", "name: P\nroutines:\n  - {name: r, skills: []}\n", "instructions are required without a template or skills"],
      ["an unknown Routine skill", "name: P\nroutines:\n  - {name: r, skills: [triage]}\n", "skills must be a list of different names from scan-sources, propose-task"],
      ["a Routine skill given twice", "name: P\nroutines:\n  - {name: r, skills: [scan-sources, scan-sources]}\n", "skills must be a list"],
      ["skills that are not a list", "name: P\nroutines:\n  - {name: r, skills: scan-sources}\n", "skills must be a list"],
      ["a null skills key", "name: P\nroutines:\n  - {name: r, skills: null, instructions: go}\n", "skills must be a list"],
      ["a Routine with auto_accept", "name: P\nroutines:\n  - name: r\n    template: refresh\n    auto_accept: true\n", "does not take auto_accept"],
      ["a lone executor_id", "name: P\nroutines:\n  - name: r\n    template: refresh\n    executor_id: x\n", "together"],
      ["duplicate Routine names", "name: P\nroutines:\n  - {name: r, template: refresh}\n  - {name: r, template: intake}\n", "used twice"],
      ["a list at the top", "- name: P\n", "expected one Goal"],
      ["invalid YAML", "name: [\n", "not valid YAML or JSON"],
    ])("refuses %s before any request", async (_label, content, message) => {
      await run("apply", setupFile(content), "--dry-run");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain(message);
      expect(process.exitCode).toBe(1);
    });

    it("refuses an invalid file without --dry-run before any request", async () => {
      serve({});
      await run("apply", setupFile("name: P\nowner: devuser\n"), "-o", "table");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("unknown key owner");
      expect(process.exitCode).toBe(1);
    });

    it("refuses a missing file before any request", async () => {
      await run("apply", "/nonexistent/company.yaml");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Cannot read");
      expect(process.exitCode).toBe(1);
    });
  });

  // ── projects ──────────────────────────────────────────────────────────────

  const PROJECT = {
    id: "p-1",
    goal_id: PID,
    name: "Quiet the operator queue",
    outcome: "QSYSOPR holds only actionable messages",
    target_date: null,
    status: "proposed",
    user_id: "devuser",
    transitions: [],
    created_at: T,
    updated_at: T,
    deleted_at: null,
    counts: { tasks: { backlog: 1, ready: 1, in_progress: 0, in_review: 1, done: 2, cancelled: 0 } },
  };

  const MEMBER_403 = (scope = "tasks:write") =>
    new APIError(403, `{"detail":"Insufficient permissions. Required scope(s): ${scope}"}`);

  /** An APIError as agentos-sdk builds it: a string `detail` is the message, `error_id` is `errorId`. */
  const apiError = (status: number, body: { detail: unknown; error_id?: string }) => {
    const e = new APIError(status, typeof body.detail === "string" ? body.detail : JSON.stringify(body));
    (e as { errorId?: string }).errorId = body.error_id;
    return e;
  };

  describe("projects", () => {
    it("list sends the goal and status filters with paging", async () => {
      serve({
        [`GET /company/projects?goal_id=${PID}&status=active&limit=5&page=2`]: { data: [PROJECT], meta: META },
      });
      await run("projects", "list", "--goal", PID, "--status", "active", "--limit", "5", "--page", "2", "-o", "table");
      expect(stdout()).toMatch(/ID\s+NAME\s+GOAL\s+STATUS\s+OPEN TASKS/);
      expect(stdout()).toMatch(/p-1\s+Quiet the operator queue\s+\S+\s+proposed\s+3/);
    });

    it("list --no-goal sends has_goal=false", async () => {
      serve({ "GET /company/projects?has_goal=false&limit=20&page=1": { data: [PROJECT], meta: META } });
      await run("projects", "list", "--no-goal", "-o", "json");
      expect(JSON.parse(stdout())).toEqual({ data: [PROJECT], meta: META });
    });

    it("list refuses --goal with --no-goal, in either order, before any request", async () => {
      await run("projects", "list", "--goal", PID, "--no-goal");
      await run("projects", "list", "--no-goal", "--goal", PID);
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Error: Pass --goal or --no-goal, not both.");
      expect(stderr().match(/not both/g)).toHaveLength(2);
      expect(process.exitCode).toBe(1);
    });

    it("list refuses an unknown --status before any request", async () => {
      await run("projects", "list", "--status", "open");
      expect(requestFn).not.toHaveBeenCalled();
      expect(process.exit).toHaveBeenCalledWith(1);
    });

    it("list projects fields with --json", async () => {
      serve({ "GET /company/projects?limit=20&page=1": { data: [PROJECT], meta: META } });
      await run("projects", "list", "--json", "id,status");
      expect(JSON.parse(stdout())).toEqual([{ id: "p-1", status: "proposed" }]);
    });

    it("get shows the Project with its task counts", async () => {
      serve({ "GET /company/projects/p-1": PROJECT });
      await run("projects", "get", "p-1", "-o", "table");
      expect(stdout()).toMatch(/Status:\s+proposed/);
      expect(stdout()).toMatch(/Tasks:\s+backlog 1 · ready 1 · in_progress 0 · in_review 1 · done 2 · cancelled 0/);
    });

    it("get without an id and no terminal asks for the id without a request", async () => {
      await run("projects", "get");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Give a Project ID");
      expect(stderr()).toContain("ixora company projects list");
      expect(process.exitCode).toBe(1);
    });

    it("get without an id in a terminal picks from the list", async () => {
      setTTY(true);
      serve({ "GET /company/projects?limit=50": { data: [PROJECT], meta: META }, "GET /company/projects/p-1": PROJECT });
      selectFn.mockResolvedValueOnce("p-1");
      await run("projects", "get", "-o", "table");
      expect(selectFn).toHaveBeenCalledOnce();
      expect(calls()).toContainEqual(["GET", "/company/projects/p-1"]);
    });

    it("get points a missing Project at the Project list", async () => {
      serve({ "GET /company/projects/nope": new APIError(404, '{"detail":"Project not found"}') });
      await run("projects", "get", "nope");
      expect(stderr()).toContain("Project not found. Run `ixora company projects list`");
      expect(process.exitCode).toBe(1);
    });

    it("create posts goal_id, name, outcome and the target date as epoch seconds", async () => {
      serve({ "POST /company/projects": PROJECT });
      await run(
        "projects",
        "create",
        "--goal",
        PID,
        "--name",
        "Quiet the operator queue",
        "--outcome",
        "QSYSOPR holds only actionable messages",
        "--target-date",
        "2026-12-31",
        "-o",
        "table",
      );
      expect(sent("POST")).toEqual({
        goal_id: PID,
        name: "Quiet the operator queue",
        outcome: "QSYSOPR holds only actionable messages",
        target_date: Date.parse("2026-12-31") / 1000,
      });
      expect(stderr()).toContain("Created Project Quiet the operator queue (p-1), status proposed.");
    });

    it("create without --goal sends no goal_id: the Project stands on its own", async () => {
      serve({ "POST /company/projects": { ...PROJECT, goal_id: null } });
      await run("projects", "create", "--name", "Quiet the operator queue");
      expect(sent("POST")).toEqual({ name: "Quiet the operator queue" });
    });

    it("get marks the Default Project and leaves its Goal blank", async () => {
      serve({
        "GET /company/projects/default": { ...PROJECT, id: "default", name: "Default", goal_id: null, is_default: true, status: "active" },
      });
      await run("projects", "get", "default", "-o", "table");
      expect(stdout()).toMatch(/Goal:\s*\n/);
      expect(stdout()).toMatch(/Default Project:\s+yes/);
    });

    it("create refuses an all-digit --target-date shorter than epoch seconds", async () => {
      await run("projects", "create", "--goal", PID, "--name", "Q", "--target-date", "20261231");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("--target-date must be a date such as 2026-12-31, or epoch seconds.");
      expect(process.exitCode).toBe(1);
    });

    it("create refuses a bad --target-date before any request", async () => {
      await run("projects", "create", "--goal", PID, "--name", "Q", "--target-date", "soon");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("--target-date must be a date such as 2026-12-31, or epoch seconds.");
      expect(process.exitCode).toBe(1);
    });

    it("update patches only the given fields; '' clears outcome and target date", async () => {
      serve({ "PATCH /company/projects/p-1": PROJECT });
      await run("projects", "update", "p-1", "--outcome", "", "--target-date", "");
      expect(sent("PATCH")).toEqual({ outcome: null, target_date: null });
    });

    it("update with nothing to change is a user error", async () => {
      await run("projects", "update", "p-1");
      expect(requestFn).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("approve posts the active transition with the default reason", async () => {
      serve({ "POST /company/projects/p-1/transitions": { ...PROJECT, status: "active" } });
      await run("projects", "approve", "p-1", "-o", "table");
      expect(sent("POST")).toEqual({ target: "active", reason: "Approved" });
      expect(stderr()).toContain("Project Quiet the operator queue (p-1) is active.");
    });

    it("complete posts done with the given reason", async () => {
      serve({ "POST /company/projects/p-1/transitions": { ...PROJECT, status: "done" } });
      await run("projects", "complete", "p-1", "--reason", "Queue is quiet", "-o", "json");
      expect(sent("POST")).toEqual({ target: "done", reason: "Queue is quiet" });
      expect(JSON.parse(stdout()).status).toBe("done");
    });

    it("complete names the open Tasks the server refuses on", async () => {
      serve({
        "POST /company/projects/p-1/transitions": new APIError(
          409,
          '{"detail":"Project has open Tasks: Clear QSYSOPR backlog (t-1)"}',
        ),
      });
      await run("projects", "complete", "p-1");
      expect(stderr()).toContain("Error: Project has open Tasks: Clear QSYSOPR backlog (t-1). Complete or cancel them first.");
      expect(process.exitCode).toBe(1);
    });

    it("an invalid move prints the server's reason without the API prefix", async () => {
      serve({
        "POST /company/projects/p-1/transitions": new APIError(
          409,
          '{"detail":"Invalid project transition from done to active"}',
        ),
      });
      await run("projects", "approve", "p-1");
      expect(stderr()).toContain("Error: Invalid project transition from done to active.");
      expect(stderr()).not.toContain("API error");
      expect(process.exitCode).toBe(1);
    });

    it("cancel without --yes and no terminal refuses before any request", async () => {
      await run("projects", "cancel", "p-1");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Pass --yes to cancel it");
      expect(process.exitCode).toBe(1);
    });

    it("cancel in a terminal asks, and a no changes nothing", async () => {
      setTTY(true);
      confirmFn.mockResolvedValueOnce(false);
      await run("projects", "cancel", "p-1", "-o", "table");
      expect(confirmFn).toHaveBeenCalledOnce();
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Nothing changed.");
    });

    it("cancel with --yes posts the cancelled transition", async () => {
      serve({ "POST /company/projects/p-1/transitions": { ...PROJECT, status: "cancelled" } });
      await run("projects", "cancel", "p-1", "--yes", "--reason", "Out of scope", "-o", "table");
      expect(sent("POST")).toEqual({ target: "cancelled", reason: "Out of scope" });
      expect(stderr()).toContain("is cancelled.");
    });

    it("cancel --dry-run verifies the Project without cancelling", async () => {
      serve({ "GET /company/projects/p-1": PROJECT });
      await run("projects", "cancel", "p-1", "--dry-run");
      expect(calls()).toEqual([["GET", "/company/projects/p-1"]]);
      expect(JSON.parse(stdout())).toEqual({ dry_run: true, action: "company.projects.cancel", target: "p-1" });
    });

    it("delete with --yes archives the Project", async () => {
      serve({ "DELETE /company/projects/p-1": undefined });
      await run("projects", "delete", "p-1", "--yes", "-o", "table");
      expect(calls()).toEqual([["DELETE", "/company/projects/p-1"]]);
      expect(stderr()).toContain("Archived Project p-1.");
    });

    it("delete --dry-run verifies the Project without archiving", async () => {
      serve({ "GET /company/projects/p-1": PROJECT });
      await run("projects", "delete", "p-1", "--dry-run");
      expect(calls()).toEqual([["GET", "/company/projects/p-1"]]);
      expect(JSON.parse(stdout())).toEqual({ dry_run: true, action: "company.projects.delete", target: "p-1" });
    });

    it("delete without --yes and no terminal refuses before any request", async () => {
      await run("projects", "delete", "p-1");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Pass --yes");
      expect(process.exitCode).toBe(1);
    });

    it("delete lists the active Tasks from the structured 409", async () => {
      serve({
        "DELETE /company/projects/p-1": new APIError(
          409,
          JSON.stringify({
            detail: { message: "Cannot archive with active Tasks", tasks: [{ id: "t-1", title: "Clear QSYSOPR backlog" }] },
          }),
        ),
      });
      await run("projects", "delete", "p-1", "--yes");
      expect(stderr()).toContain("Cannot archive with active Tasks. Finish or cancel them first:");
      expect(stderr()).toContain("t-1  Clear QSYSOPR backlog");
      expect(process.exitCode).toBe(1);
    });

    it("restore posts /restore", async () => {
      serve({ "POST /company/projects/p-1/restore": PROJECT });
      await run("projects", "restore", "p-1", "-o", "table");
      expect(stderr()).toContain("Restored Project Quiet the operator queue (p-1).");
    });

    it("a member's write prints the server's missing-scope message and exits 1", async () => {
      serve({ "POST /company/projects/p-1/transitions": MEMBER_403("projects:write") });
      await run("projects", "approve", "p-1");
      expect(stderr()).toContain("Error: Insufficient permissions. Required scope(s): projects:write (403)");
      expect(process.exitCode).toBe(1);
    });
  });

  // ── tasks ─────────────────────────────────────────────────────────────────

  const option = (target: string, allowed = true, reason: string | null = null) => ({
    target,
    allowed,
    reason,
    starts_run: target === "in_progress",
  });

  const TASK = {
    id: "t-1",
    goal_id: PID,
    project_id: "p-1",
    title: "Clear QSYSOPR backlog",
    brief: "Answer or remove the inquiry messages older than a day",
    status: "ready",
    executor_type: "agent",
    executor_id: "ibmi-agent",
    accepted_by: "admin",
    user_id: "devuser",
    session_id: "ts-1",
    job_id: null,
    result: null,
    last_run: null,
    transitions: [{ from: "backlog", target: "ready", reason: "Accepted", created_at: T }],
    created_at: T,
    updated_at: T,
    deleted_at: null,
    allowed_transitions: [
      option("backlog"),
      option("in_progress"),
      option("in_review", false, "Review requires a previous Task attempt"),
      option("done", false, "Completion requires a previous Task attempt"),
      option("cancelled"),
    ],
  };

  const BACKLOG_TASK = {
    ...TASK,
    status: "backlog",
    executor_type: null,
    executor_id: null,
    accepted_by: null,
    transitions: [],
    // agno lists every TASK_TRANSITIONS target of Backlog, plus a start.
    allowed_transitions: [
      option("ready"),
      option("in_progress"),
      option("in_review", false, "Review requires a previous Task attempt"),
      option("done", false, "Completion requires a previous Task attempt"),
      option("cancelled"),
    ],
  };

  describe("tasks", () => {
    it("list sends every filter with paging", async () => {
      serve({
        [`GET /company/tasks?goal_id=${PID}&project_id=p-1&status=in_progress&failed=true&limit=20&page=1`]: {
          data: [TASK],
          meta: META,
        },
      });
      await run(
        "tasks",
        "list",
        "--goal",
        PID,
        "--project",
        "p-1",
        "--status",
        "in_progress",
        "--failed",
        "-o",
        "table",
      );
      expect(stdout()).toMatch(/ID\s+TITLE\s+PROJECT\s+STATUS\s+EXECUTOR\s+LAST RUN/);
      expect(stdout()).toMatch(/t-1\s+Clear QSYSOPR backlog\s+p-1\s+ready\s+agent:ibmi-agent/);
    });

    it("list --no-goal sends has_goal=false with the other filters", async () => {
      serve({
        "GET /company/tasks?has_goal=false&project_id=default&limit=20&page=2": { data: [TASK], meta: META },
      });
      await run("tasks", "list", "--no-goal", "--project", "default", "--page", "2", "-o", "json");
      expect(JSON.parse(stdout())).toEqual({ data: [TASK], meta: META });
    });

    it("list refuses --goal with --no-goal before any request", async () => {
      await run("tasks", "list", "--no-goal", "--goal", PID);
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Error: Pass --goal or --no-goal, not both.");
      expect(process.exitCode).toBe(1);
    });

    it("list shows every column under -o wide", async () => {
      serve({ "GET /company/tasks?limit=20&page=1": { data: [TASK], meta: META } });
      await run("tasks", "list", "-o", "wide");
      expect(stdout()).toMatch(/ARCHIVED\s+UPDATED/);
    });

    it("list emits the {data, meta} envelope under -o json and projects with --json", async () => {
      serve({ "GET /company/tasks?limit=20&page=1": { data: [TASK], meta: META } });
      await run("tasks", "list", "-o", "json");
      expect(JSON.parse(stdout())).toEqual({ data: [TASK], meta: META });
      outSpy.mockClear();
      await run("tasks", "list", "--json", "id,status,executor_id");
      expect(JSON.parse(stdout())).toEqual([{ id: "t-1", status: "ready", executor_id: "ibmi-agent" }]);
    });

    it("get shows the executor, last run, result and the next steps", async () => {
      serve({
        "GET /company/tasks/t-1": {
          ...TASK,
          status: "in_review",
          job_id: "run-1",
          last_run: { status: "COMPLETED", run_id: "run-1", session_id: "ts-1", triggered_at: T, attempt: 1 },
          result: { run_id: "run-1", status: "COMPLETED", content: "Removed 14 inquiry messages." },
          allowed_transitions: [option("backlog"), option("ready"), option("in_progress"), option("done"), option("cancelled")],
        },
      });
      await run("tasks", "get", "t-1", "-o", "table");
      expect(stdout()).toMatch(/Executor:\s+agent:ibmi-agent/);
      expect(stdout()).toMatch(/Last run:\s+COMPLETED · run run-1/);
      expect(stdout()).toMatch(/Result:\s+COMPLETED: Removed 14 inquiry messages\./);
      expect(stdout()).toMatch(/Next steps:\s+backlog, revise, start, complete, cancel/);
    });

    it("get names blocked steps with their reasons, and the cancel-run command for a live run", async () => {
      serve({
        "GET /company/tasks/t-1": {
          ...TASK,
          status: "in_progress",
          job_id: "run-1",
          allowed_transitions: [
            option("ready", false, "Cancel the run with POST /company/runs/run-1/cancel to leave In progress"),
          ],
        },
      });
      await run("tasks", "get", "t-1", "-o", "table");
      expect(stdout()).toMatch(/Blocked:\s+accept \(A run of this Task is live\. Cancel it with `ixora company tasks cancel-run t-1`/);
      expect(stdout()).not.toContain("POST /company/runs");
    });

    it("get passes the Task through under -o json and projects with --json", async () => {
      serve({ "GET /company/tasks/t-1": TASK });
      await run("tasks", "get", "t-1", "--json", "status,executor_id");
      expect(JSON.parse(stdout())).toEqual({ status: "ready", executor_id: "ibmi-agent" });
    });

    it("get without an id and no terminal asks for the id without a request", async () => {
      await run("tasks", "get");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Give a Task ID");
      expect(stderr()).toContain("ixora company tasks list");
      expect(process.exitCode).toBe(1);
    });

    it("get without an id in a terminal picks from the list", async () => {
      setTTY(true);
      serve({ "GET /company/tasks?limit=50": { data: [TASK], meta: META }, "GET /company/tasks/t-1": TASK });
      selectFn.mockResolvedValueOnce("t-1");
      await run("tasks", "get", "-o", "table");
      expect(selectFn).toHaveBeenCalledOnce();
      expect(calls()).toContainEqual(["GET", "/company/tasks/t-1"]);
    });

    it("get points a missing Task at the Task list", async () => {
      serve({ "GET /company/tasks/nope": new APIError(404, '{"detail":"Task not found"}') });
      await run("tasks", "get", "nope");
      expect(stderr()).toContain("Task not found. Run `ixora company tasks list`");
      expect(process.exitCode).toBe(1);
    });

    it("create posts goal_id, project_id, title and brief", async () => {
      serve({ "POST /company/tasks": BACKLOG_TASK });
      await run(
        "tasks",
        "create",
        "--goal",
        PID,
        "--project",
        "p-1",
        "--title",
        "Clear QSYSOPR backlog",
        "--brief",
        "Answer or remove the inquiry messages older than a day",
        "-o",
        "table",
      );
      expect(sent("POST")).toEqual({
        goal_id: PID,
        project_id: "p-1",
        title: "Clear QSYSOPR backlog",
        brief: "Answer or remove the inquiry messages older than a day",
      });
      expect(stderr()).toContain("Created Task Clear QSYSOPR backlog (t-1) in Backlog.");
    });

    it("create without --goal and --project sends neither: the Task goes to the Default Project", async () => {
      serve({ "POST /company/tasks": { ...BACKLOG_TASK, goal_id: null, project_id: "default" } });
      await run("tasks", "create", "--title", "x");
      expect(sent("POST")).toEqual({ title: "x" });
    });

    it("update patches only the given fields; '' clears the brief", async () => {
      serve({ "PATCH /company/tasks/t-1": BACKLOG_TASK });
      await run("tasks", "update", "t-1", "--brief", "", "--project", "p-2");
      expect(sent("PATCH")).toEqual({ brief: null, project_id: "p-2" });
    });

    it("update of an accepted Task's scope names the backlog command", async () => {
      serve({
        "PATCH /company/tasks/t-1": new APIError(409, '{"detail":"Accepted task scope requires a return to Backlog"}'),
      });
      await run("tasks", "update", "t-1", "--brief", "new");
      expect(stderr()).toContain("only its title and Project can change. Move it back with `ixora company tasks backlog t-1`");
      expect(process.exitCode).toBe(1);
    });

    it("update with nothing to change is a user error", async () => {
      await run("tasks", "update", "t-1");
      expect(requestFn).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("accept reads the Task, then posts ready with the executor", async () => {
      serve({ "GET /company/tasks/t-1": BACKLOG_TASK, "POST /company/tasks/t-1/transitions": TASK });
      await run("tasks", "accept", "t-1", "--executor-type", "agent", "--executor-id", "ibmi-agent", "-o", "table");
      expect(calls()).toEqual([
        ["GET", "/company/tasks/t-1"],
        ["POST", "/company/tasks/t-1/transitions"],
      ]);
      expect(sent("POST")).toEqual({
        target: "ready",
        reason: "Accepted",
        executor_type: "agent",
        executor_id: "ibmi-agent",
      });
      expect(stderr()).toContain("Task Clear QSYSOPR backlog (t-1) is ready on agent:ibmi-agent.");
    });

    it("accept without executor flags sends only the target and reason", async () => {
      serve({ "GET /company/tasks/t-1": BACKLOG_TASK, "POST /company/tasks/t-1/transitions": TASK });
      await run("tasks", "accept", "t-1", "--reason", "Worth doing", "-o", "json");
      expect(sent("POST")).toEqual({ target: "ready", reason: "Worth doing" });
    });

    it("accept refuses a lone executor flag before any request", async () => {
      await run("tasks", "accept", "t-1", "--executor-id", "ibmi-agent");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Give --executor-type and --executor-id together");
      expect(process.exitCode).toBe(1);
    });

    it("a move the Task does not allow fails with its reason and next steps, without posting", async () => {
      serve({ "GET /company/tasks/t-1": TASK });
      await run("tasks", "complete", "t-1");
      expect(calls()).toEqual([["GET", "/company/tasks/t-1"]]);
      expect(stderr()).toContain(
        "Error: Cannot complete Task t-1: Completion requires a previous Task attempt. Next steps it allows: backlog, start, cancel.",
      );
      expect(process.exitCode).toBe(1);
    });

    it("a move to a status not in allowed_transitions names the Task's status", async () => {
      serve({ "GET /company/tasks/t-1": BACKLOG_TASK });
      await run("tasks", "backlog", "t-1");
      expect(calls()).toEqual([["GET", "/company/tasks/t-1"]]);
      expect(stderr()).toContain("Cannot backlog Task t-1: it is backlog. Next steps it allows: accept, start, cancel.");
      expect(process.exitCode).toBe(1);
    });

    it("review of a Backlog Task prints agno's reason", async () => {
      serve({ "GET /company/tasks/t-1": BACKLOG_TASK });
      await run("tasks", "review", "t-1");
      expect(calls()).toEqual([["GET", "/company/tasks/t-1"]]);
      expect(stderr()).toContain("Cannot review Task t-1: Review requires a previous Task attempt.");
      expect(process.exitCode).toBe(1);
    });

    it.each([
      ["backlog", BACKLOG_TASK, "accept, start, cancel"],
      ["done", { ...TASK, status: "done", allowed_transitions: [option("backlog"), option("ready"), option("cancelled")] }, "backlog, accept, cancel"],
    ])("revise of a %s Task is refused without posting", async (status, task, steps) => {
      serve({ "GET /company/tasks/t-1": task });
      await run("tasks", "revise", "t-1", "--reason", "Keep the messages from QSECOFR");
      expect(calls()).toEqual([["GET", "/company/tasks/t-1"]]);
      expect(stderr()).toContain(
        `Cannot revise Task t-1: it is ${status}, and revise sends an In review Task back to Ready. Next steps it allows: ${steps}.`,
      );
      expect(process.exitCode).toBe(1);
    });

    it("accept of an In review Task names revise without posting", async () => {
      serve({ "GET /company/tasks/t-1": { ...TASK, status: "in_review", allowed_transitions: [option("ready")] } });
      await run("tasks", "accept", "t-1");
      expect(calls()).toEqual([["GET", "/company/tasks/t-1"]]);
      expect(stderr()).toContain(
        "Task t-1 is in review. Send it back with `ixora company tasks revise t-1 --reason '<feedback>'`.",
      );
      expect(process.exitCode).toBe(1);
    });

    it("accept in a proposed Project names the approve command", async () => {
      serve({
        "GET /company/tasks/t-1": BACKLOG_TASK,
        "POST /company/tasks/t-1/transitions": apiError(409, {
          detail: "Project approval is required before creating Tasks outside Backlog or moving them to Ready",
        }),
      });
      await run("tasks", "accept", "t-1");
      expect(stderr()).toContain(
        "Error: Task t-1's Project is proposed. Approve it first with `ixora company projects approve p-1`.",
      );
      expect(stderr()).not.toContain("API error");
      expect(process.exitCode).toBe(1);
    });

    it("accept with an executor changes the executor of a Ready Task", async () => {
      // agno accepts a Ready Task again only to change its executor, and does not list that move.
      serve({
        "GET /company/tasks/t-1": TASK,
        "POST /company/tasks/t-1/transitions": { ...TASK, executor_type: "team", executor_id: "ibmi-team" },
      });
      await run("tasks", "accept", "t-1", "--executor-type", "team", "--executor-id", "ibmi-team", "-o", "table");
      expect(sent("POST")).toEqual({ target: "ready", reason: "Accepted", executor_type: "team", executor_id: "ibmi-team" });
      expect(stderr()).toContain("Task Clear QSYSOPR backlog (t-1) is ready on team:ibmi-team.");
    });

    it("accept without an executor is refused for a Ready Task before any transition", async () => {
      serve({ "GET /company/tasks/t-1": TASK });
      await run("tasks", "accept", "t-1");
      expect(calls()).toEqual([["GET", "/company/tasks/t-1"]]);
      expect(stderr()).toContain("Cannot accept Task t-1: it is ready.");
      expect(process.exitCode).toBe(1);
    });

    it("a move in a cancelled Project says only cancel applies", async () => {
      serve({
        "GET /company/tasks/t-1": BACKLOG_TASK,
        "POST /company/tasks/t-1/transitions": apiError(409, { detail: "Cannot change Task status in a cancelled Project" }),
      });
      await run("tasks", "accept", "t-1");
      expect(stderr()).toContain("Error: Task t-1's Project is cancelled, so the Task can only be cancelled.");
      expect(process.exitCode).toBe(1);
    });

    it.each([
      ["review", "in_review", "Moved to review"],
      ["complete", "done", "Completed"],
      ["cancel", "cancelled", "Cancelled"],
      ["backlog", "backlog", "Returned to Backlog"],
    ])("%s posts the %s transition", async (verb, target, reason) => {
      serve({
        "GET /company/tasks/t-1": { ...TASK, status: "in_review", allowed_transitions: [option(target)] },
        "POST /company/tasks/t-1/transitions": { ...TASK, status: target },
      });
      await run("tasks", verb, "t-1", "-o", "table");
      expect(sent("POST")).toEqual({ target, reason });
      expect(stderr()).toContain(`(t-1) is ${target}.`);
    });

    it("revise needs --reason, and sends it as the review feedback", async () => {
      await run("tasks", "revise", "t-1");
      expect(requestFn).not.toHaveBeenCalled();
      expect(process.exit).toHaveBeenCalledWith(1);
      serve({
        "GET /company/tasks/t-1": { ...TASK, status: "in_review", allowed_transitions: [option("ready")] },
        "POST /company/tasks/t-1/transitions": TASK,
      });
      await run("tasks", "revise", "t-1", "--reason", "Keep the messages from QSECOFR", "-o", "json");
      expect(sent("POST")).toEqual({ target: "ready", reason: "Keep the messages from QSECOFR" });
    });

    describe("a Task whose run asked a question", () => {
      const QUESTION = "Which library holds the payroll files, ACMEDEV or ACMEPRD?";
      const ASKING = {
        ...TASK,
        status: "in_review",
        job_id: "run-2",
        result: { run_id: "run-2", status: "COMPLETED", content: "I need to know the library.", needs_input: QUESTION },
        waiting_since: T,
        needs_input: {
          kind: "needs_input",
          task_id: "t-1",
          goal_id: PID,
          title: TASK.title,
          attempt: 2,
          question: QUESTION,
          waiting_since: T,
          action: { name: "answer_and_retry", label: "Answer and retry" },
        },
        allowed_transitions: [
          option("backlog"),
          option("ready"),
          option("in_progress", false, "This Task needs input: answer its question, and the next attempt starts with the answer"),
          option("done"),
          option("cancelled"),
        ],
      };

      it("get shows the question, the attempt that asked it, and answer as the next step", async () => {
        serve({ "GET /company/tasks/t-1": ASKING });
        await run("tasks", "get", "t-1", "-o", "table");
        expect(stdout()).toMatch(/Question:\s+Which library holds the payroll files, ACMEDEV or ACMEPRD\? \(attempt 2\)/);
        expect(stdout()).toMatch(/Waiting since:\s+\S/);
        expect(stdout()).toMatch(/Next steps:\s+backlog, answer, complete, cancel/);
      });

      it("list --needs-input sends the filter and marks the Task", async () => {
        serve({ "GET /company/tasks?needs_input=true&limit=20&page=1": { data: [ASKING], meta: META } });
        await run("tasks", "list", "--needs-input", "-o", "table");
        expect(stdout()).toMatch(/t-1\s+Clear QSYSOPR backlog\s+p-1\s+in_review \(needs input\)/);
      });

      it("revise shows the question and the answer command instead of posting", async () => {
        serve({ "GET /company/tasks/t-1": ASKING });
        await run("tasks", "revise", "t-1", "--reason", "Use ACMEDEV");
        expect(calls()).toEqual([["GET", "/company/tasks/t-1"]]);
        expect(stderr()).toContain(`Task t-1's run asked a question: ${QUESTION}`);
        expect(stderr()).toContain("ixora company tasks answer t-1 --answer '<text>'");
        expect(process.exitCode).toBe(1);
      });

      it("answer sends the answer as the reason, with the attempt that asked", async () => {
        serve({
          "GET /company/tasks/t-1": ASKING,
          "POST /company/tasks/t-1/transitions": { ...TASK, status: "ready" },
        });
        await run("tasks", "answer", "t-1", "--answer", "ACMEDEV", "-o", "table");
        expect(sent("POST")).toEqual({ target: "ready", reason: "ACMEDEV", attempt: 2 });
        expect(stderr()).toContain("(t-1) is ready on agent:ibmi-agent.");
      });

      it("answer refuses a Task that asked nothing, and a blank answer, before posting", async () => {
        serve({ "GET /company/tasks/t-1": { ...TASK, status: "in_review", needs_input: null } });
        await run("tasks", "answer", "t-1", "--answer", "ACMEDEV");
        expect(calls()).toEqual([["GET", "/company/tasks/t-1"]]);
        expect(stderr()).toContain("Task t-1 is not waiting for an answer: it is in_review.");
        requestFn.mockClear();
        await run("tasks", "answer", "t-1", "--answer", "  ");
        expect(requestFn).not.toHaveBeenCalled();
        expect(stderr()).toContain("--answer must not be blank");
      });

      it.each([
        "This answers attempt 2 of the Task, which is on attempt 3. Read the Task again.",
        "This Task is no longer waiting for an answer. Read the Task again.",
      ])("answer words a stale read (%s) as a Task that changed", async (detail) => {
        serve({ "GET /company/tasks/t-1": ASKING, "POST /company/tasks/t-1/transitions": new APIError(409, detail) });
        await run("tasks", "answer", "t-1", "--answer", "ACMEDEV");
        expect(stderr()).toContain("Task t-1 changed since it was read. Run `ixora company tasks get t-1`");
        expect(process.exitCode).toBe(1);
      });

      it("start names the answer command when the server refuses with the question", async () => {
        serve({
          "GET /company/tasks/t-1": ASKING,
          "POST /company/tasks/t-1/runs": new APIError(
            409,
            "This Task needs input: answer its question, and the next attempt starts with the answer",
          ),
        });
        await run("tasks", "start", "t-1");
        expect(stderr()).toContain("Task t-1's run asked a question. Read it with `ixora company tasks get t-1`.");
        expect(stderr()).toContain("ixora company tasks answer t-1 --answer '<text>'");
        expect(process.exitCode).toBe(1);
      });
    });

    it("a member cannot accept: the missing scope prints with 403 and exits 1", async () => {
      serve({ "GET /company/tasks/t-1": BACKLOG_TASK, "POST /company/tasks/t-1/transitions": MEMBER_403() });
      await run("tasks", "accept", "t-1");
      expect(stderr()).toContain("Error: Insufficient permissions. Required scope(s): tasks:write (403)");
      expect(process.exitCode).toBe(1);
    });

    it("cancel-run cancels the live run of the Task", async () => {
      serve({
        "GET /company/tasks/t-1": {
          ...TASK,
          status: "in_progress",
          job_id: "run-1",
          last_run: { status: "PAUSED", run_id: "run-1", session_id: "ts-1" },
        },
        "POST /company/runs/run-1/cancel": { status: "cancelled" },
      });
      await run("tasks", "cancel-run", "t-1", "-o", "table");
      expect(calls()).toContainEqual(["POST", "/company/runs/run-1/cancel"]);
      expect(stderr()).toContain("Cancelled run run-1 of Task Clear QSYSOPR backlog.");
    });

    it("cancel-run of a run that ended before the cancel arrived says so", async () => {
      serve({
        "GET /company/tasks/t-1": {
          ...TASK,
          status: "in_progress",
          job_id: "run-1",
          last_run: { status: "RUNNING", run_id: "run-1", session_id: "ts-1" },
        },
        "POST /company/runs/run-1/cancel": new APIError(409, '{"detail":"Company run has already ended"}'),
      });
      await run("tasks", "cancel-run", "t-1");
      expect(stderr()).toContain("Error: Run run-1 of Task t-1 has already ended.");
      expect(stderr()).not.toContain("API error");
      expect(process.exitCode).toBe(1);
    });

    it("cancel-run with no live run is a user error without a cancel", async () => {
      serve({ "GET /company/tasks/t-1": TASK });
      await run("tasks", "cancel-run", "t-1");
      expect(calls()).toEqual([["GET", "/company/tasks/t-1"]]);
      expect(stderr()).toContain("Task t-1 has no live run.");
      expect(process.exitCode).toBe(1);
    });

    it("runs lists the Task session's runs with paging", async () => {
      serve({
        "GET /company/tasks/t-1/runs?limit=20&page=1": {
          data: [{ run_id: "run-1", run_type: "agent", agent_id: "ibmi-agent", status: "COMPLETED", created_at: T }],
          meta: META,
        },
      });
      await run("tasks", "runs", "t-1", "-o", "table");
      expect(stdout()).toMatch(/run-1\s+agent\s+ibmi-agent\s+COMPLETED/);
    });

    it("delete with --yes archives the Task; without it and no terminal it refuses", async () => {
      serve({ "GET /company/tasks/t-1": TASK, "DELETE /company/tasks/t-1": undefined });
      await run("tasks", "delete", "t-1");
      expect(calls()).toEqual([["GET", "/company/tasks/t-1"]]);
      expect(stderr()).toContain("Pass --yes");
      expect(process.exitCode).toBe(1);
      requestFn.mockClear();
      process.exitCode = 0;
      await run("tasks", "delete", "t-1", "--yes", "-o", "table");
      expect(calls()).toEqual([
        ["GET", "/company/tasks/t-1"],
        ["DELETE", "/company/tasks/t-1"],
      ]);
      expect(stderr()).toContain("Archived Task t-1.");
    });

    it.each(["--yes", "--dry-run"])("delete %s refuses a Task whose run is live, without archiving", async (flag) => {
      serve({
        "GET /company/tasks/t-1": {
          ...TASK,
          status: "in_progress",
          job_id: "run-1",
          last_run: { status: "RUNNING", run_id: "run-1", session_id: "ts-1" },
        },
      });
      await run("tasks", "delete", "t-1", flag);
      expect(calls()).toEqual([["GET", "/company/tasks/t-1"]]);
      expect(stderr()).toContain("Task t-1 has a live run. Cancel it first with `ixora company tasks cancel-run t-1`.");
      expect(process.exitCode).toBe(1);
    });

    it("delete --dry-run verifies the Task without archiving", async () => {
      serve({ "GET /company/tasks/t-1": TASK });
      await run("tasks", "delete", "t-1", "--dry-run");
      expect(calls()).toEqual([["GET", "/company/tasks/t-1"]]);
      expect(JSON.parse(stdout())).toEqual({ dry_run: true, action: "company.tasks.delete", target: "t-1" });
    });

    it("restore says so when the Task is not archived", async () => {
      serve({ "POST /company/tasks/t-1/restore": new APIError(409, '{"detail":"Task is not archived"}') });
      await run("tasks", "restore", "t-1");
      expect(stderr()).toContain("Error: Task is not archived.");
      expect(process.exitCode).toBe(1);
    });
  });

  // ── tasks context ─────────────────────────────────────────────────────────

  describe("tasks context", () => {
    const WIKI_ENTRY = { id: "e-1", kind: "wiki", ref: "wiki/priorities.md", added_by: "devuser", added_at: T };
    const TASK_ENTRY = { id: "e-2", kind: "task", ref: "t-0", added_by: "devuser", added_at: T };
    const WITH_CONTEXT = { ...BACKLOG_TASK, context: [WIKI_ENTRY] };

    it("tasks get shows the attached context", async () => {
      serve({ "GET /company/tasks/t-1": WITH_CONTEXT });
      await run("tasks", "get", "t-1", "-o", "table");
      expect(stdout()).toMatch(/Context:\s+e-1  wiki  wiki\/priorities\.md/);
    });

    it("list prints one row per entry, and the stored entries as JSON", async () => {
      serve({ "GET /company/tasks/t-1": WITH_CONTEXT });
      await run("tasks", "context", "list", "t-1", "-o", "table");
      expect(stdout()).toMatch(/ENTRY ID\s+KIND\s+REFERENCE\s+ADDED BY/);
      expect(stdout()).toMatch(/e-1\s+wiki\s+wiki\/priorities\.md\s+devuser/);

      outSpy.mockClear();
      await run("tasks", "context", "list", "t-1", "-o", "json");
      expect(JSON.parse(stdout()).data).toEqual([WIKI_ENTRY]);
    });

    it.each([
      [["--wiki", "wiki/priorities.md"], { kind: "wiki", ref: "wiki/priorities.md" }],
      [["--goal-page", `goals/${PID}/status.md`], { kind: "goal", ref: `goals/${PID}/status.md` }],
      [["--task", "t-0"], { kind: "task", ref: "t-0" }],
      [["--task-file", "tasks/t-0/report.md"], { kind: "file", ref: "tasks/t-0/report.md" }],
    ])("add %j sends one ContextRef", async (flags, body) => {
      serve({
        "GET /company/tasks/t-1": WITH_CONTEXT,
        "POST /company/tasks/t-1/context": { ...WITH_CONTEXT, context: [WIKI_ENTRY, { ...TASK_ENTRY, ...body }] },
      });
      await run("tasks", "context", "add", "t-1", ...flags, "-o", "table");
      expect(sent("POST")).toEqual(body);
      expect(stderr()).toContain(`Success: Attached ${body.kind} ${body.ref} to Task Clear QSYSOPR backlog (t-1) as entry e-2.`);
      expect(process.exitCode).toBe(0);
    });

    it("add refuses no reference, two references and a blank one before calling the server", async () => {
      await run("tasks", "context", "add", "t-1");
      expect(stderr()).toContain("Name what to attach: pass one of --wiki, --goal-page, --task or --task-file.");
      errSpy.mockClear();
      await run("tasks", "context", "add", "t-1", "--wiki", "wiki/a.md", "--task", "t-0");
      expect(stderr()).toContain("Attach one reference per command: pass only one of --wiki, --task.");
      errSpy.mockClear();
      await run("tasks", "context", "add", "t-1", "--task", " ");
      expect(stderr()).toContain("--task must not be blank.");
      expect(requestFn).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("add of a reference the Task already holds reports no change", async () => {
      serve({ "GET /company/tasks/t-1": WITH_CONTEXT, "POST /company/tasks/t-1/context": WITH_CONTEXT });
      await run("tasks", "context", "add", "t-1", "--wiki", "priorities.md", "-o", "table");
      expect(stderr()).toContain("Task t-1 already holds this reference. Nothing changed.");
      expect(stderr()).not.toContain("Success");
    });

    it("remove deletes the entry by id", async () => {
      serve({ "DELETE /company/tasks/t-1/context/e-1": { ...WITH_CONTEXT, context: [] } });
      await run("tasks", "context", "remove", "t-1", "e-1", "-o", "table");
      expect(calls()).toEqual([["DELETE", "/company/tasks/t-1/context/e-1"]]);
      expect(stderr()).toContain("Success: Removed context entry e-1 from Task Clear QSYSOPR backlog (t-1).");
    });

    it.each([
      [
        "an entry the Task does not hold",
        new APIError(404, '{"detail":"Context entry e-9 not found on this Task"}'),
        "Task t-1 has no context entry e-9. Run `ixora company tasks context list t-1` to see its entries.",
      ],
      [
        "a done Task",
        new APIError(409, '{"detail":"The context of a done Task cannot change"}'),
        "Task t-1 is done, so its context cannot change.",
      ],
      [
        "a caller who does not own the Task",
        new APIError(403, '{"detail":"Only this Task\'s owner or an admin may change it."}'),
        "Only Task t-1's owner or an admin may change its context.",
      ],
    ])("remove on %s says so", async (_what, error, message) => {
      serve({ "DELETE /company/tasks/t-1/context/e-9": error });
      await run("tasks", "context", "remove", "t-1", "e-9");
      expect(stderr()).toContain(`Error: ${message}`);
      expect(process.exitCode).toBe(1);
    });

    it.each([
      [
        new APIError(404, '{"detail":"Task not found: t-9"}'),
        ["--task", "t-9"],
        "Task t-9 does not exist, so it cannot be attached. Run `ixora company tasks list` to see available IDs.",
      ],
      [
        new APIError(404, '{"detail":"Task not found: tasks/t-9/report.md"}'),
        ["--task-file", "tasks/t-9/report.md"],
        "tasks/t-9/report.md is not in the folder of an existing Task, so it cannot be attached. Run `ixora company tasks list` to see available IDs.",
      ],
      [
        new APIError(422, '{"detail":"wiki/missing.md does not exist. Attach a file that exists."}'),
        ["--wiki", "missing.md"],
        "wiki/missing.md does not exist. Attach a file that exists.",
      ],
    ])("add names an unreadable reference: %s", async (error, flags, message) => {
      serve({ "GET /company/tasks/t-1": WITH_CONTEXT, "POST /company/tasks/t-1/context": error });
      await run("tasks", "context", "add", "t-1", ...flags);
      expect(stderr()).toContain(`Error: ${message}`);
      expect(process.exitCode).toBe(1);
    });
  });

  // ── tasks start ───────────────────────────────────────────────────────────

  describe("tasks start", () => {
    const STARTED = { run_id: "run-1", session_id: "ts-1", status: "PENDING" };
    const running = (runStatus: string, extra: Record<string, unknown> = {}) => ({
      ...TASK,
      status: "in_progress",
      job_id: "run-1",
      last_run: { status: runStatus, run_id: "run-1", session_id: "ts-1", triggered_at: T, attempt: 1 },
      ...extra,
    });

    /** The first GET is the read before the start; later GETs are the polls. */
    function serveStart(reads: unknown[], start: unknown = STARTED, extra: Record<string, unknown> = {}): void {
      let read = 0;
      requestFn.mockImplementation(async (method: string, path: string) => {
        const key = `${method} ${path}`;
        let answer: unknown;
        if (key === "GET /company/tasks/t-1") answer = reads[Math.min(read++, reads.length - 1)];
        else if (key === "POST /company/tasks/t-1/runs") answer = start;
        else if (key in extra) answer = extra[key];
        else throw new Error(`unrouted ${key}`);
        if (answer instanceof Error) throw answer;
        return answer;
      });
    }

    let delays: number[];
    beforeEach(() => {
      delays = [];
      const realSetTimeout = globalThis.setTimeout;
      // The poll waits 3 s between reads; tests do not.
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        if (ms === 3000) {
          delays.push(ms);
          fn();
          return { unref() {} } as never;
        }
        // Node's own timers (undici's parser timeout) pass arguments through.
        return realSetTimeout(fn, ms, ...args);
      }) as never);
    });

    it("starts the run, polls the Task and exits 0 once it is in review", async () => {
      serveStart([
        TASK,
        running("PENDING"),
        running("RUNNING"),
        running("COMPLETED", {
          status: "in_review",
          result: { run_id: "run-1", status: "COMPLETED", content: "Removed 14 inquiry messages." },
        }),
      ]);
      await run("tasks", "start", "t-1", "-o", "table");
      expect(sent("POST")).toEqual({});
      expect(delays).toEqual([3000, 3000]);
      expect(stdout()).toMatch(/Status:\s+in_review/);
      expect(stdout()).toMatch(/Result:\s+COMPLETED: Removed 14 inquiry messages\./);
      expect(stderr()).toContain("[poll] task=in_progress  run=PENDING");
      expect(stderr()).toContain("Success: Task Clear QSYSOPR backlog run completed; the Task is in_review.");
      expect(process.exitCode).toBe(0);
    });

    it("exits 0 when the completed run moves the Task to Done", async () => {
      serveStart([TASK, running("COMPLETED", { status: "done" })]);
      await run("tasks", "start", "t-1", "-o", "table");
      expect(stderr()).toContain("Success: Task Clear QSYSOPR backlog run completed; the Task is done.");
      expect(process.exitCode).toBe(0);
    });

    it("exits 0 when the run completed and a reviewer sent the Task back within a poll", async () => {
      serveStart([TASK, running("COMPLETED", { status: "ready" })]);
      await run("tasks", "start", "t-1", "-o", "table");
      expect(stderr()).toContain("Success: Task Clear QSYSOPR backlog run completed; the Task is ready.");
      expect(stderr()).not.toContain("Error:");
      expect(process.exitCode).toBe(0);
    });

    it("exits 1 when a later run replaced this one, instead of polling forever", async () => {
      serveStart([
        TASK,
        running("ERROR", { last_run: { status: "ERROR", run_id: "run-2", session_id: "ts-1", attempt: 2 } }),
      ]);
      await run("tasks", "start", "t-1", "-o", "table");
      expect(delays).toEqual([]);
      expect(stderr()).toContain(
        "Error: Run run-1 is no longer Task Clear QSYSOPR backlog's last run: run run-2 started after it. See both with `ixora company tasks runs t-1`.",
      );
      expect(process.exitCode).toBe(1);
    });

    it("exits 1 when the run is cancelled", async () => {
      serveStart([TASK, running("CANCELLED")]);
      await run("tasks", "start", "t-1", "-o", "table");
      expect(stderr()).toContain("Error: Task Clear QSYSOPR backlog run was cancelled.");
      expect(process.exitCode).toBe(1);
    });

    it("says the run keeps going when a poll fails, with the system exit code", async () => {
      serveStart([TASK, new Error("fetch failed")]);
      await run("tasks", "start", "t-1", "-o", "table");
      expect(stderr()).toContain("Error: Stopped waiting for run run-1: Cannot connect");
      expect(stderr()).toContain("The run keeps going on the server; follow it with `ixora company tasks get t-1`.");
      expect(process.exitCode).toBe(2);
    });

    it("exits 2 when the start answers 503", async () => {
      serveStart([TASK], apiError(503, { detail: "Company requires a database" }));
      await run("tasks", "start", "t-1");
      expect(stderr()).toContain("Company requires a database");
      expect(process.exitCode).toBe(2);
    });

    it("words the earlier run still being released without naming cancel-run", async () => {
      serveStart([TASK], apiError(409, { detail: "The previous Task run is still active" }));
      await run("tasks", "start", "t-1");
      expect(stderr()).toContain(
        "Error: Task t-1's earlier run is still being released from the queue. Start it again in a few seconds; `ixora company tasks get t-1` shows its last run.",
      );
      expect(stderr()).not.toContain("cancel-run");
      expect(process.exitCode).toBe(1);
    });

    it("keeps polling while the completed run's result is not yet saved", async () => {
      serveStart([TASK, running("COMPLETED"), running("COMPLETED", { status: "in_review" })]);
      await run("tasks", "start", "t-1", "-o", "json");
      expect(delays).toEqual([3000]);
      expect(JSON.parse(stdout()).status).toBe("in_review");
      expect(process.exitCode).toBe(0);
    });

    it("names the executor of a Backlog Task in the start body", async () => {
      serveStart([BACKLOG_TASK, running("COMPLETED", { status: "in_review" })]);
      await run("tasks", "start", "t-1", "--executor-type", "team", "--executor-id", "ops-team", "-o", "json");
      expect(sent("POST")).toEqual({ executor_type: "team", executor_id: "ops-team" });
      expect(process.exitCode).toBe(0);
    });

    it("exits 1 with the run's error when the run fails", async () => {
      serveStart([TASK, running("ERROR", { last_run: { status: "ERROR", run_id: "run-1", error: "All connection attempts failed" } })]);
      await run("tasks", "start", "t-1", "-o", "table");
      expect(stderr()).toContain("Error: Task Clear QSYSOPR backlog run failed: All connection attempts failed.");
      expect(stderr()).not.toContain("Success");
      expect(process.exitCode).toBe(1);
    });

    it("exits 1 with the run's error when the failed run left the Task In review", async () => {
      // agno 3.3 moves the Task to In review when a run ends, whatever its outcome.
      serveStart([
        TASK,
        { ...TASK, status: "in_review", job_id: "run-1", last_run: { status: "ERROR", run_id: "run-1", error: "All connection attempts failed" } },
      ]);
      await run("tasks", "start", "t-1", "-o", "table");
      expect(stderr()).toContain("Error: Task Clear QSYSOPR backlog run failed: All connection attempts failed.");
      expect(stderr()).not.toContain("Success");
      expect(process.exitCode).toBe(1);
    });

    it("exits 1 when someone moves the Task while its run is queued", async () => {
      // agno withdraws the queued run and reports it as the cancelled last run.
      serveStart([
        TASK,
        {
          ...BACKLOG_TASK,
          job_id: "run-1",
          last_run: { status: "CANCELLED", run_id: "run-1", session_id: "ts-1", triggered_at: T, attempt: 1 },
        },
      ]);
      await run("tasks", "start", "t-1", "-o", "table");
      expect(stderr()).toContain("Error: Task Clear QSYSOPR backlog run was cancelled.");
      expect(process.exitCode).toBe(1);
    });

    it("refuses an executor for a Task that is not in Backlog, saying when the executor is chosen", async () => {
      serveStart(
        [TASK],
        new APIError(409, '{"detail":"Only a Backlog Task takes an executor when its run starts"}'),
      );
      await run("tasks", "start", "t-1", "--executor-type", "agent", "--executor-id", "other-agent");
      expect(stderr()).toContain(
        "Error: The executor is chosen when a Backlog Task is accepted or starts, and Task t-1 is ready on agent:ibmi-agent.",
      );
      expect(stderr()).toContain("`ixora company tasks start t-1` without --executor-type and --executor-id");
      expect(stderr()).toContain("`ixora company tasks backlog t-1`");
      expect(process.exitCode).toBe(1);
    });

    it("prints a run guard's refusal as the server words it", async () => {
      const refusal = apiError(409, {
        detail: "Agent order-holds was applied before its sources were stored with the version. Apply its manifest again.",
        error_id: "agent_needs_apply",
      });
      serveStart([TASK], refusal);
      await run("tasks", "start", "t-1");
      expect(stderr()).toContain(
        "Error: Agent order-holds was applied before its sources were stored with the version. Apply its manifest again.",
      );
      expect(process.exitCode).toBe(1);
    });

    it("names the accept command for a Backlog Task started without an executor", async () => {
      serveStart([BACKLOG_TASK], new APIError(409, '{"detail":"Only accepted work can be started"}'));
      await run("tasks", "start", "t-1");
      expect(stderr()).toContain("Task t-1 is in Backlog. Accept it first with `ixora company tasks accept t-1`");
      expect(process.exitCode).toBe(1);
    });

    it("names the approve command when the Task's Project is proposed", async () => {
      serveStart([TASK], new APIError(409, '{"detail":"Approve the Project before starting Task work"}'));
      await run("tasks", "start", "t-1");
      expect(stderr()).toContain("Approve it first with `ixora company projects approve p-1`.");
      expect(process.exitCode).toBe(1);
    });

    it("a member cannot start a Task: the missing scope prints with 403 and exits 1", async () => {
      serveStart([TASK], MEMBER_403());
      await run("tasks", "start", "t-1");
      expect(stderr()).toContain("Error: Insufficient permissions. Required scope(s): tasks:write (403)");
      expect(process.exitCode).toBe(1);
    });

    const PENDING_CALL = {
      tool_call_id: "tc-1",
      tool_name: "end_job",
      tool_args: { job: "123456/QUSER/NIGHTLY" },
      requires_confirmation: true,
      confirmed: null,
    };

    it("exits 4 when the run pauses for approval, with the pending calls and the continue command", async () => {
      serveStart([TASK, running("PAUSED")], STARTED, {
        "GET /agents/ibmi-agent/runs/run-1?session_id=ts-1": {
          run_id: "run-1",
          session_id: "ts-1",
          status: "PAUSED",
          tools: [PENDING_CALL],
        },
      });
      await run("tasks", "start", "t-1", "-o", "table");
      expect(stdout()).toMatch(/Last run:\s+PAUSED/);
      expect(stderr()).toContain("Task Clear QSYSOPR backlog run is waiting for approval.");
      expect(stderr()).toContain("end_job");
      expect(stderr()).toContain("ixora agents continue run-1 --confirm");
      expect(stderr()).not.toContain("Error:");
      expect(process.exitCode).toBe(4);
      const { readBackgroundRun } = await import("../../src/lib/agentos-background-runs.js");
      expect(readBackgroundRun("run-1")).toMatchObject({
        resource_type: "agent",
        resource_id: "ibmi-agent",
        session_id: "ts-1",
        status: "PAUSED",
      });
    });

    it("exits 4 when the run pauses even if the executor run cannot be read", async () => {
      serveStart([TASK, running("PAUSED")], STARTED, {
        "GET /agents/ibmi-agent/runs/run-1?session_id=ts-1": MEMBER_403("agents:read"),
      });
      await run("tasks", "start", "t-1", "-o", "table");
      expect(stderr()).toContain("Task Clear QSYSOPR backlog run is waiting for approval.");
      expect(stderr()).toContain("Could not read the paused run run-1: Insufficient permissions");
      expect(stderr()).not.toContain("tasks list");
      expect(process.exitCode).toBe(4);
    });

    it("--no-wait in a table names the run's status", async () => {
      serveStart([TASK], { ...STARTED, status: "RUNNING" });
      await run("tasks", "start", "t-1", "--no-wait", "-o", "table");
      expect(stderr()).toContain(
        "Task Clear QSYSOPR backlog run run-1 is RUNNING. Follow it with `ixora company tasks get t-1`.",
      );
      expect(process.exitCode).toBe(0);
    });

    it("--no-wait prints the queued run and does not poll", async () => {
      serveStart([TASK]);
      await run("tasks", "start", "t-1", "--no-wait", "-o", "json");
      expect(JSON.parse(stdout())).toEqual(STARTED);
      expect(calls()).toEqual([
        ["GET", "/company/tasks/t-1"],
        ["POST", "/company/tasks/t-1/runs"],
      ]);
      expect(process.exitCode).toBe(0);
    });

    it("--dry-run verifies the Task and emits the plan without starting it", async () => {
      serveStart([BACKLOG_TASK]);
      await run("tasks", "start", "t-1", "--executor-type", "agent", "--executor-id", "ibmi-agent", "--dry-run");
      expect(calls()).toEqual([["GET", "/company/tasks/t-1"]]);
      expect(JSON.parse(stdout())).toEqual({
        dry_run: true,
        action: "company.tasks.start",
        target: "t-1",
        payload: { executor_type: "agent", executor_id: "ibmi-agent" },
      });
    });
  });

  // ── files ─────────────────────────────────────────────────────────────────

  describe("Task files", () => {
    const FILE = { path: "reports/summary.md", size_bytes: 120, version: 2, updated_at: T };

    it("tasks files lists the Task's folder with paging", async () => {
      serve({ "GET /company/tasks/t-1/files?limit=50&page=2": { data: [FILE], meta: META } });
      await run("tasks", "files", "t-1", "--limit", "50", "--page", "2", "-o", "table");
      expect(stdout()).toMatch(/reports\/summary\.md\s+120\s+2/);
    });

    it("tasks file follows next_offset to the end and keeps slashes in the path", async () => {
      serve({
        "GET /company/tasks/t-1/files/reports/my%20summary.md?offset=0": {
          content: "part one ",
          metadata: FILE,
          next_offset: 9,
        },
        "GET /company/tasks/t-1/files/reports/my%20summary.md?offset=9": {
          content: "part two",
          metadata: FILE,
          next_offset: null,
        },
      });
      await run("tasks", "file", "t-1", "reports/my summary.md", "-o", "table");
      expect(stdout()).toBe("part one part two\n");
    });

    it("tasks file --offset reads one part and says where the next starts", async () => {
      serve({
        "GET /company/tasks/t-1/files/a.md?offset=40000": { content: "x", metadata: FILE, next_offset: 80000 },
      });
      await run("tasks", "file", "t-1", "a.md", "--offset", "40000", "-o", "table");
      expect(stdout()).toBe("x\n");
      expect(stderr()).toContain("--offset 80000");
    });

    it("tasks file -o json prints the whole content with the metadata", async () => {
      serve({ "GET /company/tasks/t-1/files/a.md?offset=0": { content: "hi", metadata: FILE, next_offset: null } });
      await run("tasks", "file", "t-1", "a.md", "-o", "json");
      expect(JSON.parse(stdout())).toEqual({ content: "hi", metadata: FILE, next_offset: null });
    });

    it("a missing file names the Task's file list", async () => {
      serve({ "GET /company/tasks/t-1/files/nope.md?offset=0": new APIError(404, "File not found") });
      await run("tasks", "file", "t-1", "nope.md");
      expect(stderr()).toContain("File not found. Run `ixora company tasks files t-1` to see the files.");
      expect(process.exitCode).toBe(1);
    });

    it("tasks file without an id or path in a terminal picks the Task, then the file", async () => {
      setTTY(true);
      serve({
        "GET /company/tasks?limit=50": { data: [TASK], meta: META },
        "GET /company/tasks/t-1/files?limit=50": { data: [FILE], meta: META },
        "GET /company/tasks/t-1/files/reports/summary.md?offset=0": { content: "ok", metadata: FILE, next_offset: null },
      });
      selectFn.mockResolvedValueOnce("t-1").mockResolvedValueOnce("reports/summary.md");
      await run("tasks", "file", "-o", "table");
      expect(selectFn).toHaveBeenCalledTimes(2);
      expect(stdout()).toBe("ok\n");
    });

    it("tasks files without an id in a terminal picks the Task", async () => {
      setTTY(true);
      serve({
        "GET /company/tasks?limit=50": { data: [TASK], meta: META },
        "GET /company/tasks/t-1/files?limit=20&page=1": { data: [FILE], meta: META },
      });
      selectFn.mockResolvedValueOnce("t-1");
      await run("tasks", "files", "-o", "table");
      expect(stdout()).toContain("reports/summary.md");
    });

    it("a server without the routes says it needs agno 3.2.1", async () => {
      serve({ "GET /company/tasks/t-1/files?limit=20&page=1": new APIError(404, "Not Found") });
      await run("tasks", "files", "t-1");
      expect(stderr()).toContain("does not serve Company files: its AgentOS needs agno 3.2.1 or later");
      expect(process.exitCode).toBe(1);
    });
  });
  // ── attention ─────────────────────────────────────────────────────────────

  describe("attention", () => {
    const ITEM = {
      kind: "needs_input",
      record_type: "task",
      record_id: "t-1",
      title: "Clear QSYSOPR backlog",
      project_id: "p-1",
      goal_id: PID,
      question: "Which library holds the payroll files?",
      reason: "I need to know the library.",
      created_by: { type: "routine", id: "r-1" },
      sources: [],
      waiting_on_user_id: "alice",
      waiting_since: T,
      actions: [{ name: "open", label: "Open Task" }, { name: "answer", label: "Answer and return to Ready", attempt: 2 }],
    };
    const COUNTS = {
      total_count: 3,
      by_kind: { project_proposed: 0, proposed: 1, needs_input: 1, in_review: 1, failed: 0 },
    };

    it("list sends every filter with paging and shows the question", async () => {
      serve({
        [`GET /company/attention/items?view=me&kind=needs_input&goal_id=${PID}&creator_type=routine&creator_id=r-1&limit=20&page=1`]:
          { data: [ITEM], meta: META },
      });
      await run(
        "attention",
        "list",
        "--view",
        "me",
        "--kind",
        "needs_input",
        "--goal",
        PID,
        "--creator-type",
        "routine",
        "--creator-id",
        "r-1",
        "-o",
        "table",
      );
      expect(stdout()).toMatch(/needs_input\s+t-1\s+Clear QSYSOPR backlog/);
      expect(stdout()).toContain("routine:r-1");
      expect(stdout()).toContain("alice");
      expect(stdout()).toContain("Which library holds the payroll files?");
    });

    it("list emits the {data, meta} envelope under -o json", async () => {
      serve({ "GET /company/attention/items?limit=20&page=1": { data: [ITEM], meta: META } });
      await run("attention", "list", "-o", "json");
      expect(JSON.parse(stdout())).toEqual({ data: [ITEM], meta: META });
    });

    it("counts sends the same filters and shows each kind", async () => {
      serve({ "GET /company/attention/counts?view=shared&creator_type=user&creator_id=alice": COUNTS });
      await run("attention", "counts", "--view", "shared", "--creator-type", "user", "--creator-id", "alice", "-o", "table");
      expect(stdout()).toMatch(/Total:\s+3/);
      expect(stdout()).toMatch(/needs_input:\s+1/);
      expect(stdout()).toMatch(/failed:\s+0/);
    });

    it("counts passes the payload through under -o json", async () => {
      serve({ "GET /company/attention/counts": COUNTS });
      await run("attention", "counts", "-o", "json");
      expect(JSON.parse(stdout())).toEqual(COUNTS);
    });

    it("refuses an unknown --view or --kind before any request", async () => {
      await run("attention", "list", "--view", "mine");
      await run("attention", "counts", "--kind", "blocked");
      expect(requestFn).not.toHaveBeenCalled();
      expect(process.exit).toHaveBeenCalledWith(1);
    });
  });

  // ── findings ──────────────────────────────────────────────────────────────

  describe("findings", () => {
    const FINDING = {
      id: "f-1",
      goal_id: PID,
      routine_id: "r-1",
      agent_id: "shop-watch",
      run_id: "run-1",
      key: "cancel-spike",
      title: "Cancellations rose to 31 percent",
      finding: "31 percent of today's orders were cancelled.",
      why_it_matters: "The Goal keeps cancellations under 10 percent.",
      uncertainty: null,
      recommendation: "Check the payment provider.",
      evidence: [{ source_id: "agent:shop-watch/cancel_rate", link: null, content_hash: "h" }],
      created_at: T,
      acknowledged_at: null,
    };

    it("list reads a Goal's pending Findings and shows who reported them", async () => {
      serve({ [`GET /company/goals/${PID}/findings?acknowledged=false&limit=20&page=1`]: { data: [FINDING], meta: META } });
      await run("findings", "list", "--goal", PID, "--pending", "-o", "table");
      expect(stdout()).toMatch(/f-1\s+Cancellations rose to 31 percent/);
      expect(stdout()).toContain("agent:shop-watch");
    });

    it("list reads company-wide or one Routine's Findings", async () => {
      serve({ "GET /company/findings?routine_id=r-1&limit=20&page=1": { data: [FINDING], meta: META } });
      await run("findings", "list", "--routine", "r-1", "-o", "json");
      expect(JSON.parse(stdout())).toEqual({ data: [FINDING], meta: META });
    });

    it("get shows the finding and its evidence", async () => {
      serve({ "GET /company/findings/f-1": FINDING });
      await run("findings", "get", "f-1", "-o", "table");
      expect(stdout()).toContain("Why it matters");
      expect(stdout()).toContain("agent:shop-watch/cancel_rate");
      expect(stdout()).toContain("Check the payment provider.");
    });

    it("ack acknowledges one Finding or a Goal's", async () => {
      serve({
        "POST /company/findings/f-1/acknowledge": { ...FINDING, acknowledged_at: T },
        [`POST /company/goals/${PID}/findings/acknowledge`]: { acknowledged: 2 },
      });
      await run("findings", "ack", "f-1", "-o", "table");
      expect(stderr() + stdout()).toContain("Acknowledged Finding Cancellations rose to 31 percent");
      await run("findings", "ack", "--goal", PID, "-o", "table");
      expect(stderr() + stdout()).toContain("Acknowledged 2 Finding(s).");
    });

    it("ack needs exactly one of an ID, --goal or --all", async () => {
      await run("findings", "ack");
      await run("findings", "ack", "f-1", "--all");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Error: Pass a Finding ID, --goal <id> or --all.");
      expect(process.exitCode).toBe(1);
    });
  });
});
