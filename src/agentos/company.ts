import { readFileSync } from "node:fs";
import { type AgentOSClient, APIError } from "@worksofadam/agentos-sdk";
import chalk from "chalk";
import { Command, Option } from "commander";
import { parse as parseYaml } from "yaml";
import { formatMinute, isPromptCancellation, jsonBody } from "../lib/agentos-admin.js";
import {
  getClient,
  getClientWithTimeout,
  hasExplicitTimeout,
  instanceLabel,
  urlContext,
} from "../lib/agentos-client.js";
import { ConfigError, handleError, isTimeoutError, sanitizeServerMessage } from "../lib/agentos-errors.js";
import { parsePositiveInt } from "../lib/agentos-options.js";
import {
  getOutputFormat,
  outputDetail,
  outputList,
  printJson,
  reportMutation,
  writeError,
  writeSuccess,
} from "../lib/agentos-output.js";
import { ago, PICK_LIMIT, pageChoices, pickArgument } from "../lib/agentos-pick.js";
import { emitDryRunPlan, isDryRun } from "../lib/dry-run.js";
import { pollBackgroundRun } from "../lib/agentos-background.js";
import { trackBackgroundRun } from "../lib/agentos-background-runs.js";
import { EXIT_CODE_PAUSED, surfacePausedRun } from "../lib/agentos-stream.js";
import { confirmed } from "./roles.js";

// `ixora company`: agno's Company OS routes under `/company/*` — the company
// details, its Products, the Sources each Product reads, and the Routines
// (company-managed schedules) that work on a Product. The routes exist only
// when the AgentOS runs with a company configured; otherwise every path 404s.
// Calls go through `client.request()` (no SDK resource yet).

type JsonObject = Record<string, unknown>;

interface Page {
  data?: JsonObject[];
  meta?: { page: number; limit: number; total_pages: number; total_count: number };
}

const SOURCE_TYPES = ["git", "markdown", "website"] as const;
const TEMPLATES = ["refresh", "intake", "summary"] as const;
const EXECUTOR_TYPES = ["agent", "team", "workflow"] as const;
const PRODUCT_SORT = ["created_at", "updated_at"] as const;
const ROUTINE_SORT = ["created_at", "updated_at", "next_run_at", "schedule_type", "enabled"] as const;

/** The fixed id `POST /company/setup` gives the Product it creates. */
export const SETUP_PRODUCT_ID = "company-setup";

/**
 * Seconds `routines trigger` waits beyond the Routine's own `timeout_seconds`:
 * the trigger route blocks until the run ends, and the executor checks its
 * deadline between 30 s polls (same as `schedules trigger`).
 */
const TRIGGER_POLL_SLACK_SECONDS = 60;

const PRODUCTS_LIST = "ixora company products list";
const SOURCES_LIST = "ixora company sources list";
const ROUTINES_LIST = "ixora company routines list";

export const companyCommand = new Command("company").description(
  "Manage Company OS: company details, Products, Sources and Routines",
);

// ── shared helpers ─────────────────────────────────────────────────────────

function path(base: string, query: Record<string, unknown> = {}): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== false) params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

function idPath(collection: string, id: string, action = ""): string {
  return `/company/${collection}/${encodeURIComponent(id)}${action}`;
}

function str(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function time(value: unknown): string {
  return formatMinute(value, "");
}

/** Parse a `--<flag> <json>` value that must be a JSON object; throws ConfigError. */
function jsonObjectFlag(raw: string, flag: string): JsonObject {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigError(`Invalid JSON for ${flag}.`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConfigError(`${flag} must be a JSON object.`);
  }
  return parsed as JsonObject;
}

/**
 * The CLI's wording for a 404 or 409 from the `/company` routes, or null to
 * leave the error to handleError. The list hint follows the record the server
 * could not find, not the command that asked. Routines live on agno's
 * scheduler, so its `Schedule …` wording and the `<product_id>.<name>` stored
 * name are translated back to Routines.
 */
function companyMessage(cmd: Command, status: number, detail: string, listCommand?: string): string | null {
  if (status === 404) {
    if (detail === "" || detail === "Not Found") {
      return `${instanceLabel(cmd)} does not serve Company OS: its AgentOS runs without a company configured.`;
    }
    const record = detail.replace(/^Schedule /, "Routine ").replace(/\.$/, "");
    if (record === "Product not found" && listCommand === ROUTINES_LIST) {
      // A Routine command reached the Routine but not its Product.
      return `The Routine's Product is archived. Run \`${PRODUCTS_LIST} --include-deleted\` to see it.`;
    }
    const recordList =
      record === "Product not found"
        ? PRODUCTS_LIST
        : record === "Routine not found"
          ? ROUTINES_LIST
          : record === "Source not found"
            ? SOURCES_LIST
            : undefined;
    // Keep the caller's hint when it lists the same record (it may add flags).
    const hint = recordList && !listCommand?.startsWith(recordList) ? recordList : listCommand;
    return `${record}.${hint ? ` Run \`${hint}\` to see available IDs.` : ""}`;
  }
  if (status === 409) {
    const duplicate = /^Schedule with name '([^.']*)\.(.*)' already exists$/.exec(detail);
    if (duplicate) return `A Routine named '${duplicate[2]}' already exists on Product ${duplicate[1]}.`;
    if (detail.startsWith("Wait for the run to stop")) {
      return "A run of this Routine is in progress. Wait for it to finish, then try again.";
    }
    if (/ is not archived$/.test(detail)) return `${detail}.`;
    if (detail === "Routine is paused") {
      const id = cmd.args[0] || "<id>";
      return `Routine is paused. Run \`ixora company routines resume ${id}\`, then trigger it again.`;
    }
    if (detail === "On-demand Routines cannot be paused") return `${detail}: it has no schedule to pause.`;
  }
  return null;
}

/**
 * Why a Routine run failed, short enough for a table cell: the HTTP status
 * and the refusal's `error_id` when agno stored a JSON response body as the
 * error, else the message. `-o json` keeps the full row.
 */
