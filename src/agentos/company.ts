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
import {
  ConfigError,
  describeError,
  handleError,
  isTimeoutError,
  sanitizeServerMessage,
} from "../lib/agentos-errors.js";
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
import { CLI_NAME } from "../lib/constants.js";
import { confirmed } from "./roles.js";

// `ixora company`: agno's Company OS routes under `/company/*` — the company
// details, its Products, the Sources each Product reads, the Routines
// (company-managed schedules) that work on a Product, and the Projects and
// Tasks that hold a Product's work. The routes exist only when the AgentOS
// runs with a company configured; otherwise every path 404s. Calls go through
// `client.request()` (no SDK resource yet).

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
const WORK_SORT = ["created_at", "updated_at"] as const;
const PROJECT_STATUSES = ["proposed", "active", "done", "cancelled"] as const;
const TASK_STATUSES = ["backlog", "ready", "in_progress", "in_review", "done", "cancelled"] as const;

/** How often `tasks start` reads the Task while its run is going. */
const TASK_POLL_MS = 3000;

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
const PROJECTS_LIST = "ixora company projects list";
const TASKS_LIST = "ixora company tasks list";

export const companyCommand = new Command("company").description(
  "Manage Company OS: company details, Products, Sources, Routines, Projects, Tasks and notes",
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
            : record === "Project not found"
              ? PROJECTS_LIST
              : record === "Task not found"
                ? TASKS_LIST
                : undefined;
    // Keep the caller's hint when it lists the same record (it may add flags).
    const hint = recordList && !listCommand?.startsWith(recordList) ? recordList : listCommand;
    const what = record === "File not found" ? "the files" : "available IDs";
    return `${record}.${hint ? ` Run \`${hint}\` to see ${what}.` : ""}`;
  }
  if (status === 409) {
    const duplicate = /^Schedule with name '([^.']*)\.(.*)' already exists$/.exec(detail);
    if (duplicate) return `A Routine named '${duplicate[2]}' already exists on Product ${duplicate[1]}.`;
    if (detail.startsWith("Wait for the run to stop")) {
      return "A run of this Routine is in progress. Wait for it to finish, then try again.";
    }
    if (/ is not archived$/.test(detail)) return `${detail}.`;
    const id = cmd.args[0] || "<id>";
    if (detail === "Routine is paused") {
      return `Routine is paused. Run \`ixora company routines resume ${id}\`, then trigger it again.`;
    }
    if (detail === "On-demand Routines cannot be paused") return `${detail}: it has no schedule to pause.`;
    if (/^Invalid task transition from /.test(detail)) {
      return `${detail}. Run \`ixora company tasks get ${id}\` to see the next steps it allows.`;
    }
    if (/^Invalid project transition from /.test(detail)) return `${detail}.`;
    if (detail.startsWith("Project has open Tasks: ")) return `${detail}. Complete or cancel them first.`;
    if (/ changed while (transitioning|updating)$/.test(detail)) return `${detail}. Run the command again.`;
    if (detail === "Accepted task scope requires a return to Backlog") {
      return `The Task is accepted, so only its title can change. Move it back with \`ixora company tasks backlog ${id}\` to change the rest.`;
    }
    const reason = taskReason(detail, id);
    if (reason !== detail) return `${reason}.`;
  }
  return null;
}

/**
 * A Task refusal as the CLI words it: agno names its cancel route where the
 * CLI has a command.
 */
function taskReason(reason: string, id: string): string {
  return /^Cancel the run with POST \/company\/runs\/[^ ]+\/cancel to leave In progress$/.test(reason)
    ? `A run of this Task is live. Cancel it with \`ixora company tasks cancel-run ${id}\` to leave In progress`
    : reason;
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
  .description("Restore an archived Product with the Projects and Tasks its archive took (an admin, when that took other users' records)")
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
    "What to read: a GitHub HTTPS URL or absolute path (git), a file path (markdown), an http(s) URL (website). A path on the server needs an admin (required)",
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
      reportMutation(
        cmd,
        { source_id: id, action: "removed" },
        `Removed Source ${id}. Bring it back with \`${CLI_NAME} company sources restore ${id}\`.`,
      );
    } catch (err) {
      fail(cmd, err, SOURCES_LIST);
    }
  });

sourcesCommand
  .command("restore")
  .argument("<id>", "Source ID")
  .description("Restore a removed Source")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const source = await getClient(cmd).request<JsonObject>("POST", idPath("sources", id, "/restore"));
      reportMutation(cmd, source, `Restored Source ${id}.`);
    } catch (err) {
      fail(cmd, err, `${SOURCES_LIST} --include-deleted`);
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
      reportMutation(
        cmd,
        routine,
        `Archived Routine ${routineName(routine)} (${id}). Bring it back with \`${CLI_NAME} company routines restore ${id}\`.`,
      );
    } catch (err) {
      fail(cmd, err, ROUTINES_LIST);
    }
  });

routinesCommand
  .command("restore")
  .argument("<id>", "Routine ID")
  .description("Restore an archived Routine; a scheduled one stays paused until resumed")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const routine = await getClient(cmd).request<JsonObject>("POST", idPath("routines", id, "/restore"));
      reportMutation(cmd, routine, `Restored Routine ${routineName(routine)} (${id}).`);
    } catch (err) {
      fail(cmd, err, `${ROUTINES_LIST} --include-deleted`);
    }
  });

// ── projects ───────────────────────────────────────────────────────────────

const projectsCommand = companyCommand
  .command("projects")
  .description("Manage Projects: the outcomes a Product's Tasks work toward");

/**
 * `--target-date`: a date (2026-12-31), epoch seconds (9 or more digits, so
 * 20261231 is not read as a 1970 date), or '' to clear it.
 */
function targetDate(raw: string): number | null {
  if (raw === "") return null;
  if (/^\d{9,}$/.test(raw)) return Number(raw);
  const ms = /^\d+$/.test(raw) ? Number.NaN : Date.parse(raw);
  if (Number.isNaN(ms)) throw new ConfigError("--target-date must be a date such as 2026-12-31, or epoch seconds.");
  return Math.floor(ms / 1000);
}

function taskCounts(record: JsonObject): string {
  const tasks = ((record.counts as JsonObject | undefined)?.tasks ?? {}) as JsonObject;
  return TASK_STATUSES.map((k) => `${k} ${str(tasks[k] ?? 0)}`).join(" · ");
}

function outputProject(cmd: Command, project: JsonObject): void {
  if (getOutputFormat(cmd) !== "table") {
    outputDetail(cmd, project, { labels: [], keys: [] });
    return;
  }
  outputDetail(
    cmd,
    {
      id: str(project.id),
      name: str(project.name),
      product_id: str(project.product_id),
      status: str(project.status),
      outcome: str(project.outcome),
      target_date: time(project.target_date),
      tasks: taskCounts(project),
      user_id: str(project.user_id),
      created_at: time(project.created_at),
      updated_at: time(project.updated_at),
      deleted_at: time(project.deleted_at),
    },
    {
      labels: ["ID", "Name", "Product", "Status", "Outcome", "Target date", "Tasks", "Created by", "Created", "Updated", "Archived"],
      keys: ["id", "name", "product_id", "status", "outcome", "target_date", "tasks", "user_id", "created_at", "updated_at", "deleted_at"],
    },
  );
}

projectsCommand
  .command("list")
  .description("List Projects of active Products")
  .option("--product <id>", "Only this Product's Projects")
  .addOption(new Option("--status <status>", "Only Projects in this status").choices(PROJECT_STATUSES))
  .option("--include-deleted", "Include archived Projects")
  .addOption(new Option("--sort-by <field>", "Sort field").choices(WORK_SORT))
  .addOption(new Option("--sort-order <order>", "Sort order").choices(["asc", "desc"]))
  .option("--limit <n>", "Results per page", parsePositiveInt, 20)
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .action(async (_options, cmd: Command) => {
    try {
      const opts = cmd.opts();
      const result = await getClient(cmd).request<Page>(
        "GET",
        path("/company/projects", {
          product_id: opts.product,
          status: opts.status,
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
              product_id: str(p.product_id),
              status: str(p.status),
              open_tasks: String(openTasks(p)),
              target_date: time(p.target_date),
              archived: p.deleted_at ? "yes" : "",
              updated_at: time(p.updated_at ?? p.created_at),
            }))
          : data;
      await outputList(cmd, rows, {
        columns: ["ID", "NAME", "PRODUCT", "STATUS", "OPEN TASKS", "TARGET", "ARCHIVED", "UPDATED"],
        keys: ["id", "name", "product_id", "status", "open_tasks", "target_date", "archived", "updated_at"],
        meta: result.meta,
      });
    } catch (err) {
      fail(cmd, err);
    }
  });

projectsCommand
  .command("get")
  .argument("[id]", "Project ID; omit it to choose in a terminal")
  .description("Show a Project with its task counts")
  .option("--include-deleted", "Find the Project even when archived")
  .action(async (idArg: string | undefined, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      const id = idArg ?? (await chooseProject(cmd, client));
      const project = await client.request<JsonObject>(
        "GET",
        path(idPath("projects", id), { include_deleted: cmd.opts().includeDeleted }),
      );
      outputProject(cmd, project);
    } catch (err) {
      fail(cmd, err, PROJECTS_LIST);
    }
  });

projectsCommand
  .command("create")
  .description("Propose a Project on a Product (approve it before its Tasks can run)")
  .requiredOption("--product <id>", "Product ID (required)")
  .requiredOption("--name <name>", "Project name (required)")
  .option("--outcome <text>", "What the Project delivers")
  .option("--target-date <date>", "Target date, such as 2026-12-31, or epoch seconds")
  .action(async (_options, cmd: Command) => {
    try {
      const opts = cmd.opts<{ product: string; name: string; outcome?: string; targetDate?: string }>();
      if (opts.name.trim() === "") throw new ConfigError("--name must not be blank.");
      const body: JsonObject = { product_id: opts.product, name: opts.name };
      if (opts.outcome !== undefined) body.outcome = opts.outcome;
      if (opts.targetDate !== undefined) body.target_date = targetDate(opts.targetDate);
      const project = await getClient(cmd).request<JsonObject>("POST", "/company/projects", jsonBody(body));
      reportMutation(cmd, project, `Created Project ${str(project.name)} (${str(project.id)}), status ${str(project.status)}.`);
    } catch (err) {
      fail(cmd, err, PRODUCTS_LIST);
    }
  });

projectsCommand
  .command("update")
  .argument("<id>", "Project ID")
  .description("Change a Project's name, outcome or target date")
  .option("--name <name>", "Project name")
  .option("--outcome <text>", "What the Project delivers; '' clears it")
  .option("--target-date <date>", "Target date, such as 2026-12-31, or epoch seconds; '' clears it")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const opts = cmd.opts<{ name?: string; outcome?: string; targetDate?: string }>();
      const body: JsonObject = {};
      if (opts.name !== undefined) {
        if (opts.name.trim() === "") throw new ConfigError("--name must not be blank.");
        body.name = opts.name;
      }
      if (opts.outcome !== undefined) body.outcome = opts.outcome === "" ? null : opts.outcome;
      if (opts.targetDate !== undefined) body.target_date = targetDate(opts.targetDate);
      if (Object.keys(body).length === 0) {
        throw new ConfigError("Nothing to change: pass --name, --outcome and/or --target-date.");
      }
      const project = await getClient(cmd).request<JsonObject>("PATCH", idPath("projects", id), jsonBody(body));
      reportMutation(cmd, project, `Updated Project ${str(project.name)} (${id}).`);
    } catch (err) {
      fail(cmd, err, PROJECTS_LIST);
    }
  });

