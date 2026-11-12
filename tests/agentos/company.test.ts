import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `ixora company` drives agno's Company OS routes (`/company/*`) through
// client.request. Every subcommand must send the documented method, path and
// body; the destructive verbs (products delete, sources remove, routines
// archive) need --yes or a terminal to confirm in and honour --dry-run;
// `apply` validates the file client-side, and --dry-run never calls the server.

const requestFn = vi.fn();
const confirmFn = vi.fn();
const selectFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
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

const { APIError } = await import("@worksofadam/agentos-sdk");
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");

const BASE = ["--url", "http://test"];
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const META = { page: 1, limit: 20, total_pages: 1, total_count: 1, search_time_ms: 0 };
const T = 1_789_640_525;
const PID = "8d1c1f7e-5b1a-4f7e-9a51-0c6f2f8f2a11";

const PRODUCT = {
  id: PID,
  name: "Payroll",
  purpose: "Keep ACMEDEV payroll jobs healthy",
  user_id: "devuser",
  metadata: { archive_window_days: 14, routine_ids: ["r-1"] },
  created_at: T,
  updated_at: T,
  deleted_at: null,
  counts: {
    projects: 2,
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
  cron_expr: "0 2 * * *",
  timezone: "UTC",
  timeout_seconds: 3600,
  enabled: true,
  next_run_at: T + 3600,
  managed_by: "company",
  target_type: "agent",
  target_id: "miniagent",
  payload: { message: "Operate only…", metadata: { product_id: PID, template: "refresh", auto_accept: false } },
  schedule_type: "scheduled",
  last_run: null,
  deleted_at: null,
  created_at: T,
  updated_at: T,
};

const SOURCE = {
  id: "s-1",
  product_id: PID,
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

  // ── products ──────────────────────────────────────────────────────────────

  describe("products", () => {
    it("list sends paging, sort and include_deleted as query parameters", async () => {
      serve({
        "GET /company/products?limit=5&page=2&include_deleted=true&sort_by=updated_at&sort_order=asc": {
          data: [PRODUCT],
          meta: META,
        },
      });
      await run(
        "products",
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
      // open tasks: backlog 1 + ready 2 + in_review 1
      expect(stdout()).toMatch(/Payroll\s+2\s+4\s+1/);
    });

    it("list emits the {data, meta} envelope under -o json", async () => {
      serve({ "GET /company/products?limit=20&page=1": { data: [PRODUCT], meta: META } });
      await run("products", "list", "-o", "json");
      expect(JSON.parse(stdout())).toEqual({ data: [PRODUCT], meta: META });
    });

    it("rejects a bad --limit before any request", async () => {
      await run("products", "list", "--limit", "0");
      expect(requestFn).not.toHaveBeenCalled();
      expect(process.exit).toHaveBeenCalledWith(1);
    });

    it("get reads one Product", async () => {
      serve({ [`GET /company/products/${PID}?include_deleted=true`]: PRODUCT });
      await run("products", "get", PID, "--include-deleted", "-o", "table");
      expect(stdout()).toMatch(/Tasks:\s+backlog 1 · ready 2 · in_progress 0 · in_review 1 · done 5 · cancelled 0/);
      expect(stdout()).toMatch(/Routines:\s+r-1/);
    });

    it("get without an id and no terminal asks for the id without a request", async () => {
      await run("products", "get");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Give a Product ID");
      expect(stderr()).toContain("ixora company products list");
      expect(process.exitCode).toBe(1);
    });

    it("get without an id in a terminal picks from the list", async () => {
      setTTY(true);
      serve({
        "GET /company/products?limit=50": { data: [PRODUCT], meta: META },
        [`GET /company/products/${PID}`]: PRODUCT,
      });
      selectFn.mockResolvedValueOnce(PID);
      await run("products", "get", "-o", "table");
      expect(selectFn).toHaveBeenCalledOnce();
      expect(calls()).toContainEqual(["GET", `/company/products/${PID}`]);
    });

    it("get prints the server's 404 detail with the list hint", async () => {
      serve({ "GET /company/products/nope": new APIError(404, '{"detail":"Product not found"}') });
      await run("products", "get", "nope");
      expect(stderr()).toContain("Product not found. Run `ixora company products list`");
      expect(process.exitCode).toBe(1);
    });

    it("create posts name, purpose and metadata", async () => {
      serve({ "POST /company/products": PRODUCT });
      await run(
        "products",
        "create",
        "--name",
        "Payroll",
        "--purpose",
        "Keep payroll healthy",
        "--metadata",
        '{"archive_window_days": 30}',
        "-o",
        "table",
      );
      expect(sent("POST")).toEqual({
        name: "Payroll",
        purpose: "Keep payroll healthy",
        metadata: { archive_window_days: 30 },
      });
      expect(stderr()).toContain(`Created Product Payroll (${PID})`);
    });

    it("create refuses invalid --metadata JSON before any request", async () => {
      await run("products", "create", "--name", "Payroll", "--metadata", "{nope");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Invalid JSON for --metadata");
      expect(process.exitCode).toBe(1);
    });

    it("update patches only the given fields; '' clears the purpose", async () => {
      serve({ [`PATCH /company/products/${PID}`]: PRODUCT });
      await run("products", "update", PID, "--purpose", "");
      expect(sent("PATCH")).toEqual({ purpose: null });
    });

    it("update with nothing to change is a user error", async () => {
      await run("products", "update", PID);
      expect(requestFn).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("delete with --yes archives the Product", async () => {
      serve({ [`DELETE /company/products/${PID}`]: undefined });
      await run("products", "delete", PID, "--yes", "-o", "table");
      expect(calls()).toEqual([["DELETE", `/company/products/${PID}`]]);
      expect(stderr()).toContain(`Archived Product ${PID}`);
    });

    it("delete without --yes and no terminal refuses before any request", async () => {
      await run("products", "delete", PID);
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Pass --yes");
      expect(process.exitCode).toBe(1);
    });

    it("delete in a terminal asks, and a no changes nothing", async () => {
      setTTY(true);
      confirmFn.mockResolvedValueOnce(false);
      await run("products", "delete", PID, "-o", "table");
      expect(confirmFn).toHaveBeenCalledOnce();
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Nothing changed.");
    });

    it("delete --dry-run verifies the Product and emits the plan without deleting", async () => {
      serve({ [`GET /company/products/${PID}`]: PRODUCT });
      await run("products", "delete", PID, "--dry-run");
      expect(calls()).toEqual([["GET", `/company/products/${PID}`]]);
      expect(JSON.parse(stdout())).toEqual({ dry_run: true, action: "company.products.delete", target: PID });
    });

    it("delete lists the active Tasks from the structured 409", async () => {
      serve({
        [`DELETE /company/products/${PID}`]: new APIError(
          409,
          JSON.stringify({
            detail: { message: "Cannot archive with active Tasks", tasks: [{ id: "t-1", title: "Fix QSYSOPR noise" }] },
          }),
        ),
      });
      await run("products", "delete", PID, "--yes");
      expect(stderr()).toContain("Cannot archive with active Tasks");
      expect(stderr()).toContain("t-1  Fix QSYSOPR noise");
      expect(process.exitCode).toBe(1);
    });
  });

  // ── sources ───────────────────────────────────────────────────────────────

  describe("sources", () => {
    it("list filters by product with paging", async () => {
      serve({ [`GET /company/sources?product_id=${PID}&limit=20&page=1`]: { data: [SOURCE], meta: META } });
      await run("sources", "list", "--product", PID, "-o", "table");
      expect(stdout()).toContain("https://github.com/acme/payroll");
      expect(stdout()).toContain("GITHUB_TOKEN");
    });

    it("add posts product_id, type, reference, credential_ref and config", async () => {
      serve({ "POST /company/sources": SOURCE });
      await run(
        "sources",
        "add",
        "--product",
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
        product_id: PID,
        type: "git",
        reference: "https://github.com/acme/payroll",
        credential_ref: "GITHUB_TOKEN",
        config: { branch: "main", paths: ["docs"] },
      });
      expect(JSON.parse(stdout())).toEqual(SOURCE);
    });

    it("add refuses an unknown --type before any request", async () => {
      await run("sources", "add", "--product", PID, "--type", "svn", "--ref", "x");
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
  });

  // ── routines ──────────────────────────────────────────────────────────────

  describe("routines", () => {
    it("list sends filters and shows the Routine's own name", async () => {
      serve({
        [`GET /company/routines?product_id=${PID}&limit=20&page=1&sort_by=next_run_at&sort_order=asc`]: {
          data: [ROUTINE],
          meta: META,
        },
      });
      await run("routines", "list", "--product", PID, "--sort-by", "next_run_at", "--sort-order", "asc", "-o", "table");
      expect(stdout()).toMatch(/r-1\s+nightly\s/);
      expect(stdout()).toContain("0 2 * * *");
    });

    it("get reads one Routine", async () => {
      serve({ "GET /company/routines/r-1": ROUTINE });
      await run("routines", "get", "r-1", "-o", "table");
      expect(stdout()).toMatch(/Executor:\s+agent:miniagent/);
      expect(stdout()).toMatch(/Template:\s+refresh/);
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
        "--product",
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
        product_id: PID,
        name: "nightly",
        template: "refresh",
        executor_type: "agent",
        executor_id: "ibmi-agent",
        cron_expr: "0 2 * * *",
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
        "--product",
        PID,
        "--name",
        "intake",
        "--instructions",
        "Turn new issues into Tasks",
        "--auto-accept",
        '{"max_open": 2}',
      );
      expect(sent("POST")).toEqual({
        product_id: PID,
        name: "intake",
        instructions: "Turn new issues into Tasks",
        auto_accept: { max_open: 2 },
      });
    });

    it("create refuses a lone executor flag before any request", async () => {
      await run("routines", "create", "--product", PID, "--name", "n", "--template", "refresh", "--executor-id", "x");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("together");
      expect(process.exitCode).toBe(1);
    });

    it("create needs instructions without a template", async () => {
      await run("routines", "create", "--product", PID, "--name", "n");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("--instructions");
      expect(process.exitCode).toBe(1);
    });

    it("update sends only the changed fields; --on-demand clears cron; --no-auto-accept sends false", async () => {
      serve({ "PATCH /company/routines/r-1": ROUTINE });
      await run("routines", "update", "r-1", "--on-demand", "--no-auto-accept", "--instructions", "Check jobs");
      expect(sent("PATCH")).toEqual({ cron_expr: null, auto_accept: false, instructions: "Check jobs" });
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

    it("archive with --yes posts /archive", async () => {
      serve({ "POST /company/routines/r-1/archive": { ...ROUTINE, deleted_at: T } });
      await run("routines", "archive", "r-1", "--yes", "-o", "table");
      expect(calls()).toEqual([["POST", "/company/routines/r-1/archive"]]);
      expect(stderr()).toContain("Archived Routine nightly");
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
      "purpose: Keep ACMEDEV payroll jobs healthy",
      "sources:",
      "  - type: git",
      "    reference: https://github.com/acme/payroll",
      "    config: {branch: main}",
      "routines:",
      "  - name: nightly",
      "    template: refresh",
      '    cron_expr: "0 2 * * *"',
      "",
    ].join("\n");
    const BODY = {
      name: "Payroll",
      purpose: "Keep ACMEDEV payroll jobs healthy",
      sources: [{ type: "git", reference: "https://github.com/acme/payroll", config: { branch: "main" } }],
      routines: [{ name: "nightly", template: "refresh", cron_expr: "0 2 * * *" }],
    };
    const SETUP = {
      id: "company-setup",
      name: "Payroll",
      purpose: null,
      user_id: "devuser",
      metadata: { archive_window_days: 14, routine_ids: ["r-1"] },
      created_at: T,
      updated_at: T,
      deleted_at: null,
    };
    const NOT_FOUND = new APIError(404, '{"detail":"Product not found"}');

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

    it("reads JSON files too", async () => {
      await run("apply", setupFile(JSON.stringify(BODY), "company.json"), "--dry-run");
      expect(JSON.parse(stdout()).payload).toEqual(BODY);
    });

    it("posts the file to /company/setup and reports a first creation", async () => {
      serve({
        "GET /company/products/company-setup?include_deleted=true": NOT_FOUND,
        "POST /company/setup": SETUP,
      });
      await run("apply", setupFile(YAML), "-o", "table");
      expect(sent("POST")).toEqual(BODY);
      expect(stderr()).toContain("Created Product Payroll (company-setup) with 1 new Routine.");
    });

    it("reports a re-apply: what was added, and that nothing existing changed", async () => {
      serve({
        "GET /company/products/company-setup?include_deleted=true": SETUP,
        "POST /company/setup": { ...SETUP, metadata: { routine_ids: ["r-1", "r-2"] } },
      });
      await run("apply", setupFile(YAML), "-o", "table");
      expect(stderr()).toContain("already exists: added 1 new Routine");
      expect(stderr()).toContain("never changed by apply");
    });

    it("warns when company-setup is archived", async () => {
      const archived = { ...SETUP, deleted_at: T };
      serve({
        "GET /company/products/company-setup?include_deleted=true": archived,
        "POST /company/setup": archived,
      });
      await run("apply", setupFile(YAML), "-o", "table");
      expect(stderr()).toContain("is archived, so nothing was applied");
    });

    it("passes the stored row through under -o json", async () => {
      serve({
        "GET /company/products/company-setup?include_deleted=true": NOT_FOUND,
        "POST /company/setup": SETUP,
      });
      await run("apply", setupFile(YAML), "-o", "json");
      expect(JSON.parse(stdout())).toEqual(SETUP);
    });

    it.each([
      ["unknown top-level keys", "name: P\nowner: devuser\n", "unknown key owner"],
      ["a missing name", "purpose: x\n", "name is required"],
      ["an id", "id: mine\nname: P\n", "remove id and user_id"],
      ["a bad Source type", "name: P\nsources:\n  - type: svn\n    reference: x\n", "type must be git, markdown, website"],
      ["a Source without reference", "name: P\nsources:\n  - type: git\n", "reference is required"],
      ["unknown Source keys", "name: P\nsources:\n  - type: git\n    reference: x\n    token: abc\n", "unknown key token"],
      ["a Routine without instructions or template", "name: P\nroutines:\n  - name: r\n", "instructions are required"],
      ["a Routine with auto_accept", "name: P\nroutines:\n  - name: r\n    template: refresh\n    auto_accept: true\n", "does not take auto_accept"],
      ["a lone executor_id", "name: P\nroutines:\n  - name: r\n    template: refresh\n    executor_id: x\n", "together"],
      ["duplicate Routine names", "name: P\nroutines:\n  - {name: r, template: refresh}\n  - {name: r, template: intake}\n", "used twice"],
      ["a list at the top", "- name: P\n", "expected one Product"],
      ["invalid YAML", "name: [\n", "not valid YAML or JSON"],
    ])("refuses %s before any request", async (_label, content, message) => {
      await run("apply", setupFile(content), "--dry-run");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain(message);
      expect(process.exitCode).toBe(1);
    });

    it("refuses a missing file", async () => {
      await run("apply", "/nonexistent/company.yaml");
      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Cannot read");
      expect(process.exitCode).toBe(1);
    });
  });
});
