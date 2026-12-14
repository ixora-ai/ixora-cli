import { readFileSync } from "node:fs";
import { type AgentOSClient, APIError } from "@ibm/agentos-sdk";
import chalk from "chalk";
import { Command, InvalidArgumentError, Option } from "commander";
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
// details, its Goals, the Sources each Goal reads, the Routines
// (company-managed schedules) that work on a Goal, and the Projects and
// Tasks that hold the work, with or without a Goal. The routes exist only when the AgentOS
// runs with a company configured; otherwise every path 404s. Calls go through
// `client.request()` (no SDK resource yet).

type JsonObject = Record<string, unknown>;

interface Page {
  data?: JsonObject[];
  meta?: { page: number; limit: number; total_pages: number; total_count: number };
}

const SOURCE_TYPES = ["git", "github", "markdown", "website", "slack"] as const;
const TEMPLATES = ["refresh", "intake", "summary"] as const;
const ROUTINE_SKILLS = ["scan-sources", "propose-task", "report-finding"] as const;
const EXECUTOR_TYPES = ["agent", "team", "workflow"] as const;
const GOAL_SORT = ["created_at", "updated_at"] as const;
const ROUTINE_SORT = ["created_at", "updated_at", "next_run_at", "schedule_type", "enabled"] as const;
const WORK_SORT = ["created_at", "updated_at"] as const;
const PROJECT_STATUSES = ["proposed", "active", "done", "cancelled"] as const;
const TASK_STATUSES = ["backlog", "ready", "in_progress", "in_review", "done", "cancelled"] as const;

/** How often `tasks start` reads the Task while its run is going. */
const TASK_POLL_MS = 3000;

/** The fixed id `POST /company/setup` gives the Goal it creates. */
export const SETUP_GOAL_ID = "company-setup";

/**
 * Seconds `routines trigger` waits beyond the Routine's own `timeout_seconds`:
 * the trigger route blocks until the run ends, and the executor checks its
 * deadline between 30 s polls (same as `schedules trigger`).
 */
const TRIGGER_POLL_SLACK_SECONDS = 60;

const GOALS_LIST = "ixora company goals list";
const SOURCES_LIST = "ixora company sources list";
const ROUTINES_LIST = "ixora company routines list";
const PROJECTS_LIST = "ixora company projects list";
const TASKS_LIST = "ixora company tasks list";

