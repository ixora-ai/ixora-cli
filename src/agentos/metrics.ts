import { Command } from "commander";
import { getClient, urlContext } from "../lib/agentos-client.js";
import { handleError } from "../lib/agentos-errors.js";
import {
  getOutputFormat,
  outputDetail,
  outputList,
  printJson,
  writeError,
  writeSuccess,
  writeWarning,
} from "../lib/agentos-output.js";

export const metricsCommand = new Command("metrics").description(
  "View and refresh metrics",
);

const DAY_TABLE = {
  columns: ["DATE", "AGENT_RUNS", "TEAM_RUNS", "WORKFLOW_RUNS", "USERS"],
  keys: [
    "date",
    "agent_runs_count",
    "team_runs_count",
    "workflow_runs_count",
    "users_count",
  ],
};

function dayRows(
  metrics: Record<string, unknown>[],
): Record<string, unknown>[] {
  return metrics.map((m) => ({
    date: m.date ?? "",
    agent_runs_count: m.agent_runs_count ?? 0,
    team_runs_count: m.team_runs_count ?? 0,
    workflow_runs_count: m.workflow_runs_count ?? 0,
    users_count: m.users_count ?? 0,
  }));
}

const REFRESH_STATUS_HINT = "Poll with `ixora metrics refresh-status`.";

metricsCommand
  .command("get")
  .description("Get aggregated metrics")
  .option("--start-date <date>", "Start date (YYYY-MM-DD)")
  .option("--end-date <date>", "End date (YYYY-MM-DD)")
  .option(
    "--user-id <id>",
    "Only this user's metrics (omit for one aggregated row per day)",
  )
  .option("--db-id <id>", "Database ID")
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      const response = await client.metrics.get({
        startingDate: opts.startDate as string | undefined,
        endingDate: opts.endDate as string | undefined,
        userId: opts.userId as string | undefined,
        dbId: opts.dbId as string | undefined,
      });

      const format = getOutputFormat(cmd);
      if (format === "json") {
        printJson(response);
        return;
      }

      await outputList(cmd, dayRows(response.metrics ?? []), DAY_TABLE);
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

metricsCommand
  .command("refresh")
  .description("Recalculate metrics and print the refreshed days")
  .option("--db-id <id>", "Database ID")
  .option(
    "--background",
    "Start the refresh server-side and return immediately (see refresh-status)",
  )
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      const result = await client.metrics.refresh({
        dbId: opts.dbId as string | undefined,
        background: Boolean(opts.background),
      });

      // agno answers 200 with status "disabled" or "failed" when nothing
      // was refreshed; those exit 1 in every output format.
      const refused =
        !Array.isArray(result) && (result.status === "disabled" || result.status === "failed");

      const format = getOutputFormat(cmd);
      if (format === "json") {
        printJson(result);
        if (refused) process.exitCode = 1;
        return;
      }

      // Sync refresh answers with the recalculated day list; an empty list
      // means every date was already calculated. Both modes answer with a
      // status object instead when a refresh is already in flight.
      if (Array.isArray(result)) {
        if (result.length === 0) {
          writeSuccess("Metrics already up to date.");
          return;
        }
        await outputList(cmd, dayRows(result), DAY_TABLE);
        return;
      }

      // The server's message carries no terminal punctuation.
      const message = (
        result.message ?? `Metrics refresh ${result.status}`
      ).replace(/\.?$/, ".");
      if (result.status === "already_running") {
        writeWarning(`${message} ${REFRESH_STATUS_HINT}`);
        return;
      }
      if (refused) {
        writeError(message);
        process.exitCode = 1;
        return;
      }
      writeSuccess(`${message} ${REFRESH_STATUS_HINT}`);
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

metricsCommand
  .command("refresh-status")
  .description("Show the status of the most recent metrics refresh")
  .option("--db-id <id>", "Database ID")
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      const status = await client.metrics.refreshStatus({
        dbId: opts.dbId as string | undefined,
      });

      outputDetail(cmd, status as unknown as Record<string, unknown>, {
        labels: ["Status", "Started At", "Finished At", "Error"],
        keys: ["status", "started_at", "finished_at", "error"],
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });
