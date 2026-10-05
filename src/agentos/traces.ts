import { parsePositiveInt } from "../lib/agentos-options.js";
import { Command } from "commander";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { handleError } from "../lib/agentos-errors.js";
import {
  fmt,
  getOutputFormat,
  outputDetail,
  outputList,
  writeError,
} from "../lib/agentos-output.js";
import { isPromptCancellation } from "../lib/agentos-admin.js";
import type { AgentOSClient } from "@worksofadam/agentos-sdk";
import { ago, PICK_LIMIT, pageChoices, pickArgument } from "../lib/agentos-pick.js";

type PageMeta = {
  page: number;
  limit: number;
  total_pages: number;
  total_count: number;
};

export const tracesCommand = new Command("traces").description(
  "Manage traces",
);

tracesCommand
  .command("list")
  .description("List traces")
  .option("--run-id <id>", "Filter by run ID")
  .option("--session-id <id>", "Filter by session ID")
  .option("--user-id <id>", "Filter by user ID")
  .option("--agent-id <id>", "Filter by agent ID")
  .option("--status <status>", "Filter by status")
  .option(
    "--limit <n>",
    "Results per page",
    parsePositiveInt,
    20,
  )
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .option("--db-id <id>", "Database ID")
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      const result = await client.traces.list({
        runId: opts.runId,
        sessionId: opts.sessionId,
        userId: opts.userId,
        agentId: opts.agentId,
        status: opts.status,
        page: opts.page,
        limit: opts.limit,
        dbId: opts.dbId,
      });

      const data = (result as Record<string, unknown>).data as Record<
        string,
        unknown
      >[];
      const meta = (result as Record<string, unknown>).meta as
        | {
            page: number;
            limit: number;
            total_pages: number;
            total_count: number;
          }
        | undefined;

      await outputList(cmd, data, {
        columns: ["TRACE_ID", "NAME", "STATUS", "DURATION", "START_TIME"],
        keys: ["trace_id", "name", "status", "duration", "start_time"],
        hints: {
          trace_id: { protected: true },
          start_time: { format: fmt.relativeTime },
        },
        meta,
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

tracesCommand
  .command("get")
  .argument("[trace_id]", "Trace ID; omit it to choose in a terminal")
  .description("Get trace details")
  .option("--db-id <id>", "Database ID")
  .action(async (traceId: string | undefined, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      traceId ??= await chooseTrace(cmd, client, opts.dbId);
      const result = await client.traces.get(traceId, { dbId: opts.dbId });

      const format = getOutputFormat(cmd);
      if (format === "json") {
        outputDetail(cmd, result as Record<string, unknown>, {
          labels: [],
          keys: [],
        });
        return;
      }

      const t = result as Record<string, unknown>;
      outputDetail(
        cmd,
        {
          trace_id: t.trace_id ?? "",
          name: t.name ?? "",
          status: t.status ?? "",
          duration: t.duration ?? "",
          start_time: t.start_time ?? "",
          end_time: t.end_time ?? "",
          error: t.error ?? "",
        },
        {
          labels: [
            "Trace ID",
            "Name",
            "Status",
            "Duration",
            "Start Time",
            "End Time",
            "Error",
          ],
          keys: [
            "trace_id",
            "name",
            "status",
            "duration",
            "start_time",
            "end_time",
            "error",
          ],
        },
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, {
        resource: "Trace",
        identifier: traceId,
        listCommand: "ixora traces list",
        ...urlContext(cmd),
      });
    }
  });

tracesCommand
  .command("stats")
  .description("Get trace statistics")
  .option("--user-id <id>", "Filter by user ID")
  .option("--agent-id <id>", "Filter by agent ID")
  .option("--team-id <id>", "Filter by team ID")
  .option("--workflow-id <id>", "Filter by workflow ID")
  .option("--start-time <time>", "Start time filter")
  .option("--end-time <time>", "End time filter")
  .option("--limit <n>", "Results per page", parsePositiveInt,
  )
  .option("--page <n>", "Page number", parsePositiveInt)
  .option("--db-id <id>", "Database ID")
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      const result = await client.traces.getStats({
        userId: opts.userId,
        agentId: opts.agentId,
        teamId: opts.teamId,
        workflowId: opts.workflowId,
        startTime: opts.startTime,
        endTime: opts.endTime,
        page: opts.page,
        limit: opts.limit,
        dbId: opts.dbId,
      });

      const r = result as Record<string, unknown>;
      const meta = r.meta as PageMeta | undefined;
      if (Array.isArray(r.data)) {
        await outputList(cmd, r.data as Record<string, unknown>[], {
          meta,
          columns: [
            "SESSION_ID",
            "USER_ID",
            "AGENT_ID",
            "TOTAL_TRACES",
            "FIRST_TRACE",
            "LAST_TRACE",
          ],
          keys: [
            "session_id",
            "user_id",
            "agent_id",
            "total_traces",
            "first_trace_at",
            "last_trace_at",
          ],
        });
      } else {
        outputDetail(cmd, r, { labels: [], keys: [] });
      }
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

tracesCommand
  .command("search")
  .description("Search traces")
  .option("--filter <json>", "Filter as JSON string")
  .option("--group-by <field>", "Group results by: run, session")
  .option(
    "--limit <n>",
    "Results per page",
    parsePositiveInt,
    20,
  )
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .option("--db-id <id>", "Database ID")
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();

      let parsedFilter: Record<string, unknown> | undefined;
      if (opts.filter) {
        try {
          parsedFilter = JSON.parse(opts.filter as string);
        } catch {
          writeError("Invalid JSON for --filter");
          process.exitCode = 1;
          return;
        }
      }

      const client = getClient(cmd);
      const result = await client.traces.search({
        filter: parsedFilter,
        groupBy: opts.groupBy,
        page: opts.page,
        limit: opts.limit,
        dbId: opts.dbId,
      });

      const r = result as Record<string, unknown>;
      const meta = r.meta as PageMeta | undefined;
      if (Array.isArray(r.data)) {
        // `--group-by session` returns TraceSessionStats rows, not traces —
        // shaped like `traces stats`, so reuse those columns.
        if (opts.groupBy === "session") {
          await outputList(cmd, r.data as Record<string, unknown>[], {
            meta,
            columns: [
              "SESSION_ID",
              "USER_ID",
              "AGENT_ID",
              "TOTAL_TRACES",
              "FIRST_TRACE",
              "LAST_TRACE",
            ],
            keys: [
              "session_id",
              "user_id",
              "agent_id",
              "total_traces",
              "first_trace_at",
              "last_trace_at",
            ],
          });
        } else {
          await outputList(cmd, r.data as Record<string, unknown>[], {
            meta,
            columns: ["TRACE_ID", "NAME", "STATUS", "DURATION"],
            keys: ["trace_id", "name", "status", "duration"],
          });
        }
      } else {
        outputDetail(cmd, r, { labels: [], keys: [] });
      }
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

tracesCommand
  .command("browse")
  .description("Browse traces and their spans interactively (terminal only)")
  .option("--run-id <id>", "Filter by run ID")
  .option("--session-id <id>", "Filter by session ID")
  .option("--user-id <id>", "Filter by user ID")
  .option("--agent-id <id>", "Filter by agent ID")
  .option("--status <status>", "Filter by status")
  .option("--limit <n>", "Rows fetched per page", parsePositiveInt, 20)
  .option("--db-id <id>", "Database ID")
  .action(async (_options, cmd) => {
    const opts = cmd.optsWithGlobals();
    const { runBrowse } = await import("../tui/browse.js");
    await runBrowse(cmd, {
      kind: "traces",
      query: {
        runId: opts.runId,
        sessionId: opts.sessionId,
        userId: opts.userId,
        agentId: opts.agentId,
        status: opts.status,
        limit: opts.limit,
        dbId: opts.dbId,
      },
    });
  });

/** `get` with no trace_id: choose from the latest traces. */
function chooseTrace(cmd: Command, client: AgentOSClient, dbId?: string): Promise<string> {
  return pickArgument(cmd, {
    what: "a trace ID",
    listCommand: "ixora traces list",
    message: "Trace",
    empty: `No traces on ${instanceLabel(cmd)} yet.`,
    load: async () =>
      pageChoices(await client.traces.list({ limit: PICK_LIMIT, dbId }), "trace_id", (t) => ({
        label: t.name,
        details: [t.status, ago(t.start_time)],
      })),
  });
}