function runErrorSummary(run: JsonObject): string {
  const error = str(run.error);
  if (!error) return "";
  let reason = "";
  try {
    const parsed: unknown = JSON.parse(error);
    const errorId = parsed && typeof parsed === "object" ? (parsed as { error_id?: unknown }).error_id : undefined;
    if (typeof errorId === "string") reason = errorId;
  } catch {
    // plain text
  }
  reason ||= sanitizeServerMessage(error);
  return typeof run.status_code === "number" ? `${run.status_code} ${reason}` : reason;
}

/** Report a failed request: Company OS wording where it has one, else handleError. */
function fail(cmd: Command, err: unknown, listCommand?: string): never {
  if (isPromptCancellation(err)) throw err;
  if (err instanceof APIError) {
    const message = companyMessage(cmd, err.status, sanitizeServerMessage(err.message).trim(), listCommand);
    if (message !== null) {
      writeError(message);
      process.exitCode = 1;
      process.exit();
    }
  }
  handleError(err, { ...urlContext(cmd), listCommand });
}

/** Tasks still open on a Product: everything but done and cancelled. */
function openTasks(product: JsonObject): number {
  const tasks = ((product.counts as JsonObject | undefined)?.tasks ?? {}) as Record<string, unknown>;
  return ["backlog", "ready", "in_progress", "in_review"].reduce(
    (n, key) => n + (typeof tasks[key] === "number" ? (tasks[key] as number) : 0),
    0,
  );
}

function productMetadata(product: JsonObject): JsonObject {
  return (product.metadata ?? {}) as JsonObject;
}

function routineMetadata(routine: JsonObject): JsonObject {
  return (((routine.payload ?? {}) as JsonObject).metadata ?? {}) as JsonObject;
}

/** A Routine's own name: the stored name without its `<product_id>.` prefix. */
function routineName(routine: JsonObject): string {
  const name = str(routine.name);
  const prefix = `${str(routineMetadata(routine).product_id)}.`;
  return prefix !== "." && name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

function routineSchedule(routine: JsonObject): string {
  return routine.cron_expr ? str(routine.cron_expr) : "on demand";
}

// ── company show / set ─────────────────────────────────────────────────────

const DETAIL_LABELS = { labels: ["Name", "Description", "Updated"], keys: ["name", "description", "updated_at"] };

function detailRow(details: JsonObject): JsonObject {
  return {
    name: str(details.name),
    description: str(details.description),
    updated_at: time(details.updated_at),
  };
}

companyCommand
  .command("show")
  .description("Show the company's name and description")
  .action(async (_options, cmd: Command) => {
    try {
      const details = await getClient(cmd).request<JsonObject>("GET", "/company/details");
      outputDetail(cmd, getOutputFormat(cmd) === "table" ? detailRow(details) : details, DETAIL_LABELS);
    } catch (err) {
      fail(cmd, err);
    }
  });

companyCommand
  .command("set")
  .description("Change the company's name or description")
  .option("--name <name>", "Company name (1-255 characters)")
  .option("--description <text>", "Company description; '' clears it")
  .action(async (_options, cmd: Command) => {
    try {
      const opts = cmd.opts<{ name?: string; description?: string }>();
      if (opts.name === undefined && opts.description === undefined) {
        throw new ConfigError("Nothing to change: pass --name and/or --description.");
      }
      if (opts.name !== undefined && opts.name.trim() === "") {
        throw new ConfigError("--name must not be blank.");
      }
      const client = getClient(cmd);
      // The PATCH is guarded by the row's updated_at: read it first.
      const current = await client.request<JsonObject>("GET", "/company/details");
      const body: JsonObject = { expected_updated_at: current.updated_at };
      if (opts.name !== undefined) body.name = opts.name;
      if (opts.description !== undefined) body.description = opts.description === "" ? null : opts.description;
      let details: JsonObject;
      try {
        details = await client.request<JsonObject>("PATCH", "/company/details", jsonBody(body));
      } catch (err) {
        if (err instanceof APIError && err.status === 409) {
          throw new ConfigError("The company details changed while saving. Run the command again.");
        }
        throw err;
      }
      reportMutation(cmd, details, "Company details updated.");
    } catch (err) {
      fail(cmd, err);
    }
  });

// ── products ───────────────────────────────────────────────────────────────

const productsCommand = companyCommand
  .command("products")
  .description("Manage Products: the units of work Sources and Routines belong to");

productsCommand
  .command("list")
  .description("List Products")
  .option("--include-deleted", "Include archived Products")
  .addOption(new Option("--sort-by <field>", "Sort field").choices(PRODUCT_SORT))
  .addOption(new Option("--sort-order <order>", "Sort order").choices(["asc", "desc"]))
  .option("--limit <n>", "Results per page", parsePositiveInt, 20)
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .action(async (_options, cmd: Command) => {
    try {
      const opts = cmd.opts();
      const result = await getClient(cmd).request<Page>(
        "GET",
        path("/company/products", {
          limit: opts.limit,
          page: opts.page,
          include_deleted: opts.includeDeleted,
          sort_by: opts.sortBy,
          sort_order: opts.sortOrder,
        }),
      );
      const data = result.data ?? [];
      const rows =
        getOutputFormat(cmd) === "table"
          ? data.map((p) => ({
              id: str(p.id),
              name: str(p.name),
              projects: str((p.counts as JsonObject | undefined)?.projects ?? 0),
              open_tasks: String(openTasks(p)),
              routines: String(((productMetadata(p).routine_ids as unknown[]) ?? []).length),
              archived: p.deleted_at ? "yes" : "",
              updated_at: time(p.updated_at ?? p.created_at),
            }))
          : data;
      await outputList(cmd, rows, {
        columns: ["ID", "NAME", "PROJECTS", "OPEN TASKS", "ROUTINES", "ARCHIVED", "UPDATED"],
        keys: ["id", "name", "projects", "open_tasks", "routines", "archived", "updated_at"],
        meta: result.meta,
      });
    } catch (err) {
      fail(cmd, err);
    }
  });

productsCommand
  .command("get")
  .argument("[id]", "Product ID; omit it to choose in a terminal")
  .description("Show a Product with its project and task counts")
  .option("--include-deleted", "Find the Product even when archived")
  .action(async (idArg: string | undefined, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      const id = idArg ?? (await chooseProduct(cmd, client));
      const product = await client.request<JsonObject>(
        "GET",
        path(idPath("products", id), { include_deleted: cmd.opts().includeDeleted }),
      );
      if (getOutputFormat(cmd) !== "table") {
        outputDetail(cmd, product, { labels: [], keys: [] });
        return;
      }
      const counts = (product.counts ?? {}) as JsonObject;
      const tasks = (counts.tasks ?? {}) as JsonObject;
      const metadata = productMetadata(product);
      outputDetail(
        cmd,
        {
          id: str(product.id),
          name: str(product.name),
          purpose: str(product.purpose),
          user_id: str(product.user_id),
          projects: str(counts.projects ?? 0),
          tasks: ["backlog", "ready", "in_progress", "in_review", "done", "cancelled"]
            .map((k) => `${k} ${str(tasks[k] ?? 0)}`)
            .join(" · "),
          routines: ((metadata.routine_ids as string[] | undefined) ?? []).join(", "),
          archive_window_days: str(metadata.archive_window_days),
          created_at: time(product.created_at),
          updated_at: time(product.updated_at),
          deleted_at: time(product.deleted_at),
        },
        {
          labels: [
            "ID",
            "Name",
            "Purpose",
            "Created by",
            "Projects",
            "Tasks",
            "Routines",
            "Archive window (days)",
            "Created",
            "Updated",
            "Archived",
          ],
          keys: [
            "id",
            "name",
            "purpose",
            "user_id",
            "projects",
            "tasks",
            "routines",
            "archive_window_days",
            "created_at",
            "updated_at",
            "deleted_at",
          ],
        },
      );
    } catch (err) {
      fail(cmd, err, PRODUCTS_LIST);
    }
  });

productsCommand
  .command("create")
  .description("Create a Product")
  .requiredOption("--name <name>", "Product name (required)")
  .option("--purpose <text>", "What the Product is for")
  .option("--metadata <json>", 'Metadata as a JSON object, e.g. \'{"archive_window_days": 30}\'')
  .action(async (_options, cmd: Command) => {
    try {
      const opts = cmd.opts<{ name: string; purpose?: string; metadata?: string }>();
      if (opts.name.trim() === "") throw new ConfigError("--name must not be blank.");
      const body: JsonObject = { name: opts.name };
      if (opts.purpose !== undefined) body.purpose = opts.purpose;
      if (opts.metadata !== undefined) body.metadata = jsonObjectFlag(opts.metadata, "--metadata");
      const product = await getClient(cmd).request<JsonObject>("POST", "/company/products", jsonBody(body));
      reportMutation(cmd, product, `Created Product ${str(product.name)} (${str(product.id)}).`);
    } catch (err) {
      fail(cmd, err);
    }
  });

productsCommand
  .command("update")
  .argument("<id>", "Product ID")
  .description("Change a Product's name, purpose or metadata")
  .option("--name <name>", "Product name")
  .option("--purpose <text>", "What the Product is for; '' clears it")
  .option("--metadata <json>", "Replacement metadata as a JSON object (routine_ids are kept)")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const opts = cmd.opts<{ name?: string; purpose?: string; metadata?: string }>();
      const body: JsonObject = {};
      if (opts.name !== undefined) {
        if (opts.name.trim() === "") throw new ConfigError("--name must not be blank.");
        body.name = opts.name;
      }
      if (opts.purpose !== undefined) body.purpose = opts.purpose === "" ? null : opts.purpose;
      if (opts.metadata !== undefined) body.metadata = jsonObjectFlag(opts.metadata, "--metadata");
      if (Object.keys(body).length === 0) {
        throw new ConfigError("Nothing to change: pass --name, --purpose and/or --metadata.");
      }
      const product = await getClient(cmd).request<JsonObject>("PATCH", idPath("products", id), jsonBody(body));
      reportMutation(cmd, product, `Updated Product ${str(product.name)} (${id}).`);
    } catch (err) {
      fail(cmd, err, PRODUCTS_LIST);
    }
  });

/** The structured 409 a Product archive returns while Tasks are still active. */
function activeTasksRefusal(err: unknown): string | null {
  if (!(err instanceof APIError) || err.status !== 409) return null;
  try {
    const detail = (JSON.parse(err.message) as { detail?: unknown }).detail as
      | { message?: unknown; tasks?: { id?: unknown; title?: unknown }[] }
      | undefined;
    if (!detail || typeof detail !== "object" || !Array.isArray(detail.tasks)) return null;
    const lines = detail.tasks.map((t) => `  ${str(t.id)}  ${str(t.title)}`);
    return [`${str(detail.message) || "Cannot archive with active Tasks"}. Finish or cancel them first:`, ...lines].join(
      "\n",
    );
  } catch {
    return null;
  }
}

productsCommand
  .command("delete")
  .argument("<id>", "Product ID")
  .description("Archive a Product with its Projects and Tasks (refused while a Task is active)")
  .option("--yes", "Archive without the confirmation prompt")
  .option("--dry-run", "Verify the Product exists and emit the plan as JSON without archiving")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      if (isDryRun(cmd)) {
        await client.request("GET", idPath("products", id));
        emitDryRunPlan({ action: "company.products.delete", target: id });
        return;
      }
      if (
        !(await confirmed(
          cmd.opts().yes,
          `Archive Product ${id} with its Projects and Tasks?`,
          "archive it",
        ))
      ) {
        return;
      }
      await client.request("DELETE", idPath("products", id));
      reportMutation(cmd, { product_id: id, action: "archived" }, `Archived Product ${id}.`);
    } catch (err) {
      const refusal = activeTasksRefusal(err);
      if (refusal) {
        writeError(refusal);
        process.exitCode = 1;
        return;
      }
      fail(cmd, err, PRODUCTS_LIST);
    }
  });

productsCommand
  .command("restore")
  .argument("<id>", "Product ID")
  .description("Restore an archived Product with the Projects and Tasks its archive took")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const product = await getClient(cmd).request<JsonObject>("POST", idPath("products", id, "/restore"));
      reportMutation(cmd, product, `Restored Product ${str(product.name)} (${id}).`);
    } catch (err) {
      fail(cmd, err, `${PRODUCTS_LIST} --include-deleted`);
    }
  });

// ── sources ────────────────────────────────────────────────────────────────

const sourcesCommand = companyCommand
  .command("sources")
  .description("Manage Sources: the git repositories, markdown files and websites a Product reads");

sourcesCommand
  .command("list")
  .description("List Sources of active Products")
  .option("--product <id>", "Only this Product's Sources")
  .option("--include-deleted", "Include removed Sources")
  .option("--limit <n>", "Results per page", parsePositiveInt, 20)
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .action(async (_options, cmd: Command) => {
    try {
      const opts = cmd.opts();
      const result = await getClient(cmd).request<Page>(
        "GET",
        path("/company/sources", {
          product_id: opts.product,
          limit: opts.limit,
          page: opts.page,
          include_deleted: opts.includeDeleted,
        }),
      );
      const data = result.data ?? [];
      const rows =
        getOutputFormat(cmd) === "table"
          ? data.map((s) => ({
              id: str(s.id),
              product_id: str(s.product_id),
              type: str(s.type),
              reference: str(s.reference),
              credential_ref: str(s.credential_ref),
              removed: s.deleted_at ? "yes" : "",
              created_at: time(s.created_at),
            }))
          : data;
      await outputList(cmd, rows, {
        columns: ["ID", "PRODUCT", "TYPE", "REFERENCE", "CREDENTIAL", "REMOVED", "CREATED"],
        keys: ["id", "product_id", "type", "reference", "credential_ref", "removed", "created_at"],
        meta: result.meta,
      });
    } catch (err) {
      fail(cmd, err);
    }
  });

sourcesCommand
  .command("add")
  .description("Add a Source to a Product")
  .requiredOption("--product <id>", "Product ID (required)")
  .addOption(new Option("--type <type>", "Source type (required)").choices(SOURCE_TYPES).makeOptionMandatory(true))
  .requiredOption(
    "--ref <reference>",
    "What to read: a GitHub HTTPS URL or absolute path (git), a file path (markdown), an http(s) URL (website) (required)",
  )
  .option("--credential-ref <env>", "Name of the environment variable on the server that holds the credential")
  .option("--config <json>", 'Source config as a JSON object: {"paths": [...]}, plus "branch" for git')
  .action(async (_options, cmd: Command) => {
    const opts = cmd.opts<{ product: string; type: string; ref: string; credentialRef?: string; config?: string }>();
    try {
      if (opts.ref.trim() === "") throw new ConfigError("--ref must not be blank.");
      const body: JsonObject = { product_id: opts.product, type: opts.type, reference: opts.ref };
      if (opts.credentialRef !== undefined) body.credential_ref = opts.credentialRef;
      if (opts.config !== undefined) body.config = jsonObjectFlag(opts.config, "--config");
      const source = await getClient(cmd).request<JsonObject>("POST", "/company/sources", jsonBody(body));
      reportMutation(cmd, source, `Added ${opts.type} Source ${str(source.id)} to Product ${opts.product}.`);
    } catch (err) {
      fail(cmd, err, PRODUCTS_LIST);
    }
  });

sourcesCommand
  .command("remove")
  .argument("<id>", "Source ID")
  .description("Remove a Source (a soft delete; the Product stops reading it)")
  .option("--yes", "Remove without the confirmation prompt")
  .option("--dry-run", "Emit the plan as JSON without removing")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      if (isDryRun(cmd)) {
        // There is no single-Source read route, so the plan is not verified.
        emitDryRunPlan({ action: "company.sources.remove", target: id });
        return;
      }
      if (!(await confirmed(cmd.opts().yes, `Remove Source ${id}?`, "remove it"))) return;
      await getClient(cmd).request("DELETE", idPath("sources", id));
      reportMutation(cmd, { source_id: id, action: "removed" }, `Removed Source ${id}.`);
    } catch (err) {
      fail(cmd, err, SOURCES_LIST);
    }
  });

// ── routines ───────────────────────────────────────────────────────────────

const routinesCommand = companyCommand
  .command("routines")
  .description("Manage Routines: scheduled or on-demand runs that work on one Product");

/** `--auto-accept [policy]`: bare → true; a JSON object → that policy. */
function autoAcceptValue(raw: string | boolean | undefined): boolean | JsonObject | undefined {
  if (raw === undefined || typeof raw === "boolean") return raw;
  return jsonObjectFlag(raw, "--auto-accept");
}

function routineRow(r: JsonObject): JsonObject {
  const lastRun = (r.last_run ?? null) as JsonObject | null;
  return {
    id: str(r.id),
    name: routineName(r),
    product_id: str(routineMetadata(r).product_id),
    schedule: routineSchedule(r),
    enabled: r.enabled === true ? "yes" : "no",
    last_run: lastRun ? str(lastRun.status) : "",
    next_run_at: time(r.next_run_at),
    archived: r.deleted_at ? "yes" : "",
  };
}

routinesCommand
  .command("list")
  .description("List Routines")
  .option("--product <id>", "Only this Product's Routines")
  .option("--include-deleted", "Include archived Routines")
  .addOption(new Option("--sort-by <field>", "Sort field").choices(ROUTINE_SORT))
  .addOption(new Option("--sort-order <order>", "Sort order").choices(["asc", "desc"]))
  .option("--limit <n>", "Results per page", parsePositiveInt, 20)
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .action(async (_options, cmd: Command) => {
    try {
      const opts = cmd.opts();
      const result = await getClient(cmd).request<Page>(
        "GET",
        path("/company/routines", {
          product_id: opts.product,
          limit: opts.limit,
          page: opts.page,
          include_deleted: opts.includeDeleted,
          sort_by: opts.sortBy,
          sort_order: opts.sortOrder,
        }),
      );
      const data = result.data ?? [];
      await outputList(cmd, getOutputFormat(cmd) === "table" ? data.map(routineRow) : data, {
        columns: ["ID", "NAME", "PRODUCT", "SCHEDULE", "ENABLED", "LAST RUN", "NEXT RUN", "ARCHIVED"],
        keys: ["id", "name", "product_id", "schedule", "enabled", "last_run", "next_run_at", "archived"],
        meta: result.meta,
      });
    } catch (err) {
      fail(cmd, err);
    }
  });

function outputRoutine(cmd: Command, routine: JsonObject): void {
  if (getOutputFormat(cmd) !== "table") {
    outputDetail(cmd, routine, { labels: [], keys: [] });
    return;
  }
  const metadata = routineMetadata(routine);
  const lastRun = (routine.last_run ?? null) as JsonObject | null;
  const autoAccept = metadata.auto_accept;
  outputDetail(
    cmd,
    {
      ...routineRow(routine),
      template: str(metadata.template),
      executor: str(routine.target_type) && str(routine.target_id) ? `${routine.target_type}:${routine.target_id}` : "",
      timezone: str(routine.timezone),
      auto_accept: autoAccept && typeof autoAccept === "object" ? "yes" : "no",
      disabled_reason: str(routine.disabled_reason),
      last_run: lastRun ? `${str(lastRun.status)} ${ago(lastRun.triggered_at)}`.trim() : "",
      user_id: str(routine.user_id),
      created_at: time(routine.created_at),
      deleted_at: time(routine.deleted_at),
    },
    {
      labels: [
        "ID",
        "Name",
        "Product",
        "Template",
        "Executor",
        "Schedule",
        "Timezone",
        "Enabled",
        "Disabled reason",
        "Auto accept",
        "Last run",
        "Next run",
        "Owner",
        "Created",
        "Archived",
      ],
      keys: [
        "id",
        "name",
        "product_id",
        "template",
        "executor",
        "schedule",
        "timezone",
        "enabled",
        "disabled_reason",
        "auto_accept",
        "last_run",
        "next_run_at",
        "user_id",
        "created_at",
        "deleted_at",
      ],
    },
  );
}

routinesCommand
  .command("get")
  .argument("[id]", "Routine ID; omit it to choose in a terminal")
  .description("Show a Routine")
  .option("--include-deleted", "Find the Routine even when archived")
  .action(async (idArg: string | undefined, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      const id = idArg ?? (await chooseRoutine(cmd, client));
      const routine = await client.request<JsonObject>(
        "GET",
        path(idPath("routines", id), { include_deleted: cmd.opts().includeDeleted }),
      );
      outputRoutine(cmd, routine);
    } catch (err) {
      fail(cmd, err, ROUTINES_LIST);
    }
  });

/** Executor flags come as a pair, or not at all (the Routine then runs on Mini Agent). */
function checkExecutorPair(type: unknown, id: unknown, where = ""): void {
  if ((type === undefined || type === null) !== (id === undefined || id === null)) {
    throw new ConfigError(
      `${where}Give executor type and executor id together, or leave both out to use Mini Agent.`,
    );
  }
}

routinesCommand
  .command("create")
  .description("Create a Routine on a Product (on demand unless --cron is given)")
  .requiredOption("--product <id>", "Product ID (required)")
  .requiredOption("--name <name>", "Routine name, unique within the Product (required)")
  .addOption(new Option("--template <template>", "Built-in instructions to start from").choices(TEMPLATES))
  .option("--instructions <text>", "What the Routine does (required without --template)")
  .addOption(new Option("--executor-type <type>", "Executor kind (with --executor-id)").choices(EXECUTOR_TYPES))
  .option("--executor-id <id>", "Agent, team or workflow that runs it (default: Mini Agent)")
  .option("--cron <expr>", "Cron expression; omit for an on-demand Routine")
  .option("--timezone <tz>", "Timezone for --cron (default: UTC)")
  .option("--disabled", "Create it paused")
  .option(
    "--auto-accept [policy]",
    "Let the Routine accept the work it proposes: bare for the default policy, or a policy JSON object",
  )
  .action(async (_options, cmd: Command) => {
    try {
      const opts = cmd.opts();
      checkExecutorPair(opts.executorType, opts.executorId);
      if (!opts.template && !(typeof opts.instructions === "string" && opts.instructions.trim())) {
        throw new ConfigError("Pass --instructions, or --template to use built-in instructions.");
      }
      const body: JsonObject = { product_id: opts.product, name: opts.name };
      if (opts.template !== undefined) body.template = opts.template;
      if (opts.instructions !== undefined) body.instructions = opts.instructions;
      if (opts.executorType !== undefined) {
        body.executor_type = opts.executorType;
        body.executor_id = opts.executorId;
      }
      if (opts.cron !== undefined) body.cron_expr = opts.cron;
      if (opts.timezone !== undefined) body.timezone = opts.timezone;
      if (opts.disabled) body.enabled = false;
      const autoAccept = autoAcceptValue(opts.autoAccept);
      if (autoAccept !== undefined) body.auto_accept = autoAccept;
      const routine = await getClient(cmd).request<JsonObject>("POST", "/company/routines", jsonBody(body));
      reportMutation(cmd, routine, `Created Routine ${routineName(routine)} (${str(routine.id)}).`);
    } catch (err) {
      fail(cmd, err, PRODUCTS_LIST);
    }
  });

routinesCommand
  .command("update")
  .argument("<id>", "Routine ID")
  .description("Change a Routine (pause and resume change whether it is enabled)")
  .option("--name <name>", "Routine name")
  .option("--instructions <text>", "What the Routine does")
  .addOption(new Option("--executor-type <type>", "Executor kind (with --executor-id)").choices(EXECUTOR_TYPES))
  .option("--executor-id <id>", "Agent, team or workflow that runs it")
  .addOption(new Option("--cron <expr>", "Cron expression").conflicts("onDemand"))
  .option("--on-demand", "Clear the schedule: the Routine runs only when triggered")
  .option("--timezone <tz>", "Timezone for the cron expression")
  .option("--auto-accept [policy]", "Turn automatic acceptance on: bare for the default policy, or a policy JSON object")
  .option("--no-auto-accept", "Turn automatic acceptance off")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const opts = cmd.opts();
      const body: JsonObject = {};
      if (opts.name !== undefined) body.name = opts.name;
      if (opts.instructions !== undefined) body.instructions = opts.instructions;
      if (opts.executorType !== undefined) body.executor_type = opts.executorType;
      if (opts.executorId !== undefined) body.executor_id = opts.executorId;
      if (opts.cron !== undefined) body.cron_expr = opts.cron;
      if (opts.onDemand) body.cron_expr = null;
      if (opts.timezone !== undefined) body.timezone = opts.timezone;
      const autoAccept = autoAcceptValue(opts.autoAccept);
      if (autoAccept !== undefined) body.auto_accept = autoAccept;
      if (Object.keys(body).length === 0) {
        throw new ConfigError(
          "Nothing to change: pass --name, --instructions, --executor-type/--executor-id, --cron, --on-demand, --timezone or --[no-]auto-accept.",
        );
      }
      const routine = await getClient(cmd).request<JsonObject>("PATCH", idPath("routines", id), jsonBody(body));
      reportMutation(cmd, routine, `Updated Routine ${routineName(routine)} (${id}).`);
    } catch (err) {
      fail(cmd, err, ROUTINES_LIST);
    }
  });

routinesCommand
  .command("trigger")
  .argument("<id>", "Routine ID")
  .description("Run a Routine now and wait for the run to finish")
  .option("--dry-run", "Verify the Routine exists and emit the plan as JSON without running it")
  .action(async (id: string, _options, cmd: Command) => {
    // Set once the trigger is in flight, so a timeout on the read is not
    // reported as a run still going.
    let triggered = false;
    try {
      const client = getClient(cmd);
      // Read first: a 404 surfaces before any wait, and timeout_seconds sizes it.
      const routine = await client.request<JsonObject>("GET", idPath("routines", id));
      if (isDryRun(cmd)) {
        emitDryRunPlan({ action: "company.routines.trigger", target: id });
        return;
      }
      const timeoutSeconds = typeof routine.timeout_seconds === "number" ? routine.timeout_seconds : 3600;
      const triggerClient = hasExplicitTimeout(cmd)
        ? client
        : getClientWithTimeout(cmd, timeoutSeconds + TRIGGER_POLL_SLACK_SECONDS);
      triggered = true;
      const run = await triggerClient.request<JsonObject>("POST", idPath("routines", id, "/trigger"));
      // The route answers 200 with the run row whatever the run's outcome.
      const succeeded = run.status === "success";
      const failure = () => {
        const reason = str(run.error) ? `: ${sanitizeServerMessage(str(run.error))}` : "";
        writeError(`Routine ${routineName(routine)} run ${str(run.status) || "did not succeed"}${reason}`.replace(/\.?$/, "."));
        process.exitCode = 1;
      };
      // A paused run is not a failure: its executor run waits for a person to
      // approve a tool call. Show how to resolve it and exit 4, like any
      // paused run. The Routine run row carries only `requirements`, so the
      // pending calls come from the executor run itself (a workflow pauses on
      // `step_requirements`).
      const report = async () => {
        if (succeeded) return;
        if (run.status !== "paused") return failure();
        process.stderr.write(
          `${chalk.yellow(`Routine ${routineName(routine)} run is waiting for approval.`)}\n`,
        );
        const kind = str(routine.target_type);
        const runId = str(run.run_id);
        if ((kind === "agent" || kind === "team" || kind === "workflow") && runId) {
          const sessionId = str(run.session_id) || null;
          const executorRun = await pollBackgroundRun(client, kind, str(routine.target_id), runId, sessionId);
          // Indexed so `<plural> runs <run_id>` shows it (-o json carries the
          // requirements to resolve) and polls it after the continue.
          trackBackgroundRun(kind, str(routine.target_id), runId, sessionId, "PAUSED", `Routine ${routineName(routine)}`);
          surfacePausedRun(kind, str(routine.target_id), runId, sessionId, executorRun);
        }
        process.exitCode = EXIT_CODE_PAUSED;
      };
      if (getOutputFormat(cmd) !== "table") {
        printJson(run);
        await report();
        return;
      }
      outputDetail(
        cmd,
        {
          id: str(run.id),
          status: str(run.status),
          run_id: str(run.run_id),
          session_id: str(run.session_id),
          triggered_at: time(run.triggered_at),
          completed_at: time(run.completed_at),
          // agno stores a refused executor response's JSON body as the error.
          error: str(run.error) ? sanitizeServerMessage(str(run.error)) : "",
        },
        {
          labels: ["Run ID", "Status", "Agent run ID", "Session ID", "Triggered", "Completed", "Error"],
          keys: ["id", "status", "run_id", "session_id", "triggered_at", "completed_at", "error"],
        },
      );
      if (succeeded) writeSuccess(`Routine ${routineName(routine)} ran.`);
      else await report();
    } catch (err) {
      if (triggered && isTimeoutError(err)) {
        writeError(
          `Timed out waiting for the run to finish; it is still running on the server. Check it with \`ixora company routines runs ${id}\`, or re-run with a larger --timeout <seconds>.`,
        );
        process.exitCode = 1;
        return;
      }
      fail(cmd, err, ROUTINES_LIST);
    }
  });

for (const [verb, description, done] of [
  ["pause", "Pause a scheduled Routine", "Paused"],
  ["resume", "Resume a paused Routine", "Resumed"],
] as const) {
  routinesCommand
    .command(verb)
    .argument("<id>", "Routine ID")
    .description(description)
    .action(async (id: string, _options, cmd: Command) => {
      try {
        const routine = await getClient(cmd).request<JsonObject>("POST", idPath("routines", id, `/${verb}`));
        reportMutation(cmd, routine, `${done} Routine ${routineName(routine)} (${id}).`);
      } catch (err) {
        fail(cmd, err, ROUTINES_LIST);
      }
    });
}

routinesCommand
  .command("runs")
  .argument("<id>", "Routine ID")
  .description("List a Routine's run history")
  .option("--limit <n>", "Results per page", parsePositiveInt, 20)
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const opts = cmd.opts();
      const result = await getClient(cmd).request<Page>(
        "GET",
        path(idPath("routines", id, "/runs"), { limit: opts.limit, page: opts.page }),
      );
      const data = result.data ?? [];
      const rows =
        getOutputFormat(cmd) === "table"
          ? data.map((r) => ({
              id: str(r.id),
              attempt: str(r.attempt),
              status: str(r.status),
              run_id: str(r.run_id),
              triggered_at: time(r.triggered_at),
              completed_at: time(r.completed_at),
              user_id: str(r.user_id),
              error: runErrorSummary(r),
            }))
          : data;
      await outputList(cmd, rows, {
        columns: ["ID", "ATTEMPT", "STATUS", "RUN ID", "TRIGGERED", "COMPLETED", "BY", "ERROR"],
        keys: ["id", "attempt", "status", "run_id", "triggered_at", "completed_at", "user_id", "error"],
        meta: result.meta,
      });
    } catch (err) {
      fail(cmd, err, ROUTINES_LIST);
    }
  });

routinesCommand
  .command("archive")
  .argument("<id>", "Routine ID")
  .description("Archive a Routine: it is paused, hidden from the list and unlinked from its Product")
  .option("--yes", "Archive without the confirmation prompt")
  .option("--dry-run", "Verify the Routine exists and emit the plan as JSON without archiving")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      if (isDryRun(cmd)) {
        await client.request("GET", idPath("routines", id));
        emitDryRunPlan({ action: "company.routines.archive", target: id });
        return;
      }
      if (!(await confirmed(cmd.opts().yes, `Archive Routine ${id}?`, "archive it"))) return;
      const routine = await client.request<JsonObject>("POST", idPath("routines", id, "/archive"));
      reportMutation(cmd, routine, `Archived Routine ${routineName(routine)} (${id}).`);
    } catch (err) {
      fail(cmd, err, ROUTINES_LIST);
    }
  });

// ── apply ──────────────────────────────────────────────────────────────────

const PRODUCT_KEYS = ["name", "purpose", "metadata", "sources", "routines"];
const SOURCE_KEYS = ["type", "reference", "credential_ref", "config", "id"];
const ROUTINE_KEYS = [
  "name",
  "template",
  "executor_type",
  "executor_id",
  "cron_expr",
  "timezone",
  "enabled",
  "instructions",
];

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function unknownKeys(value: JsonObject, allowed: string[], where: string): void {
  const extra = Object.keys(value).filter((k) => !allowed.includes(k));
  if (extra.length > 0) {
    throw new ConfigError(`${where}: unknown key${extra.length === 1 ? "" : "s"} ${extra.join(", ")}. Allowed: ${allowed.join(", ")}.`);
  }
}

function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * Check a setup file's shape: one Product with nested `sources` and
 * `routines`. Catches what the CLI can see (unknown keys, a missing name, a
 * bad Source type, an incomplete executor pair); the server checks the rest.
 */
export function validateSetup(doc: unknown, file: string): JsonObject {
  if (!isObject(doc)) {
    throw new ConfigError(`${file}: expected one Product as a mapping (name, purpose, metadata, sources, routines).`);
  }
  if ("id" in doc || "user_id" in doc) {
    throw new ConfigError(`${file}: remove id and user_id; setup always creates Product '${SETUP_PRODUCT_ID}'.`);
  }
  unknownKeys(doc, PRODUCT_KEYS, file);
  if (!nonBlank(doc.name)) throw new ConfigError(`${file}: name is required.`);
  if (doc.purpose !== undefined && doc.purpose !== null && typeof doc.purpose !== "string") {
    throw new ConfigError(`${file}: purpose must be a string.`);
  }
  if (doc.metadata !== undefined && !isObject(doc.metadata)) {
    throw new ConfigError(`${file}: metadata must be a mapping.`);
  }
  for (const key of ["sources", "routines"]) {
    if (doc[key] !== undefined && !Array.isArray(doc[key])) throw new ConfigError(`${file}: ${key} must be a list.`);
  }
  ((doc.sources ?? []) as unknown[]).forEach((source, i) => {
    const where = `${file}: sources[${i}]`;
    if (!isObject(source)) throw new ConfigError(`${where} must be a mapping.`);
    unknownKeys(source, SOURCE_KEYS, where);
    if (!SOURCE_TYPES.includes(source.type as (typeof SOURCE_TYPES)[number])) {
      throw new ConfigError(`${where}: type must be ${SOURCE_TYPES.join(", ")}.`);
    }
    if (!nonBlank(source.reference)) throw new ConfigError(`${where}: reference is required.`);
    if (source.config !== undefined && !isObject(source.config)) throw new ConfigError(`${where}: config must be a mapping.`);
  });
  const names = new Set<string>();
  ((doc.routines ?? []) as unknown[]).forEach((routine, i) => {
    const where = `${file}: routines[${i}]`;
    if (!isObject(routine)) throw new ConfigError(`${where} must be a mapping.`);
    if ("auto_accept" in routine) {
      throw new ConfigError(
        `${where}: setup does not take auto_accept. Apply first, then \`ixora company routines update <id> --auto-accept\`.`,
      );
    }
    unknownKeys(routine, ROUTINE_KEYS, where);
    if (!nonBlank(routine.name)) throw new ConfigError(`${where}: name is required.`);
    if (names.has(routine.name)) throw new ConfigError(`${where}: name '${routine.name}' is used twice.`);
    names.add(routine.name);
    if (routine.template !== undefined && routine.template !== null) {
      if (!TEMPLATES.includes(routine.template as (typeof TEMPLATES)[number])) {
        throw new ConfigError(`${where}: template must be ${TEMPLATES.join(", ")}.`);
      }
    } else if (!nonBlank(routine.instructions)) {
      throw new ConfigError(`${where}: instructions are required without a template.`);
    }
    if (
      routine.executor_type !== undefined &&
      routine.executor_type !== null &&
      !EXECUTOR_TYPES.includes(routine.executor_type as (typeof EXECUTOR_TYPES)[number])
    ) {
      throw new ConfigError(`${where}: executor_type must be ${EXECUTOR_TYPES.join(", ")}.`);
    }
    checkExecutorPair(routine.executor_type, routine.executor_id, `${where}: `);
  });
  return doc;
}

function readSetupFile(file: string): JsonObject {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    throw new ConfigError(`Cannot read '${file}'.`);
  }
  let doc: unknown;
  try {
    // YAML is a superset of JSON: one parser reads both.
    doc = parseYaml(raw);
  } catch (err) {
    throw new ConfigError(`${file} is not valid YAML or JSON: ${(err as Error).message.split("\n")[0]}`);
  }
  return validateSetup(doc, file);
}

/**
 * The setup Product as stored now, null when setup has not run, or undefined
 * when the caller may not read Products (apply itself needs only write scopes).
 */
async function currentSetupProduct(client: AgentOSClient): Promise<JsonObject | null | undefined> {
  try {
    return await client.request<JsonObject>("GET", path(idPath("products", SETUP_PRODUCT_ID), { include_deleted: true }));
  } catch (err) {
    if (err instanceof APIError && err.status === 404) return null;
    if (err instanceof APIError && err.status === 403) return undefined;
    throw err;
  }
}

function routineIds(product: JsonObject | null): string[] {
  const ids = product ? productMetadata(product).routine_ids : undefined;
  return Array.isArray(ids) ? ids.map(String) : [];
}

companyCommand
  .command("apply")
  .argument("<file>", "YAML or JSON file holding one Product with its sources and routines")
  .description(`Set up Product '${SETUP_PRODUCT_ID}' with its Sources and Routines from a file`)
  .option("--dry-run", "Validate the file and emit the request as JSON without calling the server")
  .action(async (file: string, _options, cmd: Command) => {
    try {
      const body = readSetupFile(file);
      if (isDryRun(cmd)) {
        emitDryRunPlan({ action: "company.apply", target: SETUP_PRODUCT_ID, payload: body });
        return;
      }
      const client = getClient(cmd);
      const table = getOutputFormat(cmd) === "table";
      // The response does not say whether setup created anything; the table
      // summary compares with the stored Product to report it.
      const before = table ? await currentSetupProduct(client) : undefined;
      const product = await client.request<JsonObject>("POST", "/company/setup", jsonBody(body));
      if (!table) printJson(product);
      if (product.deleted_at) {
        // Setup answers an archived company-setup with the row, untouched.
        writeError(
          `Product ${SETUP_PRODUCT_ID} is archived, so nothing was applied. Restore it with \`ixora company products restore ${SETUP_PRODUCT_ID}\`, then apply again.`,
        );
        process.exitCode = 1;
        return;
      }
      if (!table) return;
      const known = new Set(routineIds(before ?? null));
      const added = routineIds(product).filter((id) => !known.has(id)).length;
      const routines = `${added} new Routine${added === 1 ? "" : "s"}`;
      if (before === null) {
        writeSuccess(`Created Product ${str(product.name)} (${SETUP_PRODUCT_ID}) with ${routines}.`);
      } else if (before === undefined) {
        writeSuccess(`Applied ${file} to Product ${str(product.name)} (${SETUP_PRODUCT_ID}).`);
      } else {
        writeSuccess(
          `Product ${SETUP_PRODUCT_ID} already exists: added ${routines} and any new Sources. Existing records are never changed by apply; edit them with \`ixora company products update\` and \`ixora company routines update\`.`,
        );
      }
    } catch (err) {
      fail(cmd, err);
    }
  });

// ── pickers ────────────────────────────────────────────────────────────────

/** `products get` with no id: choose from the Products. */
function chooseProduct(cmd: Command, client: AgentOSClient): Promise<string> {
  return pickArgument(cmd, {
    what: "a Product ID",
    listCommand: PRODUCTS_LIST,
    message: "Product",
    empty: `No Products on ${instanceLabel(cmd)}. Create one first: ixora company products create`,
    load: async () =>
      pageChoices(await client.request("GET", path("/company/products", { limit: PICK_LIMIT })), "id", (p) => ({
        label: p.name,
        details: [ago(p.updated_at ?? p.created_at)],
      })),
  });
}

/** `routines get` with no id: choose from the Routines. */
function chooseRoutine(cmd: Command, client: AgentOSClient): Promise<string> {
  return pickArgument(cmd, {
    what: "a Routine ID",
    listCommand: ROUTINES_LIST,
    message: "Routine",
    empty: `No Routines on ${instanceLabel(cmd)}. Create one first: ixora company routines create`,
    load: async () =>
      pageChoices(await client.request("GET", path("/company/routines", { limit: PICK_LIMIT })), "id", (r) => ({
        label: routineName(r),
        details: [routineSchedule(r), r.enabled === false ? "paused" : ""],
      })),
  });
}
