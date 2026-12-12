import { parseNonNegativeInt, parsePositiveInt } from "../lib/agentos-options.js";
import chalk from "chalk";
import { Command, Option } from "commander";
import {
  getBaseUrl,
  getClient,
  getClientWithTimeout,
  hasExplicitTimeout,
  instanceLabel,
  urlContext,
} from "../lib/agentos-client.js";
import { handleError, isTimeoutError, sanitizeServerMessage } from "../lib/agentos-errors.js";
import { emitDryRunPlan, isDryRun } from "../lib/dry-run.js";
import {
  getOutputFormat,
  outputDetail,
  outputList,
  printJsonRecord,
  reportMutation,
  writeError,
  writeSuccess,
} from "../lib/agentos-output.js";
import { isPromptCancellation, jsonBody } from "../lib/agentos-admin.js";
import type { AgentOSClient } from "@ibm/agentos-sdk";
import { ago, PICK_LIMIT, pageChoices, pickArgument } from "../lib/agentos-pick.js";
import { pollBackgroundRun } from "../lib/agentos-background.js";
import { trackBackgroundRun } from "../lib/agentos-background-runs.js";
import { EXIT_CODE_PAUSED, surfacePausedRun } from "../lib/agentos-stream.js";

export const schedulesCommand = new Command("schedules").description(
  "Manage schedules",
);

/**
 * Seconds `trigger` waits beyond the schedule's own `timeout_seconds`: agno's
 * executor only checks its deadline between 30 s status polls, so the
 * response can land up to one interval after the bound.
 */
const TRIGGER_POLL_SLACK_SECONDS = 60;

/**
 * A schedule as the CLI shows it. The server returns the cron expression as
 * both `cron` and `cron_expr`, its earlier name; the CLI shows `cron` only.
 */
function scheduleRecord(schedule: Record<string, unknown>): Record<string, unknown> {
  const { cron_expr: _earlier, ...rest } = schedule;
  return rest;
}

const MAX_RETRIES_HELP =
  "Retries after a failed run (0-10). A run the instance already accepted is not retried when its result cannot be read";

schedulesCommand
  .command("list")
  .description("List schedules")
  .option("--enabled", "Filter to enabled schedules only")
  .option(
    "--limit <n>",
    "Results per page",
    parsePositiveInt,
    20,
  )
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      const result = await client.schedules.list({
        enabled: opts.enabled,
        limit: opts.limit,
        page: opts.page,
      });

      const r = result as unknown as Record<string, unknown>;
      const data = (r.data as Record<string, unknown>[]) ?? [];
      const meta = r.meta as
        | {
            page: number;
            limit: number;
            total_pages: number;
            total_count: number;
          }
        | undefined;

      await outputList(
        cmd,
        data.map((s) => ({
          id: s.id ?? "",
          name: s.name ?? "",
          cron: s.cron ?? "",
          enabled: s.enabled ?? "",
          disabled_reason: s.disabled_reason ?? "",
          user_id: s.user_id ?? "",
          next_run_at: s.next_run_at ?? "",
        })),
        {
          columns: [
            "ID",
            "NAME",
            "CRON",
            "ENABLED",
            "DISABLED_REASON",
            "OWNER",
            "NEXT_RUN_AT",
          ],
          keys: [
            "id",
            "name",
            "cron",
            "enabled",
            "disabled_reason",
            "user_id",
            "next_run_at",
          ],
          meta,
        },
      );
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

schedulesCommand
  .command("get")
  .argument("[id]", "Schedule ID; omit it to choose in a terminal")
  .description("Get schedule details")
  .action(async (id: string | undefined, _options, cmd) => {
    try {
      const client = getClient(cmd);
      id ??= await chooseSchedule(cmd, client);
      const result = await client.schedules.get(id);

      const format = getOutputFormat(cmd);
      if (format === "json") {
        outputDetail(cmd, scheduleRecord(result as Record<string, unknown>), {
          labels: [],
          keys: [],
        });
        return;
      }

      const s = result as Record<string, unknown>;
      // agno 3.0 stamps target_type/target_id on schedules aimed at a
      // component; older rows have neither, so render one blank cell rather
      // than a dangling ":".
      const target =
        s.target_type || s.target_id
          ? `${s.target_type ?? ""}:${s.target_id ?? ""}`
          : "";
      outputDetail(
        cmd,
        {
          id: s.id ?? "",
          name: s.name ?? "",
          user_id: s.user_id ?? "",
          managed_by: s.managed_by ?? "",
          cron: s.cron ?? "",
          endpoint: s.endpoint ?? "",
          method: s.method ?? "",
          target,
          enabled: s.enabled ?? "",
          disabled_reason: s.disabled_reason ?? "",
          timezone: s.timezone ?? "",
          next_run_at: s.next_run_at ?? "",
          created_at: s.created_at ?? "",
        },
        {
          labels: [
            "ID",
            "Name",
            "Owner",
            "Managed By",
            "Cron",
            "Endpoint",
            "Method",
            "Target",
            "Enabled",
            "Disabled Reason",
            "Timezone",
            "Next Run At",
            "Created",
          ],
          keys: [
            "id",
            "name",
            "user_id",
            "managed_by",
            "cron",
            "endpoint",
            "method",
            "target",
            "enabled",
            "disabled_reason",
            "timezone",
            "next_run_at",
            "created_at",
          ],
        },
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, {
        resource: "Schedule",
        identifier: id,
        listCommand: "ixora schedules list",
        ...urlContext(cmd),
      });
    }
  });

schedulesCommand
  .command("create")
  .description("Create a schedule")
  .requiredOption("--name <name>", "Schedule name (required)")
  .requiredOption("--cron <expr>", "Cron expression (required)")
  .requiredOption(
    "--endpoint <path>",
    "Endpoint path on this instance, starting with / (e.g. /agents/<id>/runs) (required)",
  )
  .addOption(
    new Option("--method <method>", "HTTP method (required)")
      .choices(["GET", "POST", "PUT", "PATCH", "DELETE"])
      .makeOptionMandatory(true),
  )
  .option("--description <desc>", "Schedule description")
  .option("--payload <json>", "Request payload as JSON")
  .option("--timezone <tz>", "Timezone (default: UTC)")
  .option("--timeout-seconds <n>", "Timeout in seconds", parsePositiveInt,
  )
  .option("--max-retries <n>", MAX_RETRIES_HELP, parseNonNegativeInt)
  .option("--retry-delay-seconds <n>", "Retry delay in seconds", parsePositiveInt,
  )
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);

      let payload: Record<string, unknown> | undefined;
      if (opts.payload !== undefined) {
        try {
          payload = JSON.parse(opts.payload);
        } catch {
          writeError("Invalid JSON for --payload");
          process.exitCode = 1;
          return;
        }
      }

      // A direct request because the SDK sends the cron as `cron_expr`, agno's
      // earlier name for it. The server fills in the options left out.
      const body: Record<string, unknown> = {
        name: opts.name,
        cron: opts.cron,
        endpoint: opts.endpoint,
        method: opts.method,
      };
      if (opts.description !== undefined) body.description = opts.description;
      if (payload !== undefined) body.payload = payload;
      if (opts.timezone !== undefined) body.timezone = opts.timezone;
      if (opts.timeoutSeconds !== undefined) body.timeout_seconds = opts.timeoutSeconds;
      if (opts.maxRetries !== undefined) body.max_retries = opts.maxRetries;
      if (opts.retryDelaySeconds !== undefined)
        body.retry_delay_seconds = opts.retryDelaySeconds;
      const result = await client.request<Record<string, unknown>>(
        "POST",
        "/schedules",
        jsonBody(body),
      );

      const format = getOutputFormat(cmd);
      if (format === "json") {
        outputDetail(cmd, scheduleRecord(result as Record<string, unknown>), {
          labels: [],
          keys: [],
        });
        return;
      }

      const s = result as Record<string, unknown>;
      outputDetail(
        cmd,
        {
          id: s.id ?? "",
          name: s.name ?? "",
          cron: s.cron ?? "",
          enabled: s.enabled ?? "",
        },
        {
          labels: ["ID", "Name", "Cron", "Enabled"],
          keys: ["id", "name", "cron", "enabled"],
        },
      );
      writeSuccess("Schedule created.");
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

schedulesCommand
  .command("update")
  .argument("<id>", "Schedule ID")
  .description("Update a schedule")
  .option("--name <name>", "Schedule name")
  .option("--cron <expr>", "Cron expression")
  .option("--endpoint <path>", "Endpoint path on this instance, starting with / (e.g. /agents/<id>/runs)")
  .addOption(
    new Option("--method <method>", "HTTP method").choices([
      "GET",
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
    ]),
  )
  .option("--description <desc>", "Schedule description")
  .option("--payload <json>", "Request payload as JSON")
  .option("--timezone <tz>", "Timezone")
  .option("--timeout-seconds <n>", "Timeout in seconds", parsePositiveInt,
  )
  .option("--max-retries <n>", MAX_RETRIES_HELP, parseNonNegativeInt)
  .option("--retry-delay-seconds <n>", "Retry delay in seconds", parsePositiveInt,
  )
  .action(async (id: string, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);

      let payload: Record<string, unknown> | undefined;
      if (opts.payload !== undefined) {
        try {
          payload = JSON.parse(opts.payload);
        } catch {
          writeError("Invalid JSON for --payload");
          process.exitCode = 1;
          return;
        }
      }

      // A direct request because the SDK sends the cron as `cron_expr`.
      const body: Record<string, unknown> = {};
      // `!== undefined`, not truthiness: `--max-retries 0` must reach the server.
      if (opts.name !== undefined) body.name = opts.name;
      if (opts.cron !== undefined) body.cron = opts.cron;
      if (opts.endpoint !== undefined) body.endpoint = opts.endpoint;
      if (opts.method !== undefined) body.method = opts.method;
      if (opts.description !== undefined) body.description = opts.description;
      if (payload !== undefined) body.payload = payload;
      if (opts.timezone !== undefined) body.timezone = opts.timezone;
      if (opts.timeoutSeconds !== undefined) body.timeout_seconds = opts.timeoutSeconds;
      if (opts.maxRetries !== undefined) body.max_retries = opts.maxRetries;
      if (opts.retryDelaySeconds !== undefined)
        body.retry_delay_seconds = opts.retryDelaySeconds;

      const result = await client.request<Record<string, unknown>>(
        "PATCH",
        `/schedules/${encodeURIComponent(id)}`,
        jsonBody(body),
      );

      const format = getOutputFormat(cmd);
      if (format === "json") {
        printJsonRecord(cmd, scheduleRecord(result));
        return;
      }

      const s = result as Record<string, unknown>;
      outputDetail(
        cmd,
        {
          id: s.id ?? "",
          name: s.name ?? "",
          cron: s.cron ?? "",
          enabled: s.enabled ?? "",
        },
        {
          labels: ["ID", "Name", "Cron", "Enabled"],
          keys: ["id", "name", "cron", "enabled"],
        },
      );
      writeSuccess("Schedule updated.");
    } catch (err) {
      handleError(err, {
        resource: "Schedule",
        identifier: id,
        listCommand: "ixora schedules list",
        ...urlContext(cmd),
      });
    }
  });

schedulesCommand
  .command("delete")
  .argument("<id>", "Schedule ID")
  .description("Delete a schedule")
  .option(
    "--dry-run",
    "Verify the schedule exists and emit the plan as JSON without deleting",
  )
  .action(async (id: string, _options, cmd) => {
    try {
      const client = getClient(cmd);
      if (isDryRun(cmd)) {
        await client.schedules.get(id);
        emitDryRunPlan({ action: "schedules.delete", target: id });
        return;
      }
      await client.schedules.delete(id);
      reportMutation(
        cmd,
        { schedule_id: id, action: "deleted" },
        `Schedule ${id} deleted.`,
      );
    } catch (err) {
      handleError(err, {
        resource: "Schedule",
        identifier: id,
        listCommand: "ixora schedules list",
        ...urlContext(cmd),
      });
    }
  });

schedulesCommand
  .command("pause")
  .argument("<id>", "Schedule ID")
  .description("Pause a schedule")
  .action(async (id: string, _options, cmd) => {
    try {
      const client = getClient(cmd);
      await client.schedules.disable(id);
      reportMutation(
        cmd,
        { schedule_id: id, action: "paused" },
        "Schedule paused.",
      );
    } catch (err) {
      handleError(err, {
        resource: "Schedule",
        identifier: id,
        listCommand: "ixora schedules list",
        ...urlContext(cmd),
      });
    }
  });

schedulesCommand
  .command("resume")
  .argument("<id>", "Schedule ID")
  .description("Resume a schedule")
  .action(async (id: string, _options, cmd) => {
    try {
      const client = getClient(cmd);
      await client.schedules.enable(id);
      reportMutation(
        cmd,
        { schedule_id: id, action: "resumed" },
        "Schedule resumed.",
      );
    } catch (err) {
      handleError(err, {
        resource: "Schedule",
        identifier: id,
        listCommand: "ixora schedules list",
        ...urlContext(cmd),
      });
    }
  });