export const companyCommand = new Command("company").description(
  "Manage Company OS: company details, Goals, Sources, Routines, Projects, Tasks, Findings and what needs attention",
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

/**
 * `--no-goal` as a flag of its own. Commander would otherwise make it the
 * negation of `--goal <id>`, and the two could not be told apart.
 */
function noGoalOption(records: string): Option {
  const option = new Option("--no-goal", `Only ${records} with no Goal`);
  option.negate = false;
  return option;
}

/** The Goal filters of a list: `--goal <id>`, or `--no-goal` as the server's has_goal=false. */
function goalFilter(opts: { goal?: string; noGoal?: boolean }): Record<string, unknown> {
  if (opts.noGoal && opts.goal !== undefined) throw new ConfigError("Pass --goal or --no-goal, not both.");
  return { goal_id: opts.goal, has_goal: opts.noGoal ? "false" : undefined };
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
 * scheduler, so its `Schedule …` wording and the `<goal_id>.<name>` stored
 * name are translated back to Routines.
 */
function companyMessage(cmd: Command, status: number, detail: string, listCommand?: string): string | null {
  if (status === 404) {
    if (detail === "" || detail === "Not Found") {
      return `${instanceLabel(cmd)} does not serve Company OS: its AgentOS runs without a company configured.`;
    }
    // A Routine command reached the Routine, and its Goal is archived. agno names its REST route.
    const archivedGoal = /^The Routine's Goal is archived\. Restore it with POST \/company\/goals\/(.+)\/restore,/.exec(detail);
    if (archivedGoal) {
      return `The Routine's Goal is archived. Restore it with \`ixora company goals restore ${archivedGoal[1]}\`, or pause or archive the Routine.`;
    }
    const record = detail.replace(/^Schedule /, "Routine ").replace(/\.$/, "");
    const recordList =
      record === "Goal not found"
        ? GOALS_LIST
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
    if (duplicate) return `A Routine named '${duplicate[2]}' already exists on Goal ${duplicate[1]}.`;
    if (detail.startsWith("Wait for the run to stop")) {
      return `A run of this Routine is in progress. Wait for it to finish, or stop it with \`ixora company routines cancel ${cmd.args[0] || "<id>"}\`, then try again.`;
    }
    // A Goal archive refused while one of its Routines runs.
    const running = /^Routine (\S+) is running\. Wait for it to finish or cancel it before deleting its Goal\.$/.exec(detail);
    if (running) {
      return `Routine ${running[1]} is running. Wait for its run to finish, or stop it with \`ixora company routines cancel ${running[1]}\`, then archive the Goal again.`;
    }
    if (/ is not archived$/.test(detail)) return `${detail}.`;
    const id = cmd.args[0] || "<id>";
    if (detail === "Routine is paused") {
      return `Routine is paused. Run \`ixora company routines resume ${id}\`, then trigger it again.`;
    }
    if (detail === "On-demand Routines cannot be paused") return `${detail}: it has no schedule to pause.`;
    if (detail.startsWith("Routine is missing its Goal metadata")) {
      return `Routine ${id} has no Goal stored, so it cannot run or change. Archive it with \`ixora company routines archive ${id}\`.`;
    }
    if (/^Invalid task transition from /.test(detail)) {
      return `${detail}. Run \`ixora company tasks get ${id}\` to see the next steps it allows.`;
    }
    if (/^Invalid project transition from /.test(detail)) return `${detail}.`;
    if (detail.startsWith("Project has open Tasks: ")) return `${detail}. Complete or cancel them first.`;
    if (/ changed while (transitioning|updating)$/.test(detail)) return `${detail}. Run the command again.`;
    if (detail === "Accepted task scope requires a return to Backlog") {
      return `The Task is accepted, so only its title and Project can change. Move it back with \`ixora company tasks backlog ${id}\` to change the rest.`;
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

/** Tasks still open on a Goal: everything but done and cancelled. */
function openTasks(goal: JsonObject): number {
  const tasks = ((goal.counts as JsonObject | undefined)?.tasks ?? {}) as Record<string, unknown>;
  return ["backlog", "ready", "in_progress", "in_review"].reduce(
    (n, key) => n + (typeof tasks[key] === "number" ? (tasks[key] as number) : 0),
    0,
  );
}

function goalMetadata(goal: JsonObject): JsonObject {
  return (goal.metadata ?? {}) as JsonObject;
}

function routineMetadata(routine: JsonObject): JsonObject {
  return (((routine.payload ?? {}) as JsonObject).metadata ?? {}) as JsonObject;
}

/** A Routine's own name. The stored `name` carries its `<goal_id>.` prefix. */
function routineName(routine: JsonObject): string {
  return str(routine.routine_name);
}

function routineSchedule(routine: JsonObject): string {
  return routine.cron ? str(routine.cron) : "on demand";
}

/**
 * A Routine as the CLI shows it. The server returns the cron expression as
 * both `cron` and `cron_expr`, its earlier name; the CLI shows `cron` only.
 */
function routineRecord(routine: JsonObject): JsonObject {
  const { cron_expr: _earlier, ...rest } = routine;
  return rest;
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

// ── goals ───────────────────────────────────────────────────────────────

const goalsCommand = companyCommand
  .command("goals")
  .description("Manage Goals: the objectives that Sources, Routines, Projects and Tasks serve");

goalsCommand
  .command("list")
  .description("List Goals")
  .option("--include-deleted", "Include archived Goals")
  .addOption(new Option("--sort-by <field>", "Sort field").choices(GOAL_SORT))
  .addOption(new Option("--sort-order <order>", "Sort order").choices(["asc", "desc"]))
  .option("--limit <n>", "Results per page", parsePositiveInt, 20)
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .action(async (_options, cmd: Command) => {
    try {
      const opts = cmd.opts();
      const result = await getClient(cmd).request<Page>(
        "GET",
        path("/company/goals", {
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
              routines: str((p.counts as JsonObject | undefined)?.routines ?? 0),
              sources: str((p.counts as JsonObject | undefined)?.sources ?? 0),
              archived: p.deleted_at ? "yes" : "",
              updated_at: time(p.updated_at ?? p.created_at),
            }))
          : data;
      await outputList(cmd, rows, {
        columns: ["ID", "NAME", "PROJECTS", "OPEN TASKS", "ROUTINES", "SOURCES", "ARCHIVED", "UPDATED"],
        keys: ["id", "name", "projects", "open_tasks", "routines", "sources", "archived", "updated_at"],
        meta: result.meta,
      });
    } catch (err) {
      fail(cmd, err);
    }
  });

goalsCommand
  .command("get")
  .argument("[id]", "Goal ID; omit it to choose in a terminal")
  .description("Show a Goal with its Project, Task, Routine and Source counts")
  .option("--include-deleted", "Find the Goal even when archived")
  .action(async (idArg: string | undefined, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      const id = idArg ?? (await chooseGoal(cmd, client));
      const goal = await client.request<JsonObject>(
        "GET",
        path(idPath("goals", id), { include_deleted: cmd.opts().includeDeleted }),
      );
      if (getOutputFormat(cmd) !== "table") {
        outputDetail(cmd, goal, { labels: [], keys: [] });
        return;
      }
      const counts = (goal.counts ?? {}) as JsonObject;
      const tasks = (counts.tasks ?? {}) as JsonObject;
      const metadata = goalMetadata(goal);
      const routineList = (metadata.routine_ids as string[] | undefined) ?? [];
      outputDetail(
        cmd,
        {
          id: str(goal.id),
          name: str(goal.name),
          objective: str(goal.objective),
          user_id: str(goal.user_id),
          projects: str(counts.projects ?? 0),
          tasks: ["backlog", "ready", "in_progress", "in_review", "done", "cancelled"]
            .map((k) => `${k} ${str(tasks[k] ?? 0)}`)
            .join(" · "),
          routines: `${str(counts.routines ?? 0)}${routineList.length ? ` (${routineList.join(", ")})` : ""}`,
          sources: str(counts.sources ?? 0),
          archive_window_days: str(metadata.archive_window_days),
          created_at: time(goal.created_at),
          updated_at: time(goal.updated_at),
          deleted_at: time(goal.deleted_at),
        },
        {
          labels: [
            "ID",
            "Name",
            "Objective",
            "Created by",
            "Projects",
            "Tasks",
            "Routines",
            "Sources",
            "Archive window (days)",
            "Created",
            "Updated",
            "Archived",
          ],
          keys: [
            "id",
            "name",
            "objective",
            "user_id",
            "projects",
            "tasks",
            "routines",
            "sources",
            "archive_window_days",
            "created_at",
            "updated_at",
            "deleted_at",
          ],
        },
      );
    } catch (err) {
      fail(cmd, err, GOALS_LIST);
    }
  });

goalsCommand
  .command("create")
  .description("Create a Goal")
  .requiredOption("--name <name>", "Goal name (required)")
  .option("--objective <text>", "What the Goal should achieve")
  .option("--metadata <json>", 'Metadata as a JSON object, e.g. \'{"archive_window_days": 30}\'')
  .action(async (_options, cmd: Command) => {
    try {
      const opts = cmd.opts<{ name: string; objective?: string; metadata?: string }>();
      if (opts.name.trim() === "") throw new ConfigError("--name must not be blank.");
      const body: JsonObject = { name: opts.name };
      if (opts.objective !== undefined) body.objective = opts.objective;
      if (opts.metadata !== undefined) body.metadata = jsonObjectFlag(opts.metadata, "--metadata");
      const goal = await getClient(cmd).request<JsonObject>("POST", "/company/goals", jsonBody(body));
      reportMutation(cmd, goal, `Created Goal ${str(goal.name)} (${str(goal.id)}).`);
    } catch (err) {
      fail(cmd, err);
    }
  });

goalsCommand
  .command("update")
  .argument("<id>", "Goal ID")
  .description("Change a Goal's name, objective or metadata")
  .option("--name <name>", "Goal name")
  .option("--objective <text>", "What the Goal should achieve; '' clears it")
  .option("--metadata <json>", "Replacement metadata as a JSON object (routine_ids are kept)")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const opts = cmd.opts<{ name?: string; objective?: string; metadata?: string }>();
      const body: JsonObject = {};
      if (opts.name !== undefined) {
        if (opts.name.trim() === "") throw new ConfigError("--name must not be blank.");
        body.name = opts.name;
      }
      if (opts.objective !== undefined) body.objective = opts.objective === "" ? null : opts.objective;
      if (opts.metadata !== undefined) body.metadata = jsonObjectFlag(opts.metadata, "--metadata");
      if (Object.keys(body).length === 0) {
        throw new ConfigError("Nothing to change: pass --name, --objective and/or --metadata.");
      }
      const goal = await getClient(cmd).request<JsonObject>("PATCH", idPath("goals", id), jsonBody(body));
      reportMutation(cmd, goal, `Updated Goal ${str(goal.name)} (${id}).`);
    } catch (err) {
      fail(cmd, err, GOALS_LIST);
    }
  });

/** The structured 409 a Goal archive returns while Tasks are still active. */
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

goalsCommand
  .command("delete")
  .argument("<id>", "Goal ID")
  .description("Archive a Goal with its Projects, Tasks and Routines (refused while a Task is active or a Routine is running)")
  .option("--yes", "Archive without the confirmation prompt")
  .option("--dry-run", "Verify the Goal exists and emit the plan as JSON without archiving")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      if (isDryRun(cmd)) {
        await client.request("GET", idPath("goals", id));
        emitDryRunPlan({ action: "company.goals.delete", target: id });
        return;
      }
      if (
        !(await confirmed(
          cmd.opts().yes,
          `Archive Goal ${id} with its Projects, Tasks and Routines?`,
          "archive it",
        ))
      ) {
        return;
      }
      await client.request("DELETE", idPath("goals", id));
      reportMutation(cmd, { goal_id: id, action: "archived" }, `Archived Goal ${id}.`);
    } catch (err) {
      const refusal = activeTasksRefusal(err);
      if (refusal) {
        writeError(refusal);
        process.exitCode = 1;
        return;
      }
      fail(cmd, err, GOALS_LIST);
    }
  });

goalsCommand
  .command("restore")
  .argument("<id>", "Goal ID")
  .description(
    "Restore an archived Goal with the Projects, Tasks and Routines its archive took; a scheduled Routine comes back paused (an admin, when that took other users' Projects or Tasks)",
  )
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const goal = await getClient(cmd).request<JsonObject>("POST", idPath("goals", id, "/restore"));
      reportMutation(cmd, goal, `Restored Goal ${str(goal.name)} (${id}).`);
    } catch (err) {
      fail(cmd, err, `${GOALS_LIST} --include-deleted`);
    }
  });

// ── sources ────────────────────────────────────────────────────────────────

const sourcesCommand = companyCommand
  .command("sources")
  .description(
    "Manage Sources: the git repositories, GitHub issues and pull requests, markdown files, websites and Slack channels a Goal reads",
  );

sourcesCommand
  .command("list")
  .description("List Sources of active Goals")
  .option("--goal <id>", "Only this Goal's Sources")
  .option("--include-deleted", "Include removed Sources")
  .option("--limit <n>", "Results per page", parsePositiveInt, 20)
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .action(async (_options, cmd: Command) => {
    try {
      const opts = cmd.opts();
      const result = await getClient(cmd).request<Page>(
        "GET",
        path("/company/sources", {
          goal_id: opts.goal,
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
              goal_id: str(s.goal_id),
              type: str(s.type),
              reference: str(s.reference),
              credential_ref: str(s.credential_ref),
              removed: s.deleted_at ? "yes" : "",
              created_at: time(s.created_at),
            }))
          : data;
      await outputList(cmd, rows, {
        columns: ["ID", "GOAL", "TYPE", "REFERENCE", "CREDENTIAL", "REMOVED", "CREATED"],
        keys: ["id", "goal_id", "type", "reference", "credential_ref", "removed", "created_at"],
        meta: result.meta,
      });
    } catch (err) {
      fail(cmd, err);
    }
  });

sourcesCommand
  .command("add")
  .description("Add a Source to a Goal")
  .requiredOption("--goal <id>", "Goal ID (required)")
  .addOption(
    new Option("--type <type>", "Source type; github and slack need an admin (required)")
      .choices(SOURCE_TYPES)
      .makeOptionMandatory(true),
  )
  .requiredOption(
    "--ref <reference>",
    "What to read: a GitHub HTTPS URL or absolute path (git), owner/repo (github), a file path (markdown), an http(s) URL (website), a channel name such as #ops or a channel ID (slack). A path on the server needs an admin (required)",
  )
  .option(
    "--credential-ref <env>",
    "Name of the environment variable on the server that holds the credential (not for slack)",
  )
  .option(
    "--config <json>",
    'Source config as a JSON object: {"paths": [...]}, plus "branch" for git; kinds, state, labels and days for github; lookback_hours for slack',
  )
  .action(async (_options, cmd: Command) => {
    const opts = cmd.opts<{ goal: string; type: string; ref: string; credentialRef?: string; config?: string }>();
    try {
      if (opts.ref.trim() === "") throw new ConfigError("--ref must not be blank.");
      const body: JsonObject = { goal_id: opts.goal, type: opts.type, reference: opts.ref };
      if (opts.credentialRef !== undefined) body.credential_ref = opts.credentialRef;
      if (opts.config !== undefined) body.config = jsonObjectFlag(opts.config, "--config");
      const source = await getClient(cmd).request<JsonObject>("POST", "/company/sources", jsonBody(body));
      reportMutation(cmd, source, `Added ${opts.type} Source ${str(source.id)} to Goal ${opts.goal}.`);
    } catch (err) {
      fail(cmd, err, GOALS_LIST);
    }
  });

sourcesCommand
  .command("update")
  .argument("<id>", "Source ID")
  .description(
    "Change what a Source reads: its reference or its config (the type stays). Only its Goal's owner or an admin may; a github, slack or server-disk Source needs an admin",
  )
  .option("--ref <reference>", "New reference, in the form its type takes (see `sources add --help`)")
  .addOption(new Option("--config <json>", "New config as a JSON object; it replaces the old one").conflicts("resetConfig"))
  .option("--reset-config", "Clear the config, so the Source reads with its defaults")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const opts = cmd.opts<{ ref?: string; config?: string; resetConfig?: boolean }>();
      const body: JsonObject = {};
      if (opts.ref !== undefined) {
        if (opts.ref.trim() === "") throw new ConfigError("--ref must not be blank.");
        body.reference = opts.ref;
      }
      if (opts.config !== undefined) body.config = jsonObjectFlag(opts.config, "--config");
      if (opts.resetConfig) body.config = null;
      if (Object.keys(body).length === 0) {
        throw new ConfigError("Nothing to change: pass --ref, --config or --reset-config.");
      }
      const source = await getClient(cmd).request<JsonObject>("PATCH", idPath("sources", id), jsonBody(body));
      reportMutation(cmd, source, `Updated ${str(source.type)} Source ${id}.`);
    } catch (err) {
      fail(cmd, err, SOURCES_LIST);
    }
  });

sourcesCommand
  .command("remove")
  .argument("<id>", "Source ID")
  .description("Remove a Source (a soft delete; the Goal stops reading it)")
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
  .description("Manage Routines: scheduled or on-demand runs that work on one Goal");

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
    goal_id: str(r.goal_id),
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
  .option("--goal <id>", "Only this Goal's Routines")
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
          goal_id: opts.goal,
          limit: opts.limit,
          page: opts.page,
          include_deleted: opts.includeDeleted,
          sort_by: opts.sortBy,
          sort_order: opts.sortOrder,
        }),
      );
      const data = result.data ?? [];
      await outputList(cmd, getOutputFormat(cmd) === "table" ? data.map(routineRow) : data.map(routineRecord), {
        columns: ["ID", "NAME", "GOAL", "SCHEDULE", "ENABLED", "LAST RUN", "NEXT RUN", "ARCHIVED"],
        keys: ["id", "name", "goal_id", "schedule", "enabled", "last_run", "next_run_at", "archived"],
        meta: result.meta,
      });
    } catch (err) {
      fail(cmd, err);
    }
  });