/** POST a Project transition and report the Project's new status. */
async function transitionProject(cmd: Command, id: string, target: string, reason: string): Promise<void> {
  const project = await getClient(cmd).request<JsonObject>(
    "POST",
    idPath("projects", id, "/transitions"),
    jsonBody({ target, reason }),
  );
  reportMutation(cmd, project, `Project ${str(project.name)} (${id}) is ${str(project.status)}.`);
}

for (const [verb, target, description, reason] of [
  ["approve", "active", "Approve a proposed Project, so its Tasks can run", "Approved"],
  ["complete", "done", "Complete an active Project (refused while a Task is open)", "Completed"],
] as const) {
  projectsCommand
    .command(verb)
    .argument("<id>", "Project ID")
    .description(description)
    .option("--reason <text>", `Why, recorded on the Project (default: '${reason}')`)
    .action(async (id: string, _options, cmd: Command) => {
      try {
        await transitionProject(cmd, id, target, cmd.opts().reason ?? reason);
      } catch (err) {
        fail(cmd, err, PROJECTS_LIST);
      }
    });
}

projectsCommand
  .command("cancel")
  .argument("<id>", "Project ID")
  .description("Cancel a Project; a cancelled Project cannot be reopened and its Tasks cannot run")
  .option("--reason <text>", "Why, recorded on the Project (default: 'Cancelled')")
  .option("--yes", "Cancel without the confirmation prompt")
  .option("--dry-run", "Verify the Project exists and emit the plan as JSON without cancelling")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      if (isDryRun(cmd)) {
        await client.request("GET", idPath("projects", id));
        emitDryRunPlan({ action: "company.projects.cancel", target: id });
        return;
      }
      if (!(await confirmed(cmd.opts().yes, `Cancel Project ${id}? It cannot be reopened.`, "cancel it"))) return;
      await transitionProject(cmd, id, "cancelled", cmd.opts().reason ?? "Cancelled");
    } catch (err) {
      fail(cmd, err, PROJECTS_LIST);
    }
  });

projectsCommand
  .command("delete")
  .argument("<id>", "Project ID")
  .description("Archive a Project with its Tasks (refused while a Task is active)")
  .option("--yes", "Archive without the confirmation prompt")
  .option("--dry-run", "Verify the Project exists and emit the plan as JSON without archiving")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      if (isDryRun(cmd)) {
        await client.request("GET", idPath("projects", id));
        emitDryRunPlan({ action: "company.projects.delete", target: id });
        return;
      }
      if (!(await confirmed(cmd.opts().yes, `Archive Project ${id} with its Tasks?`, "archive it"))) return;
      await client.request("DELETE", idPath("projects", id));
      reportMutation(cmd, { project_id: id, action: "archived" }, `Archived Project ${id}.`);
    } catch (err) {
      const refusal = activeTasksRefusal(err);
      if (refusal) {
        writeError(refusal);
        process.exitCode = 1;
        return;
      }
      fail(cmd, err, PROJECTS_LIST);
    }
  });

projectsCommand
  .command("restore")
  .argument("<id>", "Project ID")
  .description("Restore an archived Project with the Tasks its archive took (an admin, when that took other users' records)")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const project = await getClient(cmd).request<JsonObject>("POST", idPath("projects", id, "/restore"));
      reportMutation(cmd, project, `Restored Project ${str(project.name)} (${id}).`);
    } catch (err) {
      fail(cmd, err, `${PROJECTS_LIST} --include-deleted`);
    }
  });

// ── tasks ──────────────────────────────────────────────────────────────────

const tasksCommand = companyCommand
  .command("tasks")
  .description("Manage Tasks: the units of work a Project's runs carry out");

interface TransitionOption {
  target?: string;
  allowed?: boolean;
  reason?: string | null;
}

/** The command that moves a Task in `status` to `target`. */
function taskVerb(status: string, target: string): string {
  switch (target) {
    case "ready":
      return status === "in_review" ? "revise" : "accept";
    case "in_progress":
      return "start";
    case "in_review":
      return "review";
    case "done":
      return "complete";
    case "cancelled":
      return "cancel";
    default:
      return target; // backlog
  }
}

function transitionOptions(task: JsonObject): TransitionOption[] {
  return Array.isArray(task.allowed_transitions) ? (task.allowed_transitions as TransitionOption[]) : [];
}

/** The Task's allowed next steps as the commands that take them. */
function nextSteps(task: JsonObject): string {
  return transitionOptions(task)
    .filter((o) => o.allowed)
    .map((o) => taskVerb(str(task.status), str(o.target)))
    .join(", ");
}

function blockedSteps(task: JsonObject): string {
  return transitionOptions(task)
    .filter((o) => !o.allowed)
    .map((o) => `${taskVerb(str(task.status), str(o.target))} (${taskReason(str(o.reason), str(task.id))})`)
    .join("\n");
}

function executorLabel(task: JsonObject): string {
  return task.executor_type && task.executor_id ? `${str(task.executor_type)}:${str(task.executor_id)}` : "";
}

function lastRun(task: JsonObject): JsonObject | null {
  return (task.last_run ?? null) as JsonObject | null;
}

const RESULT_MAX = 500;

function resultSummary(task: JsonObject): string {
  const result = (task.result ?? null) as JsonObject | null;
  if (!result) return "";
  const raw = typeof result.content === "string" ? result.content : JSON.stringify(result.content ?? "");
  const content = raw.length > RESULT_MAX ? `${raw.slice(0, RESULT_MAX)}… (-o json has all of it)` : raw;
  return [str(result.status), content].filter((part) => part !== "").join(": ");
}

function outputTask(cmd: Command, task: JsonObject): void {
  if (getOutputFormat(cmd) !== "table") {
    outputDetail(cmd, task, { labels: [], keys: [] });
    return;
  }
  const run = lastRun(task);
  outputDetail(
    cmd,
    {
      id: str(task.id),
      title: str(task.title),
      product_id: str(task.product_id),
      project_id: str(task.project_id),
      status: str(task.status),
      executor: executorLabel(task),
      brief: str(task.brief),
      last_run: run
        ? [str(run.status), str(run.run_id) && `run ${str(run.run_id)}`, ago(run.triggered_at)]
            .filter((part) => part !== "")
            .join(" · ")
        : "",
      run_error: run?.error ? sanitizeServerMessage(str(run.error)) : "",
      result: resultSummary(task),
      session_id: str(task.session_id),
      next_steps: nextSteps(task),
      blocked: blockedSteps(task),
      accepted_by: str(task.accepted_by),
      user_id: str(task.user_id),
      created_at: time(task.created_at),
      updated_at: time(task.updated_at),
      deleted_at: time(task.deleted_at),
    },
    {
      labels: [
        "ID",
        "Title",
        "Product",
        "Project",
        "Status",
        "Executor",
        "Brief",
        "Last run",
        "Run error",
        "Result",
        "Session ID",
        "Next steps",
        "Blocked",
        "Accepted by",
        "Created by",
        "Created",
        "Updated",
        "Archived",
      ],
      keys: [
        "id",
        "title",
        "product_id",
        "project_id",
        "status",
        "executor",
        "brief",
        "last_run",
        "run_error",
        "result",
        "session_id",
        "next_steps",
        "blocked",
        "accepted_by",
        "user_id",
        "created_at",
        "updated_at",
        "deleted_at",
      ],
    },
  );
}

tasksCommand
  .command("list")
  .description("List Tasks of active Products and Projects")
  .option("--product <id>", "Only this Product's Tasks")
  .option("--project <id>", "Only this Project's Tasks")
  .addOption(new Option("--status <status>", "Only Tasks in this status").choices(TASK_STATUSES))
  .option("--failed", "Only In progress Tasks whose last run failed or was cancelled")
  .option("--include-deleted", "Include archived Tasks")
  .addOption(new Option("--sort-by <field>", "Sort field").choices(WORK_SORT))
  .addOption(new Option("--sort-order <order>", "Sort order").choices(["asc", "desc"]))
  .option("--limit <n>", "Results per page", parsePositiveInt, 20)
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .action(async (_options, cmd: Command) => {
    try {
      const opts = cmd.opts();
      const result = await getClient(cmd).request<Page>(
        "GET",
        path("/company/tasks", {
          product_id: opts.product,
          project_id: opts.project,
          status: opts.status,
          failed: opts.failed,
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
          ? data.map((t) => ({
              id: str(t.id),
              title: str(t.title),
              project_id: str(t.project_id),
              status: str(t.status),
              executor: executorLabel(t),
              last_run: str(lastRun(t)?.status),
              archived: t.deleted_at ? "yes" : "",
              updated_at: time(t.updated_at ?? t.created_at),
            }))
          : data;
      await outputList(cmd, rows, {
        columns: ["ID", "TITLE", "PROJECT", "STATUS", "EXECUTOR", "LAST RUN", "ARCHIVED", "UPDATED"],
        keys: ["id", "title", "project_id", "status", "executor", "last_run", "archived", "updated_at"],
        meta: result.meta,
      });
    } catch (err) {
      fail(cmd, err);
    }
  });

tasksCommand
  .command("get")
  .argument("[id]", "Task ID; omit it to choose in a terminal")
  .description("Show a Task: status, executor, last run, result and the next steps it allows")
  .option("--include-deleted", "Find the Task even when archived")
  .action(async (idArg: string | undefined, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      const id = idArg ?? (await chooseTask(cmd, client));
      const task = await client.request<JsonObject>(
        "GET",
        path(idPath("tasks", id), { include_deleted: cmd.opts().includeDeleted }),
      );
      outputTask(cmd, task);
    } catch (err) {
      fail(cmd, err, TASKS_LIST);
    }
  });

tasksCommand
  .command("create")
  .description("Propose a Task in a Project; it starts in Backlog")
  .requiredOption("--product <id>", "Product ID (required)")
  .requiredOption("--project <id>", "Project ID, in the same Product (required)")
  .requiredOption("--title <title>", "Task title (required)")
  .option("--brief <text>", "What the run should do")
  .action(async (_options, cmd: Command) => {
    try {
      const opts = cmd.opts<{ product: string; project: string; title: string; brief?: string }>();
      if (opts.title.trim() === "") throw new ConfigError("--title must not be blank.");
      const body: JsonObject = { product_id: opts.product, project_id: opts.project, title: opts.title };
      if (opts.brief !== undefined) body.brief = opts.brief;
      const task = await getClient(cmd).request<JsonObject>("POST", "/company/tasks", jsonBody(body));
      reportMutation(cmd, task, `Created Task ${str(task.title)} (${str(task.id)}) in Backlog.`);
    } catch (err) {
      fail(cmd, err, PROJECTS_LIST);
    }
  });

tasksCommand
  .command("update")
  .argument("<id>", "Task ID")
  .description("Change a Task's title, brief or Project (outside Backlog only the title)")
  .option("--title <title>", "Task title")
  .option("--brief <text>", "What the run should do; '' clears it")
  .option("--project <id>", "Move the Task to another Project of its Product")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const opts = cmd.opts<{ title?: string; brief?: string; project?: string }>();
      const body: JsonObject = {};
      if (opts.title !== undefined) {
        if (opts.title.trim() === "") throw new ConfigError("--title must not be blank.");
        body.title = opts.title;
      }
      if (opts.brief !== undefined) body.brief = opts.brief === "" ? null : opts.brief;
      if (opts.project !== undefined) body.project_id = opts.project;
      if (Object.keys(body).length === 0) {
        throw new ConfigError("Nothing to change: pass --title, --brief and/or --project.");
      }
      const task = await getClient(cmd).request<JsonObject>("PATCH", idPath("tasks", id), jsonBody(body));
      reportMutation(cmd, task, `Updated Task ${str(task.title)} (${id}).`);
    } catch (err) {
      fail(cmd, err, TASKS_LIST);
    }
  });

/** Executor flags come as a pair, or not at all. */
function executorBody(opts: { executorType?: string; executorId?: string }, without: string): JsonObject | undefined {
  if ((opts.executorType === undefined) !== (opts.executorId === undefined)) {
    throw new ConfigError(`Give --executor-type and --executor-id together, or leave both out to ${without}.`);
  }
  return opts.executorType === undefined
    ? undefined
    : { executor_type: opts.executorType, executor_id: opts.executorId };
}

/**
 * Move a Task to `target`: read it first, so a move its `allowed_transitions`
 * refuses fails with the server's reason and the steps it does allow.
 * `refuse` names why this verb does not apply to the Task's status (accept
 * and revise both move to Ready, from different statuses), or returns null.
 */
async function moveTask(
  cmd: Command,
  id: string,
  target: string,
  reason: string,
  extra: JsonObject = {},
  refuse: (status: string, steps: string) => string | null = () => null,
): Promise<void> {
  const client = getClient(cmd);
  const task = await client.request<JsonObject>("GET", idPath("tasks", id));
  const status = str(task.status);
  const steps = nextSteps(task);
  const refusal = refuse(status, steps ? ` Next steps it allows: ${steps}.` : "");
  if (refusal !== null) throw new ConfigError(refusal);
  const option = transitionOptions(task).find((o) => o.target === target);
  if (!option?.allowed) {
    const why = option ? taskReason(str(option.reason), id) : `it is ${status}`;
    throw new ConfigError(
      `Cannot ${taskVerb(status, target)} Task ${id}: ${why}.${steps ? ` Next steps it allows: ${steps}.` : ""}`,
    );
  }
  let moved: JsonObject;
  try {
    moved = await client.request<JsonObject>(
      "POST",
      idPath("tasks", id, "/transitions"),
      jsonBody({ target, reason, ...extra }),
    );
  } catch (err) {
    // `allowed_transitions` does not check the Project; these refusals do.
    if (err instanceof APIError && err.status === 409) {
      const detail = sanitizeServerMessage(err.message).trim();
      if (detail.startsWith("Project approval is required")) {
        throw new ConfigError(
          `Task ${id}'s Project is proposed. Approve it first with \`ixora company projects approve ${str(task.project_id)}\`.`,
        );
      }
      if (detail === "Cannot change Task status in a cancelled Project") {
        throw new ConfigError(`Task ${id}'s Project is cancelled, so the Task can only be cancelled.`);
      }
    }
    throw err;
  }
  const executor = target === "ready" ? ` on ${executorLabel(moved)}` : "";
  reportMutation(cmd, moved, `Task ${str(moved.title)} (${id}) is ${str(moved.status)}${executor}.`);
}

tasksCommand
  .command("accept")
  .argument("<id>", "Task ID")
  .description("Accept a Task into Ready, naming its executor (default: its own, else Mini Agent)")
  .addOption(new Option("--executor-type <type>", "Executor kind (with --executor-id)").choices(EXECUTOR_TYPES))
  .option("--executor-id <id>", "Agent, team or workflow that runs it")
  .option("--reason <text>", "Why, recorded on the Task (default: 'Accepted')")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const opts = cmd.opts();
      const executor = executorBody(opts, "use the Task's executor, or Mini Agent when it has none");
      await moveTask(cmd, id, "ready", opts.reason ?? "Accepted", executor, (status) =>
        status === "in_review"
          ? `Task ${id} is in review. Send it back with \`ixora company tasks revise ${id} --reason '<feedback>'\`.`
          : null,
      );
    } catch (err) {
      fail(cmd, err, TASKS_LIST);
    }
  });

tasksCommand
  .command("revise")
  .argument("<id>", "Task ID")
  .description("Send an In review Task back to Ready; the reason is the feedback its next run acts on")
  .requiredOption("--reason <text>", "Review feedback for the next run (required)")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      await moveTask(cmd, id, "ready", cmd.opts().reason, {}, (status, steps) =>
        status === "in_review"
          ? null
          : `Cannot revise Task ${id}: it is ${status}, and revise sends an In review Task back to Ready.${steps}`,
      );
    } catch (err) {
      fail(cmd, err, TASKS_LIST);
    }
  });

for (const [verb, target, description, reason] of [
  ["review", "in_review", "Move a Task to In review (needs an earlier run unless it is In progress)", "Moved to review"],
  ["complete", "done", "Complete a Task (needs an earlier run unless it is In review)", "Completed"],
  ["cancel", "cancelled", "Cancel a Task (it can be moved back later)", "Cancelled"],
  ["backlog", "backlog", "Move a Task back to Backlog; this clears its executor and acceptance", "Returned to Backlog"],
] as const) {
  tasksCommand
    .command(verb)
    .argument("<id>", "Task ID")
    .description(description)
    .option("--reason <text>", `Why, recorded on the Task (default: '${reason}')`)
    .action(async (id: string, _options, cmd: Command) => {
      try {
        await moveTask(cmd, id, target, cmd.opts().reason ?? reason);
      } catch (err) {
        fail(cmd, err, TASKS_LIST);
      }
    });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The CLI's wording for a refused `tasks start`, or null to leave it to
 * `fail`. `task` is the Task as read before the start.
 */
function startRefusal(err: unknown, id: string, task: JsonObject): string | null {
  if (!(err instanceof APIError) || err.status !== 409) return null;
  // Unshortened: ixora's detail ends with `Run: <bind commands>`.
  if (err.errorId === "bindings_required") return err.message;
  const detail = sanitizeServerMessage(err.message).trim();
  const status = str(task.status);
  switch (detail) {
    case "Only a Backlog Task takes an executor when its run starts":
      return `The executor is chosen when a Backlog Task is accepted or starts, and Task ${id} is ${status} on ${executorLabel(task) || "its executor"}. Run \`ixora company tasks start ${id}\` without --executor-type and --executor-id, or move it back with \`ixora company tasks backlog ${id}\` to choose another.`;
    case "Only accepted work can be started":
      return status === "backlog"
        ? `Task ${id} is in Backlog. Accept it first with \`ixora company tasks accept ${id}\`, or name its executor: \`ixora company tasks start ${id} --executor-type agent --executor-id <id>\`.`
        : `Task ${id} is ${status}. Accept it again with \`ixora company tasks accept ${id}\`, then start it.`;
    case "Approve the Project before starting Task work":
      return `Task ${id}'s Project is proposed. Approve it first with \`ixora company projects approve ${str(task.project_id)}\`.`;
    case "Request revisions before starting another successful attempt":
      return `Task ${id}'s last run completed and the Task is ${status}. Move it to review with \`ixora company tasks review ${id}\`, then start or revise it.`;
    case "The previous Task run is still active":
      return `Task ${id}'s earlier run is still being released from the queue. Start it again in a few seconds; \`ixora company tasks get ${id}\` shows its last run.`;
    default:
      return null;
  }
}

/**
 * Read the Task until the run `runId` settles: exit 0 once the run completed
 * and its result is saved (the Task has left In progress), 1 when the run
 * fails, is cancelled or another run replaced it, 4 when the run pauses for
 * approval (like `routines trigger`).
 */
async function waitForTask(cmd: Command, client: AgentOSClient, id: string, runId: string): Promise<void> {
  for (;;) {
    const task = await client.request<JsonObject>("GET", idPath("tasks", id));
    const status = str(task.status);
    const run = lastRun(task);
    const runStatus = str(run?.status).toUpperCase();
    const title = str(task.title);
    if (run !== null && str(run.run_id) !== runId) {
      outputTask(cmd, task);
      writeError(
        `Run ${runId} is no longer Task ${title}'s last run: run ${str(run.run_id)} started after it. See both with \`ixora company tasks runs ${id}\`.`,
      );
      process.exitCode = 1;
      return;
    }
    const ours = run !== null;
    if (ours && runStatus === "COMPLETED" && status !== "in_progress") {
      outputTask(cmd, task);
      if (getOutputFormat(cmd) === "table") writeSuccess(`Task ${title} run completed; the Task is ${status}.`);
      return;
    }
    if (ours && (runStatus === "ERROR" || runStatus === "CANCELLED")) {
      outputTask(cmd, task);
      const reason = run?.error ? `: ${sanitizeServerMessage(str(run.error))}` : "";
      writeError(`Task ${title} run ${runStatus === "ERROR" ? "failed" : "was cancelled"}${reason}`.replace(/\.?$/, "."));
      process.exitCode = 1;
      return;
    }
    if (ours && runStatus === "PAUSED") {
      outputTask(cmd, task);
      process.stderr.write(`${chalk.yellow(`Task ${title} run is waiting for approval.`)}\n`);
      const kind = str(task.executor_type);
      if (kind === "agent" || kind === "team" || kind === "workflow") {
        const executorId = str(task.executor_id);
        const sessionId = str(run?.session_id) || str(task.session_id) || null;
        try {
          const executorRun = await pollBackgroundRun(client, kind, executorId, runId, sessionId);
          // Indexed so `<plural> runs <run_id>` shows and polls it, as for a Routine run.
          trackBackgroundRun(kind, executorId, runId, sessionId, "PAUSED", `Task ${title}`);
          surfacePausedRun(kind, executorId, runId, sessionId, executorRun);
        } catch (err) {
          writeError(`Could not read the paused run ${runId}: ${describeError(err, urlContext(cmd)).message}`);
        }
      }
      process.exitCode = EXIT_CODE_PAUSED;
      return;
    }
    // In progress until the run's result is saved.
    if (status !== "in_progress") {
      outputTask(cmd, task);
      writeError(`Task ${title} is ${status} and run ${runId} reads ${runStatus || "no status"}.`);
      process.exitCode = 1;
      return;
    }
    process.stderr.write(chalk.dim(`[poll] task=${status}  run=${runStatus || "PENDING"}\n`));
    await sleep(TASK_POLL_MS);
  }
}

tasksCommand
  .command("start")
  .argument("<id>", "Task ID")
  .description(
    "Start a run and wait for it: a Ready Task, a Backlog Task with an executor, an In review Task again, or a retry of an In progress Task whose last run failed or was cancelled; a run that is going is joined",
  )
  .addOption(
    new Option("--executor-type <type>", "Executor kind (with --executor-id); only for a Backlog Task").choices(
      EXECUTOR_TYPES,
    ),
  )
  .option("--executor-id <id>", "Agent, team or workflow that runs it; accepts a Backlog Task onto it")
  .option("--no-wait", "Return once the run is queued, without waiting for it")
  .option("--dry-run", "Verify the Task exists and emit the plan as JSON without starting it")
  .action(async (id: string, _options, cmd: Command) => {
    let task: JsonObject | undefined;
    try {
      const opts = cmd.opts();
      const executor = executorBody(opts, "use the Task's executor");
      const client = getClient(cmd);
      // Read first: a 404 surfaces before the start, and refusals name its state.
      task = await client.request<JsonObject>("GET", idPath("tasks", id));
      if (isDryRun(cmd)) {
        emitDryRunPlan({ action: "company.tasks.start", target: id, ...(executor ? { payload: executor } : {}) });
        return;
      }
      const start = await client.request<JsonObject>("POST", idPath("tasks", id, "/runs"), jsonBody(executor ?? {}));
      const runId = str(start.run_id);
      if (!opts.wait) {
        reportMutation(
          cmd,
          start,
          `Task ${str(task.title)} run ${runId} is ${str(start.status)}. Follow it with \`ixora company tasks get ${id}\`.`,
        );
        return;
      }
      try {
        await waitForTask(cmd, client, id, runId);
      } catch (err) {
        // The run started: say so, rather than report a plain failure.
        const d = describeError(err, urlContext(cmd));
        writeError(
          `Stopped waiting for run ${runId}: ${d.message} The run keeps going on the server; follow it with \`ixora company tasks get ${id}\`.`,
        );
        process.exitCode = d.exitCode;
      }
    } catch (err) {
      const refusal = task ? startRefusal(err, id, task) : null;
      if (refusal) {
        writeError(refusal);
        process.exitCode = 1;
        return;
      }
      fail(cmd, err, TASKS_LIST);
    }
  });

tasksCommand
  .command("cancel-run")
  .argument("<id>", "Task ID")
  .description("Cancel the Task's live run (the Task stays where it is; move it after)")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      const task = await client.request<JsonObject>("GET", idPath("tasks", id));
      const run = lastRun(task);
      if (!run || !["PENDING", "RUNNING", "PAUSED"].includes(str(run.status).toUpperCase())) {
        throw new ConfigError(`Task ${id} has no live run${run ? ` (its last run is ${str(run.status)})` : ""}.`);
      }
      const runId = str(run.run_id);
      await client.request("POST", `/company/runs/${encodeURIComponent(runId)}/cancel`);
      reportMutation(cmd, { task_id: id, run_id: runId, action: "cancelled" }, `Cancelled run ${runId} of Task ${str(task.title)}.`);
    } catch (err) {
      fail(cmd, err, TASKS_LIST);
    }
  });