schedulesCommand
  .command("runs")
  .argument("<id>", "Schedule ID")
  .description("List schedule run history")
  .action(async (id: string, _options, cmd) => {
    try {
      const client = getClient(cmd);
      const result = await client.schedules.listRuns(id);

      const r = result as unknown as Record<string, unknown>;
      const data =
        (r.data as Record<string, unknown>[]) ??
        ((Array.isArray(result) ? result : []) as Record<string, unknown>[]);
      const meta = r.meta as
        | {
            page: number;
            limit: number;
            total_pages: number;
            total_count: number;
          }
        | undefined;

      await outputList(
        cmd,
        (data as Record<string, unknown>[]).map((run) => ({
          id: run.id ?? "",
          attempt: run.attempt ?? "",
          status: run.status ?? "",
          run_id: run.run_id ?? "",
          triggered_at: run.triggered_at ?? "",
          completed_at: run.completed_at ?? "",
        })),
        {
          columns: [
            "ID",
            "ATTEMPT",
            "STATUS",
            "RUN_ID",
            "TRIGGERED_AT",
            "COMPLETED_AT",
          ],
          keys: [
            "id",
            "attempt",
            "status",
            "run_id",
            "triggered_at",
            "completed_at",
          ],
          meta,
        },
      );
    } catch (err) {
      handleError(err, {
        resource: "Schedule",
        identifier: id,
        listCommand: "ixora schedules list",
        ...urlContext(cmd),
      });
    }
  });

schedulesCommand
  .command("get-run")
  .argument("[id]", "Schedule ID; omit it to choose in a terminal")
  .argument("[run_id]", "Run ID; omit it to choose in a terminal")
  .description("Get details for a single schedule run")
  .action(async (id: string | undefined, runId: string | undefined, _options, cmd) => {
    try {
      const client = getClient(cmd);
      id ??= await chooseSchedule(cmd, client);
      runId ??= await chooseScheduleRun(cmd, client, id);
      const result = await client.schedules.getRun(id, runId);

      const format = getOutputFormat(cmd);
      if (format === "json") {
        printJsonRecord(cmd, result as Record<string, unknown>);
        return;
      }

      const run = result as Record<string, unknown>;
      outputDetail(
        cmd,
        {
          id: run.id ?? "",
          schedule_id: run.schedule_id ?? "",
          attempt: run.attempt ?? "",
          status: run.status ?? "",
          status_code: run.status_code ?? "",
          run_id: run.run_id ?? "",
          session_id: run.session_id ?? "",
          triggered_at: run.triggered_at ?? "",
          completed_at: run.completed_at ?? "",
          error: run.error ?? "",
        },
        {
          labels: [
            "ID",
            "Schedule ID",
            "Attempt",
            "Status",
            "Status Code",
            "Run ID",
            "Session ID",
            "Triggered At",
            "Completed At",
            "Error",
          ],
          keys: [
            "id",
            "schedule_id",
            "attempt",
            "status",
            "status_code",
            "run_id",
            "session_id",
            "triggered_at",
            "completed_at",
            "error",
          ],
        },
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, { resource: "Schedule run", ...urlContext(cmd) });
    }
  });

schedulesCommand
  .command("trigger")
  .argument("<id>", "Schedule ID")
  .description(
    "Manually trigger a schedule run now and wait for it to finish",
  )
  .option(
    "--dry-run",
    "Verify the schedule exists and emit the plan as JSON without triggering",
  )
  .action(async (id: string, _options, cmd) => {
    // Set once the trigger request is in flight, so a timeout on the
    // schedule fetch is not reported as a run still in progress.
    let triggered = false;
    try {
      const client = getClient(cmd);
      // Fetched first so a 404 surfaces before any wait, and because the
      // schedule's own timeout_seconds sizes that wait.
      const schedule = await client.schedules.get(id);
      if (isDryRun(cmd)) {
        emitDryRunPlan({ action: "schedules.trigger", target: id });
        return;
      }

      // agno's trigger route blocks until the run is terminal: the executor
      // submits a background run and polls it every 30 s, giving up after
      // the schedule's timeout_seconds. Real agent runs routinely outlast
      // the CLI's default request timeout, so unless the user bounded the
      // wait with --timeout, wait as long as the server will.
      const triggerClient = hasExplicitTimeout(cmd)
        ? client
        : getClientWithTimeout(
            cmd,
            schedule.timeout_seconds + TRIGGER_POLL_SLACK_SECONDS,
          );
      triggered = true;
      const result = await triggerClient.schedules.trigger(id);
      const run = result as Record<string, unknown>;
      // The route answers 200 with the run row whatever the run's outcome; a
      // run that did not succeed (a refused fire included) exits 1. A paused
      // run waits for approval and is not a failure.
      const failed = run.status !== "success" && run.status !== "paused";
      const reportFailure = () => {
        const error = typeof run.error === "string" ? sanitizeServerMessage(run.error) : "";
        const code = typeof run.status_code === "number" ? ` (HTTP ${run.status_code})` : "";
        writeError(
          `Schedule run ${String(run.status ?? "did not succeed")}${code}${error ? `: ${error}` : ""}`.replace(/\.?$/, "."),
        );
        process.exitCode = 1;
      };

      // A paused run waits for a person to approve a tool call: say how to
      // resolve it and exit 4, as `company routines trigger` does.
      const reportPaused = async () => {
        process.stderr.write(`${chalk.yellow(`Schedule ${id} run is waiting for approval.`)}\n`);
        const target = /^\/(agents|teams|workflows)\/([^/]+)\/runs\/?$/.exec(String(schedule.endpoint ?? ""));
        const runId = typeof run.run_id === "string" ? run.run_id : "";
        if (target && runId) {
          const kind = target[1].slice(0, -1) as "agent" | "team" | "workflow";
          const resourceId = decodeURIComponent(target[2]);
          const sessionId = typeof run.session_id === "string" && run.session_id ? run.session_id : null;
          const executorRun = await pollBackgroundRun(client, kind, resourceId, runId, sessionId);
          trackBackgroundRun(kind, resourceId, runId, sessionId, "PAUSED", `Schedule ${id}`);
          surfacePausedRun(kind, resourceId, runId, sessionId, executorRun);
        }
        process.exitCode = EXIT_CODE_PAUSED;
      };

      const format = getOutputFormat(cmd);
      if (format === "json") {
        printJsonRecord(cmd, run);
        if (failed) reportFailure();
        else if (run.status === "paused") await reportPaused();
        return;
      }

      outputDetail(
        cmd,
        {
          id: run.id ?? "",
          schedule_id: run.schedule_id ?? "",
          attempt: run.attempt ?? "",
          status: run.status ?? "",
          run_id: run.run_id ?? "",
          triggered_at: run.triggered_at ?? "",
        },
        {
          labels: [
            "Run ID",
            "Schedule ID",
            "Attempt",
            "Status",
            "Agent Run ID",
            "Triggered At",
          ],
          keys: [
            "id",
            "schedule_id",
            "attempt",
            "status",
            "run_id",
            "triggered_at",
          ],
        },
      );
      if (failed) reportFailure();
      else if (run.status === "paused") await reportPaused();
      else writeSuccess("Schedule triggered.");
    } catch (err) {
      if (triggered && isTimeoutError(err)) {
        // The server does not cancel the run when the client goes away, so
        // say where it is rather than the generic `API error (0)`.
        writeError(
          `Timed out waiting for the run to finish; the schedule is still running server-side. Check it with \`ixora schedules runs ${id}\`, or re-run with a larger --timeout <seconds>.`,
        );
        process.exitCode = 1;
        return;
      }
      handleError(err, {
        resource: "Schedule",
        identifier: id,
        listCommand: "ixora schedules list",
        ...urlContext(cmd),
      });
    }
  });

/** `get` / `get-run` with no schedule ID: choose from the schedules. */
function chooseSchedule(cmd: Command, client: AgentOSClient): Promise<string> {
  return pickArgument(cmd, {
    what: "a schedule ID",
    listCommand: "ixora schedules list",
    message: "Schedule",
    empty: `No schedules on ${instanceLabel(cmd)}. Create one first: ixora schedules create`,
    load: async () =>
      pageChoices(await client.schedules.list({ limit: PICK_LIMIT }), "id", (s) => ({
        label: s.name,
        details: [s.cron, s.enabled === false ? "disabled" : ""],
      })),
  });
}

/** `get-run` with no run ID: choose from the schedule's runs. */
function chooseScheduleRun(cmd: Command, client: AgentOSClient, scheduleId: string): Promise<string> {
  return pickArgument(cmd, {
    what: "a run ID",
    listCommand: `ixora schedules runs ${scheduleId}`,
    message: "Run",
    empty: `Schedule ${scheduleId} has not run yet.`,
    load: async () =>
      pageChoices(await client.schedules.listRuns(scheduleId), "id", (r) => ({
        label: r.status,
        details: [`attempt ${r.attempt ?? 1}`, ago(r.triggered_at)],
      })),
  });
}