function outputRoutine(cmd: Command, routine: JsonObject): void {
  if (getOutputFormat(cmd) !== "table") {
    outputDetail(cmd, routineRecord(routine), { labels: [], keys: [] });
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
      skills: Array.isArray(metadata.skills) ? metadata.skills.map(str).join(", ") : "",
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
        "Goal",
        "Template",
        "Skills",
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
        "goal_id",
        "template",
        "skills",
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

/** `--skill <name>`, repeatable: a known Routine skill, each once, in the order given. */
function collectSkill(value: string, previous: string[] = []): string[] {
  if (!ROUTINE_SKILLS.includes(value as (typeof ROUTINE_SKILLS)[number])) {
    throw new InvalidArgumentError(`Expected one of: ${ROUTINE_SKILLS.join(", ")}.`);
  }
  if (previous.includes(value)) throw new InvalidArgumentError(`${value} is given twice.`);
  return [...previous, value];
}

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
  .description("Create a Routine on a Goal (on demand unless --cron is given)")
  .requiredOption("--goal <id>", "Goal ID (required)")
  .requiredOption("--name <name>", "Routine name, unique within the Goal (required)")
  .addOption(new Option("--template <template>", "Built-in instructions to start from").choices(TEMPLATES))
  .option(
    "--skill <name>",
    `Built-in skill the Routine applies, repeatable and kept in the order given: ${ROUTINE_SKILLS.join(", ")}`,
    collectSkill,
  )
  .option("--instructions <text>", "What the Routine does (required without --template or --skill)")
  .addOption(new Option("--executor-type <type>", "Executor kind (with --executor-id)").choices(EXECUTOR_TYPES))
  .option("--executor-id <id>", "Agent, team or workflow that runs it (default: Mini Agent)")
  .option("--cron <expr>", "Cron expression; omit for an on-demand Routine")
  .option("--timezone <tz>", "Timezone for --cron (default: UTC)")
  .option("--disabled", "Create it paused")
  .option(
    "--auto-accept [policy]",
    "Let the Routine accept the work it proposes: bare for the default policy, or a policy JSON object (default: off)",
  )
  .action(async (_options, cmd: Command) => {
    try {
      const opts = cmd.opts();
      checkExecutorPair(opts.executorType, opts.executorId);
      if (!opts.template && !opts.skill && !(typeof opts.instructions === "string" && opts.instructions.trim())) {
        throw new ConfigError("Pass --instructions, --template to use built-in instructions, or --skill.");
      }
      const body: JsonObject = { goal_id: opts.goal, name: opts.name };
      if (opts.template !== undefined) body.template = opts.template;
      if (opts.skill !== undefined) body.skills = opts.skill;
      if (opts.instructions !== undefined) body.instructions = opts.instructions;
      if (opts.executorType !== undefined) {
        body.executor_type = opts.executorType;
        body.executor_id = opts.executorId;
      }
      if (opts.cron !== undefined) body.cron = opts.cron;
      if (opts.timezone !== undefined) body.timezone = opts.timezone;
      if (opts.disabled) body.enabled = false;
      const autoAccept = autoAcceptValue(opts.autoAccept);
      if (autoAccept !== undefined) body.auto_accept = autoAccept;
      const routine = await getClient(cmd).request<JsonObject>("POST", "/company/routines", jsonBody(body));
      reportMutation(cmd, routineRecord(routine), `Created Routine ${routineName(routine)} (${str(routine.id)}).`);
    } catch (err) {
      fail(cmd, err, GOALS_LIST);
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
      if (opts.cron !== undefined) body.cron = opts.cron;
      if (opts.onDemand) body.cron = null;
      if (opts.timezone !== undefined) body.timezone = opts.timezone;
      const autoAccept = autoAcceptValue(opts.autoAccept);
      if (autoAccept !== undefined) body.auto_accept = autoAccept;
      if (Object.keys(body).length === 0) {
        throw new ConfigError(
          "Nothing to change: pass --name, --instructions, --executor-type/--executor-id, --cron, --on-demand, --timezone or --[no-]auto-accept.",
        );
      }
      const routine = await getClient(cmd).request<JsonObject>("PATCH", idPath("routines", id), jsonBody(body));
      reportMutation(cmd, routineRecord(routine), `Updated Routine ${routineName(routine)} (${id}).`);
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
        reportMutation(cmd, routineRecord(routine), `${done} Routine ${routineName(routine)} (${id}).`);
      } catch (err) {
        fail(cmd, err, ROUTINES_LIST);
      }
    });
}

routinesCommand
  .command("cancel")
  .argument("<id>", "Routine ID")
  .description("Cancel a Routine's running run; a live run stops at its next checkpoint")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      await getClient(cmd).request<JsonObject>("POST", idPath("routines", id, "/cancel"));
      reportMutation(cmd, { routine_id: id, action: "cancelled" }, `Cancelled the running run of Routine ${id}.`);
    } catch (err) {
      fail(cmd, err, ROUTINES_LIST);
    }
  });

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
  .description("Archive a Routine: it is paused, hidden from the list and unlinked from its Goal")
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
        routineRecord(routine),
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
      reportMutation(cmd, routineRecord(routine), `Restored Routine ${routineName(routine)} (${id}).`);
    } catch (err) {
      fail(cmd, err, `${ROUTINES_LIST} --include-deleted`);
    }
  });

// ── projects ───────────────────────────────────────────────────────────────

const projectsCommand = companyCommand
  .command("projects")
  .description("Manage Projects: the outcomes Tasks work toward, with or without a Goal");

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
      goal_id: str(project.goal_id),
      is_default: project.is_default === true ? "yes" : "",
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
      labels: ["ID", "Name", "Goal", "Default Project", "Status", "Outcome", "Target date", "Tasks", "Created by", "Created", "Updated", "Archived"],
      keys: ["id", "name", "goal_id", "is_default", "status", "outcome", "target_date", "tasks", "user_id", "created_at", "updated_at", "deleted_at"],
    },
  );
}