tasksCommand
  .command("runs")
  .argument("<id>", "Task ID")
  .description("List the runs of a Task's session, one or more per attempt")
  .option("--limit <n>", "Results per page", parsePositiveInt, 20)
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const opts = cmd.opts();
      const result = await getClient(cmd).request<Page>(
        "GET",
        path(idPath("tasks", id, "/runs"), { limit: opts.limit, page: opts.page }),
      );
      const data = result.data ?? [];
      const rows =
        getOutputFormat(cmd) === "table"
          ? data.map((r) => ({
              run_id: str(r.run_id),
              run_type: str(r.run_type),
              executor: str(r.agent_id ?? r.team_id ?? r.workflow_id),
              status: str(r.status),
              created_at: time(r.created_at),
              updated_at: time(r.updated_at),
            }))
          : data;
      await outputList(cmd, rows, {
        columns: ["RUN ID", "TYPE", "EXECUTOR", "STATUS", "CREATED", "UPDATED"],
        keys: ["run_id", "run_type", "executor", "status", "created_at", "updated_at"],
        meta: result.meta,
      });
    } catch (err) {
      fail(cmd, err, TASKS_LIST);
    }
  });

tasksCommand
  .command("files")
  .argument("[id]", "Task ID; omit it to choose in a terminal")
  .description("List the files a Task's runs wrote")
  .option("--limit <n>", "Results per page (at most 200)", parsePositiveInt, 20)
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .action(async (id: string | undefined, _options, cmd: Command) => {
    await listFiles(cmd, (client) => taskFolder(cmd, client, id), TASKS_LIST);
  });

tasksCommand
  .command("file")
  .argument("[id]", "Task ID; omit it to choose in a terminal")
  .argument("[path]", "File path, as `tasks files` lists it; omit it to choose in a terminal")
  .description("Print one of a Task's files")
  .option("--offset <n>", "Read one part from this character offset, not the whole file", parseNonNegativeInt)
  .action(async (id: string | undefined, filePath: string | undefined, _options, cmd: Command) => {
    await readFile(cmd, (client) => taskFolder(cmd, client, id), filePath, TASKS_LIST);
  });

tasksCommand
  .command("delete")
  .argument("<id>", "Task ID")
  .description("Archive a Task (refused while its run is live)")
  .option("--yes", "Archive without the confirmation prompt")
  .option("--dry-run", "Verify the Task exists and emit the plan as JSON without archiving")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      // The server archives a Task whose run is live, and the run's result is
      // then not saved on it.
      const task = await client.request<JsonObject>("GET", idPath("tasks", id));
      if (["PENDING", "RUNNING", "PAUSED"].includes(str(lastRun(task)?.status).toUpperCase())) {
        throw new ConfigError(`Task ${id} has a live run. Cancel it first with \`ixora company tasks cancel-run ${id}\`.`);
      }
      if (isDryRun(cmd)) {
        emitDryRunPlan({ action: "company.tasks.delete", target: id });
        return;
      }
      if (!(await confirmed(cmd.opts().yes, `Archive Task ${id}?`, "archive it"))) return;
      await client.request("DELETE", idPath("tasks", id));
      reportMutation(cmd, { task_id: id, action: "archived" }, `Archived Task ${id}.`);
    } catch (err) {
      fail(cmd, err, TASKS_LIST);
    }
  });

tasksCommand
  .command("restore")
  .argument("<id>", "Task ID")
  .description("Restore an archived Task")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const task = await getClient(cmd).request<JsonObject>("POST", idPath("tasks", id, "/restore"));
      reportMutation(cmd, task, `Restored Task ${str(task.title)} (${id}).`);
    } catch (err) {
      fail(cmd, err, `${TASKS_LIST} --include-deleted`);
    }
  });

// ── files: a Task's folder and the shared notes ────────────────────────────

/** Encode each segment of a path inside a folder, keeping the slashes. */
function encodePath(filePath: string): string {
  return filePath.split("/").map(encodeURIComponent).join("/");
}

function parseNonNegativeInt(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new ConfigError(`--offset must be a whole number, 0 or more.`);
  return n;
}