projectsCommand
  .command("list")
  .description("List Projects of active Goals, and Projects with no Goal")
  .option("--goal <id>", "Only this Goal's Projects")
  .addOption(noGoalOption("Projects"))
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
          ...goalFilter(opts),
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
              goal_id: str(p.goal_id),
              status: str(p.status),
              open_tasks: String(openTasks(p)),
              target_date: time(p.target_date),
              archived: p.deleted_at ? "yes" : "",
              updated_at: time(p.updated_at ?? p.created_at),
            }))
          : data;
      await outputList(cmd, rows, {
        columns: ["ID", "NAME", "GOAL", "STATUS", "OPEN TASKS", "TARGET", "ARCHIVED", "UPDATED"],
        keys: ["id", "name", "goal_id", "status", "open_tasks", "target_date", "archived", "updated_at"],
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
  .description("Propose a Project, on a Goal or on its own (approve it before its Tasks can run)")
  .option("--goal <id>", "Goal the Project serves; omit it for a Project with no Goal")
  .requiredOption("--name <name>", "Project name (required)")
  .option("--outcome <text>", "What the Project delivers")
  .option("--target-date <date>", "Target date, such as 2026-12-31, or epoch seconds")
  .action(async (_options, cmd: Command) => {
    try {
      const opts = cmd.opts<{ goal?: string; name: string; outcome?: string; targetDate?: string }>();
      if (opts.name.trim() === "") throw new ConfigError("--name must not be blank.");
      const body: JsonObject = { name: opts.name };
      if (opts.goal !== undefined) body.goal_id = opts.goal;
      if (opts.outcome !== undefined) body.outcome = opts.outcome;
      if (opts.targetDate !== undefined) body.target_date = targetDate(opts.targetDate);
      const project = await getClient(cmd).request<JsonObject>("POST", "/company/projects", jsonBody(body));
      reportMutation(cmd, project, `Created Project ${str(project.name)} (${str(project.id)}), status ${str(project.status)}.`);
    } catch (err) {
      fail(cmd, err, GOALS_LIST);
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

/**
 * The question a Task's run asked a person, while the Task waits for the
 * answer: question, attempt and waiting_since. Null when it waits on nobody.
 */
function needsInput(task: JsonObject): JsonObject | null {
  const asked = task.needs_input;
  return asked !== null && typeof asked === "object" ? (asked as JsonObject) : null;
}

/** How to answer a Task's question, as a sentence that ends the CLI's message. */
function answerHint(id: string): string {
  return `Answer it with \`ixora company tasks answer ${id} --answer '<text>'\`; the next attempt starts with the answer.`;
}

/** The Task's allowed next steps as the commands that take them. */
function nextSteps(task: JsonObject): string {
  return transitionOptions(task)
    .filter((o) => o.allowed)
    .map((o) => (o.target === "ready" && needsInput(task) ? "answer" : taskVerb(str(task.status), str(o.target))))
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
  const asked = needsInput(task);
  outputDetail(
    cmd,
    {
      id: str(task.id),
      title: str(task.title),
      goal_id: str(task.goal_id),
      project_id: str(task.project_id),
      status: str(task.status),
      executor: executorLabel(task),
      brief: str(task.brief),
      context: contextEntries(task)
        .map((e) => `${str(e.id)}  ${str(e.kind)}  ${str(e.ref)}`)
        .join("\n"),
      last_run: run
        ? [str(run.status), str(run.run_id) && `run ${str(run.run_id)}`, ago(run.triggered_at)]
            .filter((part) => part !== "")
            .join(" · ")
        : "",
      run_error: run?.error ? sanitizeServerMessage(str(run.error)) : "",
      result: resultSummary(task),
      question: asked ? `${str(asked.question)} (attempt ${str(asked.attempt)})` : "",
      waiting_since: time(task.waiting_since),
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
        "Goal",
        "Project",
        "Status",
        "Executor",
        "Brief",
        "Context",
        "Last run",
        "Run error",
        "Result",
        "Question",
        "Waiting since",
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
        "goal_id",
        "project_id",
        "status",
        "executor",
        "brief",
        "context",
        "last_run",
        "run_error",
        "result",
        "question",
        "waiting_since",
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
  .description("List Tasks of active Goals and Projects, and Tasks with no Goal")
  .option("--goal <id>", "Only this Goal's Tasks")
  .addOption(noGoalOption("Tasks"))
  .option("--project <id>", "Only this Project's Tasks")
  .addOption(new Option("--status <status>", "Only Tasks in this status").choices(TASK_STATUSES))
  .option("--failed", "Only Tasks whose last run failed or was cancelled")
  .option("--needs-input", "Only Tasks whose run asked a person a question")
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
          ...goalFilter(opts),
          project_id: opts.project,
          status: opts.status,
          failed: opts.failed,
          needs_input: opts.needsInput,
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
              status: needsInput(t) ? `${str(t.status)} (needs input)` : str(t.status),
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
  .description("Propose a Task; it starts in Backlog")
  .option("--goal <id>", "Goal the Task serves; omit it to take the Project's Goal, or none in the Default Project")
  .option("--project <id>", "Project ID (default: the Default Project)")
  .requiredOption("--title <title>", "Task title (required)")
  .option("--brief <text>", "What the run should do")
  .action(async (_options, cmd: Command) => {
    try {
      const opts = cmd.opts<{ goal?: string; project?: string; title: string; brief?: string }>();
      if (opts.title.trim() === "") throw new ConfigError("--title must not be blank.");
      const body: JsonObject = { title: opts.title };
      if (opts.goal !== undefined) body.goal_id = opts.goal;
      if (opts.project !== undefined) body.project_id = opts.project;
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
  .description("Change a Task's title, brief or Project (outside Backlog only the title and Project)")
  .option("--title <title>", "Task title")
  .option("--brief <text>", "What the run should do; '' clears it")
  .option("--project <id>", "Move the Task to another Project of its Goal, or to the Default Project (default)")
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
 * A Task whose run asked a question returns to Ready only with `answering`,
 * which sends the reason as the answer to the attempt that asked.
 */
async function moveTask(
  cmd: Command,
  id: string,
  target: string,
  reason: string,
  extra: JsonObject = {},
  refuse: (status: string, steps: string) => string | null = () => null,
  answering = false,
): Promise<void> {
  const client = getClient(cmd);
  const task = await client.request<JsonObject>("GET", idPath("tasks", id));
  const status = str(task.status);
  const steps = nextSteps(task);
  const asked = needsInput(task);
  if (answering && !asked) {
    throw new ConfigError(
      `Task ${id} is not waiting for an answer: it is ${status}.${steps ? ` Next steps it allows: ${steps}.` : ""}`,
    );
  }
  if (target === "ready" && asked && !answering) {
    throw new ConfigError(`Task ${id}'s run asked a question: ${str(asked.question)}\n${answerHint(id)}`);
  }
  if (answering) extra = { ...extra, attempt: asked?.attempt };
  const refusal = refuse(status, steps ? ` Next steps it allows: ${steps}.` : "");
  if (refusal !== null) throw new ConfigError(refusal);
  // A Ready Task is accepted again only to change its executor; `allowed_transitions` does not list that move.
  const regiven = target === "ready" && status === "ready" && extra.executor_type !== undefined;
  const option = transitionOptions(task).find((o) => o.target === target);
  if (!regiven && !option?.allowed) {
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
      // The Task's question changed between the read and the move: another answer or run came first.
      if (/^This (answers attempt|Task is no longer waiting for an answer|Task needs input:)/.test(detail)) {
        throw new ConfigError(
          `Task ${id} changed since it was read. Run \`ixora company tasks get ${id}\` to see its question and next steps.`,
        );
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
  .description("Accept a Task into Ready, naming its executor (default: its own, else Mini Agent); on a Ready Task, change its executor")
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

tasksCommand
  .command("answer")
  .argument("<id>", "Task ID")
  .description("Answer the question a Task's run asked: the Task returns to Ready, and its next attempt starts with the answer")
  .requiredOption("--answer <text>", "Your answer (required)")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const answer = cmd.opts().answer as string;
      if (answer.trim() === "") throw new ConfigError("--answer must not be blank.");
      await moveTask(cmd, id, "ready", answer, {}, () => null, true);
    } catch (err) {
      fail(cmd, err, `${TASKS_LIST} --needs-input`);
    }
  });

for (const [verb, target, description, reason] of [
  ["review", "in_review", "Move a Task to In review (needs an earlier run unless it is In progress)", "Moved to review"],
  ["complete", "done", "Complete a Task (needs an earlier run unless it is In review)", "Completed"],
  ["cancel", "cancelled", "Cancel a Task (it can be moved back later)", "Cancelled"],
  ["backlog", "backlog", "Move a Task back to Backlog; this withdraws its acceptance and keeps its executor and any pending review feedback", "Returned to Backlog"],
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
  const detail = sanitizeServerMessage(err.message).trim();
  const status = str(task.status);
  if (detail.startsWith("This Task needs input")) {
    return `Task ${id}'s run asked a question. Read it with \`ixora company tasks get ${id}\`. ${answerHint(id)}`;
  }
  switch (detail) {
    case "Only a Backlog Task takes an executor when its run starts":
      return `The executor is chosen when a Backlog Task is accepted or starts, and Task ${id} is ${status} on ${executorLabel(task) || "its executor"}. Run \`ixora company tasks start ${id}\` without --executor-type and --executor-id. To choose another, a Ready Task takes \`ixora company tasks accept ${id} --executor-type <type> --executor-id <id>\`; any other moves back with \`ixora company tasks backlog ${id}\` first.`;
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
    "Start a run and wait for it: a Ready Task, a Backlog Task given an executor with the flags, or an In review Task again, which is also the retry after a run that failed or was cancelled; a run that is going is joined",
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
  .description("Cancel the Task's live run (the Task moves to In review)")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      const task = await client.request<JsonObject>("GET", idPath("tasks", id));
      const run = lastRun(task);
      if (!run || !["PENDING", "RUNNING", "PAUSED"].includes(str(run.status).toUpperCase())) {
        throw new ConfigError(`Task ${id} has no live run${run ? ` (its last run is ${str(run.status)})` : ""}.`);
      }
      const runId = str(run.run_id);
      try {
        await client.request("POST", `/company/runs/${encodeURIComponent(runId)}/cancel`);
      } catch (err) {
        // The run ended between the read and the cancel.
        if (err instanceof APIError && err.status === 409 && sanitizeServerMessage(err.message).trim() === "Company run has already ended") {
          throw new ConfigError(`Run ${runId} of Task ${id} has already ended.`);
        }
        throw err;
      }
      reportMutation(cmd, { task_id: id, run_id: runId, action: "cancelled" }, `Cancelled run ${runId} of Task ${str(task.title)}.`);
    } catch (err) {
      fail(cmd, err, TASKS_LIST);
    }
  });

tasksCommand
  .command("runs")
  .argument("<id>", "Task ID")
  .description("List a Task's runs, one or more per attempt")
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

// ── tasks context: what a Task's run is given beside its brief ────────────

/** The references attached to a Task; each has id, kind, ref, added_by and added_at. */
function contextEntries(task: JsonObject): JsonObject[] {
  return Array.isArray(task.context) ? (task.context as JsonObject[]) : [];
}

/** One `context add` flag per reference kind agno accepts (ContextRef.kind). */
const CONTEXT_FLAGS = [
  { flag: "--wiki", key: "wiki", kind: "wiki" },
  { flag: "--goal-page", key: "goalPage", kind: "goal" },
  { flag: "--task", key: "task", kind: "task" },
  { flag: "--task-file", key: "taskFile", kind: "file" },
] as const;

function contextRef(opts: Record<string, string | undefined>): JsonObject {
  const given = CONTEXT_FLAGS.filter((f) => opts[f.key] !== undefined);
  if (given.length === 0) {
    throw new ConfigError("Name what to attach: pass one of --wiki, --goal-page, --task or --task-file.");
  }
  if (given.length > 1) {
    throw new ConfigError(`Attach one reference per command: pass only one of ${given.map((f) => f.flag).join(", ")}.`);
  }
  const { flag, key, kind } = given[0]!;
  const ref = (opts[key] ?? "").trim();
  if (ref === "") throw new ConfigError(`${flag} must not be blank.`);
  return { kind, ref };
}

/** Report a failed context change: the refusals agno and Ixora give, in the CLI's words. */
function failContext(cmd: Command, err: unknown, id: string, attached?: JsonObject): never {
  if (err instanceof APIError) {
    const detail = sanitizeServerMessage(err.message).trim();
    let message: string | null = null;
    if (err.status === 403 && detail.startsWith("Only this Task's owner or an admin")) {
      message = `Only Task ${id}'s owner or an admin may change its context.`;
    } else if (err.status === 404) {
      const entry = /^Context entry (.+) not found on this Task$/.exec(detail);
      // agno names the attached Task, or the Task whose folder holds the attached file.
      const ref = /^Task not found: (.+)$/.exec(detail);
      if (entry) {
        message = `Task ${id} has no context entry ${entry[1]}. Run \`ixora company tasks context list ${id}\` to see its entries.`;
      } else if (ref) {
        message =
          attached?.kind === "file"
            ? `${ref[1]} is not in the folder of an existing Task, so it cannot be attached. Run \`${TASKS_LIST}\` to see available IDs.`
            : `Task ${ref[1]} does not exist, so it cannot be attached. Run \`${TASKS_LIST}\` to see available IDs.`;
      }
    } else if (err.status === 409) {
      const closed = /^The context of a (done|cancelled) Task cannot change$/.exec(detail);
      if (closed) message = `Task ${id} is ${closed[1]}, so its context cannot change.`;
    } else if (err.status === 422) {
      // A reference that names nothing, has the wrong shape, or would pass the 50-entry limit.
      message = detail.endsWith("changed while its context was changing") ? `${detail}. Run the command again.` : detail;
    }
    if (message !== null) {
      writeError(message);
      process.exitCode = 1;
      process.exit();
    }
  }
  fail(cmd, err, TASKS_LIST);
}

const contextCommand = tasksCommand
  .command("context")
  .description("Manage a Task's context: the pages, Tasks and files its run is given beside its brief");

contextCommand
  .command("list")
  .argument("<id>", "Task ID")
  .description("List the references attached to a Task")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const task = await getClient(cmd).request<JsonObject>("GET", idPath("tasks", id));
      const entries = contextEntries(task);
      const rows =
        getOutputFormat(cmd) === "table"
          ? entries.map((e) => ({
              id: str(e.id),
              kind: str(e.kind),
              ref: str(e.ref),
              added_by: str(e.added_by),
              added_at: time(e.added_at),
            }))
          : entries;
      await outputList(cmd, rows, {
        columns: ["ENTRY ID", "KIND", "REFERENCE", "ADDED BY", "ADDED"],
        keys: ["id", "kind", "ref", "added_by", "added_at"],
      });
    } catch (err) {
      fail(cmd, err, TASKS_LIST);
    }
  });

contextCommand
  .command("add")
  .argument("<id>", "Task ID")
  .description("Attach one reference to a Task; its run reads it when it starts (not on a done or cancelled Task)")
  .option("--wiki <path>", "A company wiki page, such as wiki/priorities.md")
  .option("--goal-page <path>", "A page of a Goal, such as goals/<goal-id>/status.md")
  .option("--task <task_id>", "Another Task: its title, status, result and files")
  .option("--task-file <path>", "A file a Task wrote, such as tasks/<task-id>/report.md")
  .action(async (id: string, _options, cmd: Command) => {
    let body: JsonObject | undefined;
    try {
      body = contextRef(cmd.opts());
      const client = getClient(cmd);
      // agno answers an attached reference with the Task unchanged; the ids tell the two apart.
      const before = new Set(contextEntries(await client.request<JsonObject>("GET", idPath("tasks", id))).map((e) => e.id));
      const task = await client.request<JsonObject>("POST", idPath("tasks", id, "/context"), jsonBody(body));
      const added = contextEntries(task).find((e) => !before.has(e.id));
      if (!added) {
        if (getOutputFormat(cmd) !== "table") printJson(task);
        process.stderr.write(`Task ${id} already holds this reference. Nothing changed.\n`);
        return;
      }
      reportMutation(
        cmd,
        task,
        `Attached ${str(added.kind)} ${str(added.ref)} to Task ${str(task.title)} (${id}) as entry ${str(added.id)}.`,
      );
    } catch (err) {
      failContext(cmd, err, id, body);
    }
  });

contextCommand
  .command("remove")
  .argument("<id>", "Task ID")
  .argument("<entry_id>", "Entry ID, as `tasks context list` shows it")
  .description("Remove one reference from a Task's context (not on a done or cancelled Task)")
  .action(async (id: string, entryId: string, _options, cmd: Command) => {
    try {
      const task = await getClient(cmd).request<JsonObject>(
        "DELETE",
        idPath("tasks", id, `/context/${encodeURIComponent(entryId)}`),
      );
      reportMutation(cmd, task, `Removed context entry ${entryId} from Task ${str(task.title)} (${id}).`);
    } catch (err) {
      failContext(cmd, err, id);
    }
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

// ── files: a Task's folder ─────────────────────────────────────────────────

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

// ── attention: what waits on a person ────────────────────────────────────

const ATTENTION_VIEWS = ["me", "shared", "team", "all"] as const;
const ATTENTION_KINDS = ["project_proposed", "proposed", "needs_input", "in_review", "failed", "finding"] as const;
const CREATOR_TYPES = ["user", "routine", "schedule", "service_account", "unknown"] as const;

const attentionCommand = companyCommand
  .command("attention")
  .description("Show the Projects and Tasks that wait on a person: proposals, questions, reviews and failed runs");

/** The filters `attention list` and `attention counts` share; both routes take the same ones. */
function attentionFilters(command: Command): Command {
  return command
    .addOption(
      new Option(
        "--view <view>",
        "Whose items: me (waiting on you), shared (on no one person), all, or team (the server's default)",
      ).choices(ATTENTION_VIEWS),
    )
    .addOption(new Option("--kind <kind>", "Only items of this kind").choices(ATTENTION_KINDS))
    .option("--goal <id>", "Only this Goal's items")
    .addOption(new Option("--creator-type <type>", "Only items created by this kind of creator").choices(CREATOR_TYPES))
    .option("--creator-id <id>", "Only items created by this user, Routine or service account");
}

function attentionQuery(opts: Record<string, unknown>): Record<string, unknown> {
  return {
    view: opts.view,
    kind: opts.kind,
    goal_id: opts.goal,
    creator_type: opts.creatorType,
    creator_id: opts.creatorId,
  };
}

const ATTENTION_DETAIL_MAX = 120;

attentionFilters(
  attentionCommand
    .command("list")
    .description("List the items that wait on a person, oldest first")
    .option("--limit <n>", "Results per page", parsePositiveInt, 20)
    .option("--page <n>", "Page number", parsePositiveInt, 1),
).action(async (_options, cmd: Command) => {
  try {
    const opts = cmd.opts();
    const result = await getClient(cmd).request<Page>(
      "GET",
      path("/company/attention/items", { ...attentionQuery(opts), limit: opts.limit, page: opts.page }),
    );
    const data = result.data ?? [];
    const rows =
      getOutputFormat(cmd) === "table"
        ? data.map((item) => {
            const creator = (item.created_by ?? {}) as JsonObject;
            const detail = str(item.question ?? item.reason);
            return {
              kind: str(item.kind),
              id: str(item.record_id),
              title: str(item.title),
              goal_id: str(item.goal_id),
              created_by: [str(creator.type), str(creator.id)].filter((part) => part !== "").join(":"),
              waiting_on: str(item.waiting_on_user_id),
              waiting_since: time(item.waiting_since),
              detail: detail.length > ATTENTION_DETAIL_MAX ? `${detail.slice(0, ATTENTION_DETAIL_MAX)}…` : detail,
            };
          })
        : data;
    await outputList(cmd, rows, {
      columns: ["KIND", "ID", "TITLE", "GOAL", "CREATED BY", "WAITING ON", "SINCE", "QUESTION OR REASON"],
      keys: ["kind", "id", "title", "goal_id", "created_by", "waiting_on", "waiting_since", "detail"],
      meta: result.meta,
    });
  } catch (err) {
    fail(cmd, err);
  }
});

attentionFilters(
  attentionCommand.command("counts").description("Count the items that wait on a person, by kind"),
).action(async (_options, cmd: Command) => {
  try {
    const counts = await getClient(cmd).request<JsonObject>(
      "GET",
      path("/company/attention/counts", attentionQuery(cmd.opts())),
    );
    if (getOutputFormat(cmd) !== "table") {
      outputDetail(cmd, counts, { labels: [], keys: [] });
      return;
    }
    const byKind = (counts.by_kind ?? {}) as JsonObject;
    const row: JsonObject = { total: str(counts.total_count ?? 0) };
    for (const kind of ATTENTION_KINDS) row[kind] = str(byKind[kind] ?? 0);
    outputDetail(cmd, row, { labels: ["Total", ...ATTENTION_KINDS], keys: ["total", ...ATTENTION_KINDS] });
  } catch (err) {
    fail(cmd, err);
  }
});

// ── findings: what Routines and agents learned ───────────────────────────

const findingsCommand = companyCommand
  .command("findings")
  .description("Read the Findings Routines and agents reported, and acknowledge them");

/** Who reported a Finding: the agent, else the Routine. */
function reporter(finding: JsonObject): string {
  if (finding.agent_id) return `agent:${str(finding.agent_id)}`;
  if (finding.team_id) return `team:${str(finding.team_id)}`;
  return finding.routine_id ? `routine:${str(finding.routine_id)}` : "";
}

/** One line per evidence item: the Source or agent tool it came from, and its link when it has one. */
function evidenceLines(finding: JsonObject): string {
  const items = Array.isArray(finding.evidence) ? (finding.evidence as JsonObject[]) : [];
  return items.map((item) => [str(item.source_id), str(item.link)].filter((part) => part !== "").join(" ")).join("\n");
}

findingsCommand
  .command("list")
  .description("List Findings, newest first: a Goal's, a Routine's, or the company-wide ones")
  .option("--goal <id>", "Only this Goal's Findings")
  .option("--routine <id>", "Only Findings this Routine reported, across its runs")
  .option("--pending", "Only Findings nobody has acknowledged")
  .option("--limit <n>", "Results per page", parsePositiveInt, 20)
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .action(async (_options, cmd: Command) => {
    try {
      const opts = cmd.opts<{ goal?: string; routine?: string; pending?: boolean; limit: number; page: number }>();
      const base = opts.goal ? idPath("goals", opts.goal, "/findings") : "/company/findings";
      const result = await getClient(cmd).request<Page>(
        "GET",
        path(base, {
          routine_id: opts.routine,
          acknowledged: opts.pending ? "false" : undefined,
          limit: opts.limit,
          page: opts.page,
        }),
      );
      const data = result.data ?? [];
      const rows =
        getOutputFormat(cmd) === "table"
          ? data.map((f) => ({
              id: str(f.id),
              title: str(f.title),
              goal_id: str(f.goal_id),
              reported_by: reporter(f),
              created_at: time(f.created_at),
              acknowledged: f.acknowledged_at ? "yes" : "",
            }))
          : data;
      await outputList(cmd, rows, {
        columns: ["ID", "TITLE", "GOAL", "REPORTED BY", "REPORTED", "ACKNOWLEDGED"],
        keys: ["id", "title", "goal_id", "reported_by", "created_at", "acknowledged"],
        meta: result.meta,
      });
    } catch (err) {
      fail(cmd, err);
    }
  });

findingsCommand
  .command("get")
  .argument("<id>", "Finding ID")
  .description("Show a Finding: what was found, why it matters, and its evidence")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      const finding = await getClient(cmd).request<JsonObject>("GET", idPath("findings", id));
      if (getOutputFormat(cmd) !== "table") {
        outputDetail(cmd, finding, { labels: [], keys: [] });
        return;
      }
      outputDetail(
        cmd,
        {
          id: str(finding.id),
          title: str(finding.title),
          goal_id: str(finding.goal_id),
          reported_by: reporter(finding),
          routine_id: str(finding.routine_id),
          run_id: str(finding.run_id),
          created_at: time(finding.created_at),
          acknowledged_at: time(finding.acknowledged_at),
          finding: str(finding.finding),
          why_it_matters: str(finding.why_it_matters),
          uncertainty: str(finding.uncertainty),
          recommendation: str(finding.recommendation),
          evidence: evidenceLines(finding),
        },
        {
          labels: ["ID", "Title", "Goal", "Reported by", "Routine", "Run ID", "Reported", "Acknowledged", "Finding", "Why it matters", "Uncertainty", "Recommendation", "Evidence"],
          keys: ["id", "title", "goal_id", "reported_by", "routine_id", "run_id", "created_at", "acknowledged_at", "finding", "why_it_matters", "uncertainty", "recommendation", "evidence"],
        },
      );
    } catch (err) {
      fail(cmd, err);
    }
  });

findingsCommand
  .command("ack")
  .argument("[id]", "Finding ID; omit it with --goal or --all")
  .description("Acknowledge a Finding, or every pending Finding of a Goal or of the company")
  .option("--goal <id>", "Acknowledge every pending Finding of this Goal")
  .option("--all", "Acknowledge every pending company-wide Finding")
  .action(async (id: string | undefined, _options, cmd: Command) => {
    try {
      const opts = cmd.opts<{ goal?: string; all?: boolean }>();
      if ([id !== undefined, opts.goal !== undefined, opts.all === true].filter(Boolean).length !== 1) {
        throw new ConfigError("Pass a Finding ID, --goal <id> or --all.");
      }
      const client = getClient(cmd);
      if (id !== undefined) {
        const finding = await client.request<JsonObject>("POST", idPath("findings", id, "/acknowledge"));
        reportMutation(cmd, finding, `Acknowledged Finding ${str(finding.title)} (${str(finding.id)}).`);
        return;
      }
      const result = await client.request<JsonObject>(
        "POST",
        opts.goal ? idPath("goals", opts.goal, "/findings/acknowledge") : "/company/findings/acknowledge",
      );
      reportMutation(cmd, result, `Acknowledged ${str(result.acknowledged ?? 0)} Finding(s).`);
    } catch (err) {
      fail(cmd, err);
    }
  });

// ── apply ──────────────────────────────────────────────────────────────────

const GOAL_KEYS = ["name", "objective", "metadata", "sources", "routines"];
const SOURCE_KEYS = ["type", "reference", "credential_ref", "config", "id"];
const ROUTINE_KEYS = [
  "name",
  "template",
  "executor_type",
  "executor_id",
  "cron",
  "timezone",
  "enabled",
  "instructions",
  "skills",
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
 * Check a setup file's shape: one Goal with nested `sources` and
 * `routines`. Catches what the CLI can see (unknown keys, a missing name, a
 * bad Source type, an incomplete executor pair); the server checks the rest.
 */
export function validateSetup(doc: unknown, file: string): JsonObject {
  if (!isObject(doc)) {
    throw new ConfigError(`${file}: expected one Goal as a mapping (name, objective, metadata, sources, routines).`);
  }
  if ("id" in doc || "user_id" in doc) {
    throw new ConfigError(`${file}: remove id and user_id; setup always creates Goal '${SETUP_GOAL_ID}'.`);
  }
  unknownKeys(doc, GOAL_KEYS, file);
  if (!nonBlank(doc.name)) throw new ConfigError(`${file}: name is required.`);
  if (doc.objective !== undefined && doc.objective !== null && typeof doc.objective !== "string") {
    throw new ConfigError(`${file}: objective must be a string.`);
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
    const hasTemplate = routine.template !== undefined && routine.template !== null;
    if (hasTemplate && !TEMPLATES.includes(routine.template as (typeof TEMPLATES)[number])) {
      throw new ConfigError(`${where}: template must be ${TEMPLATES.join(", ")}.`);
    }
    const skills = routine.skills === undefined ? [] : routine.skills;
    if (
      !Array.isArray(skills) ||
      skills.some((skill) => !ROUTINE_SKILLS.includes(skill as (typeof ROUTINE_SKILLS)[number])) ||
      new Set(skills).size !== skills.length
    ) {
      throw new ConfigError(`${where}: skills must be a list of different names from ${ROUTINE_SKILLS.join(", ")}.`);
    }
    if (!hasTemplate && skills.length === 0 && !nonBlank(routine.instructions)) {
      throw new ConfigError(`${where}: instructions are required without a template or skills.`);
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
 * The setup Goal as stored now, null when setup has not run, or undefined
 * when the caller may not read Goals (apply itself needs only write scopes).
 */
async function currentSetupGoal(client: AgentOSClient): Promise<JsonObject | null | undefined> {
  try {
    return await client.request<JsonObject>("GET", path(idPath("goals", SETUP_GOAL_ID), { include_deleted: true }));
  } catch (err) {
    if (err instanceof APIError && err.status === 404) return null;
    if (err instanceof APIError && err.status === 403) return undefined;
    throw err;
  }
}

function routineIds(goal: JsonObject | null): string[] {
  const ids = goal ? goalMetadata(goal).routine_ids : undefined;
  return Array.isArray(ids) ? ids.map(String) : [];
}

companyCommand
  .command("apply")
  .argument("<file>", "YAML or JSON file holding one Goal with its sources and routines")
  .description(`Set up Goal '${SETUP_GOAL_ID}' with its Sources and Routines from a file`)
  .option("--dry-run", "Validate the file and emit the request as JSON without calling the server")
  .action(async (file: string, _options, cmd: Command) => {
    try {
      const body = readSetupFile(file);
      if (isDryRun(cmd)) {
        emitDryRunPlan({ action: "company.apply", target: SETUP_GOAL_ID, payload: body });
        return;
      }
      const client = getClient(cmd);
      const table = getOutputFormat(cmd) === "table";
      // The response does not say whether setup created anything; the table
      // summary compares with the stored Goal to report it.
      const before = table ? await currentSetupGoal(client) : undefined;
      const goal = await client.request<JsonObject>("POST", "/company/setup", jsonBody(body));
      if (!table) printJson(goal);
      if (goal.deleted_at) {
        // Setup answers an archived company-setup with the row, untouched.
        writeError(
          `Goal ${SETUP_GOAL_ID} is archived, so nothing was applied. Restore it with \`ixora company goals restore ${SETUP_GOAL_ID}\`, then apply again.`,
        );
        process.exitCode = 1;
        return;
      }
      if (!table) return;
      const known = new Set(routineIds(before ?? null));
      const added = routineIds(goal).filter((id) => !known.has(id)).length;
      const routines = `${added} new Routine${added === 1 ? "" : "s"}`;
      if (before === null) {
        writeSuccess(`Created Goal ${str(goal.name)} (${SETUP_GOAL_ID}) with ${routines}.`);
      } else if (before === undefined) {
        writeSuccess(`Applied ${file} to Goal ${str(goal.name)} (${SETUP_GOAL_ID}).`);
      } else {
        writeSuccess(
          `Goal ${SETUP_GOAL_ID} already exists: added ${routines} and any new Sources. Existing records are never changed by apply; edit them with \`ixora company goals update\` and \`ixora company routines update\`.`,
        );
      }
    } catch (err) {
      fail(cmd, err);
    }
  });

// ── pickers ────────────────────────────────────────────────────────────────

/** `goals get` with no id: choose from the Goals. */
function chooseGoal(cmd: Command, client: AgentOSClient): Promise<string> {
  return pickArgument(cmd, {
    what: "a Goal ID",
    listCommand: GOALS_LIST,
    message: "Goal",
    empty: `No Goals on ${instanceLabel(cmd)}. Create one first: ixora company goals create`,
    load: async () =>
      pageChoices(await client.request("GET", path("/company/goals", { limit: PICK_LIMIT })), "id", (p) => ({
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