/** A bare 404 here is a server before agno 3.2.1, which has Company OS but not these routes. */
function failFiles(cmd: Command, err: unknown, listCommand?: string): never {
  if (err instanceof APIError && err.status === 404 && sanitizeServerMessage(err.message).trim() === "Not Found") {
    writeError(
      `${instanceLabel(cmd)} does not serve Company files: its AgentOS needs agno 3.2.1 or later, with a company configured.`,
    );
    process.exitCode = 1;
    process.exit();
  }
  fail(cmd, err, listCommand);
}

/** A folder of the file tree: its route and the command that lists its files. */
interface Folder {
  url: string;
  listCommand: string;
  empty: string;
}

async function taskFolder(cmd: Command, client: AgentOSClient, id: string | undefined): Promise<Folder> {
  const taskId = id ?? (await chooseTask(cmd, client));
  return {
    url: idPath("tasks", taskId, "/files"),
    listCommand: `ixora company tasks files ${taskId}`,
    empty: `Task ${taskId} has no files yet.`,
  };
}

const NOTES_FOLDER: Folder = {
  url: "/company/notes",
  listCommand: "ixora company notes list",
  empty: `There are no shared notes yet.`,
};

async function listFiles(
  cmd: Command,
  folder: (client: AgentOSClient) => Promise<Folder>,
  listCommand?: string,
): Promise<void> {
  try {
    const opts = cmd.opts();
    const client = getClient(cmd);
    const { url } = await folder(client);
    const result = await client.request<Page>("GET", path(url, { limit: opts.limit, page: opts.page }));
    const data = result.data ?? [];
    const rows =
      getOutputFormat(cmd) === "table"
        ? data.map((f) => ({
            path: str(f.path),
            size_bytes: str(f.size_bytes),
            version: str(f.version),
            updated_at: time(f.updated_at),
          }))
        : data;
    await outputList(cmd, rows, {
      columns: ["PATH", "BYTES", "VERSION", "UPDATED"],
      keys: ["path", "size_bytes", "version", "updated_at"],
      meta: result.meta,
    });
  } catch (err) {
    failFiles(cmd, err, listCommand);
  }
}

/** A missing file path: choose it from the folder's newest files. */
function chooseFile(cmd: Command, client: AgentOSClient, folder: Folder): Promise<string> {
  return pickArgument(cmd, {
    what: "a file path",
    listCommand: folder.listCommand,
    message: "File",
    empty: folder.empty,
    load: async () =>
      pageChoices(await client.request("GET", path(folder.url, { limit: PICK_LIMIT })), "path", (f) => ({
        label: f.path,
        details: [`${str(f.size_bytes)} bytes`, ago(f.updated_at)],
      })),
  });
}

/**
 * Print a file. The server returns at most 40,000 characters a read, so
 * without --offset this follows `next_offset` to the end of the file.
 */
async function readFile(
  cmd: Command,
  folder: (client: AgentOSClient) => Promise<Folder>,
  filePath: string | undefined,
  listCommand?: string,
): Promise<void> {
  try {
    const client = getClient(cmd);
    const where = await folder(client);
    listCommand = where.listCommand;
    const url = `${where.url}/${encodePath(filePath ?? (await chooseFile(cmd, client, where)))}`;
    const offset = cmd.opts().offset as number | undefined;
    let read = await client.request<JsonObject>("GET", path(url, { offset: offset ?? 0 }));
    let content = str(read.content);
    while (offset === undefined && typeof read.next_offset === "number") {
      read = await client.request<JsonObject>("GET", path(url, { offset: read.next_offset }));
      content += str(read.content);
    }
    if (getOutputFormat(cmd) === "json") {
      printJson({ ...read, content });
      return;
    }
    process.stdout.write(content.endsWith("\n") || content === "" ? content : `${content}\n`);
    if (offset !== undefined && typeof read.next_offset === "number") {
      process.stderr.write(`The file continues. Read the next part with --offset ${read.next_offset}.\n`);
    }
  } catch (err) {
    failFiles(cmd, err, listCommand);
  }
}

const notesCommand = companyCommand
  .command("notes")
  .description("Read the shared notes agents write while they work");

notesCommand
  .command("list")
  .description("List the shared notes")
  .option("--limit <n>", "Results per page (at most 200)", parsePositiveInt, 20)
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .action(async (_options, cmd: Command) => {
    await listFiles(cmd, async () => NOTES_FOLDER);
  });

notesCommand
  .command("get")
  .argument("[path]", "Note path, as `notes list` lists it; omit it to choose in a terminal")
  .description("Print one note")
  .option("--offset <n>", "Read one part from this character offset, not the whole note", parseNonNegativeInt)
  .action(async (notePath: string | undefined, _options, cmd: Command) => {
    await readFile(cmd, async () => NOTES_FOLDER, notePath, NOTES_FOLDER.listCommand);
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

/** `projects get` with no id: choose from the Projects. */
function chooseProject(cmd: Command, client: AgentOSClient): Promise<string> {
  return pickArgument(cmd, {
    what: "a Project ID",
    listCommand: PROJECTS_LIST,
    message: "Project",
    empty: `No Projects on ${instanceLabel(cmd)}. Create one first: ixora company projects create`,
    load: async () =>
      pageChoices(await client.request("GET", path("/company/projects", { limit: PICK_LIMIT })), "id", (p) => ({
        label: p.name,
        details: [p.status, ago(p.updated_at ?? p.created_at)],
      })),
  });
}

/** `tasks get` with no id: choose from the Tasks. */
function chooseTask(cmd: Command, client: AgentOSClient): Promise<string> {
  return pickArgument(cmd, {
    what: "a Task ID",
    listCommand: TASKS_LIST,
    message: "Task",
    empty: `No Tasks on ${instanceLabel(cmd)}. Create one first: ixora company tasks create`,
    load: async () =>
      pageChoices(await client.request("GET", path("/company/tasks", { limit: PICK_LIMIT })), "id", (t) => ({
        label: t.title,
        details: [t.status, ago(t.updated_at ?? t.created_at)],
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
