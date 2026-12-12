import { parsePositiveInt } from "../lib/agentos-options.js";
import { Command, Option } from "commander";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { handleError, isNotFoundError, sanitizeServerMessage } from "../lib/agentos-errors.js";
import { emitDryRunPlan, isDryRun } from "../lib/dry-run.js";
import {
  fmt,
  getOutputFormat,
  outputDetail,
  outputList,
  printJson,
  reportMutation,
  writeError,
  writeSuccess,
} from "../lib/agentos-output.js";
import { isPromptCancellation } from "../lib/agentos-admin.js";
import type { AgentOSClient } from "@ibm/agentos-sdk";
import { ago, PICK_LIMIT, pageChoices, pickArgument } from "../lib/agentos-pick.js";

export const sessionsCommand = new Command("sessions").description(
  "Manage sessions",
);

/**
 * A session detail's type. agno's detail responses carry no type field (only
 * the list rows have session_type); each type has its own id key instead.
 */
function detailSessionType(s: Record<string, unknown>): string {
  if ("agent_session_id" in s) return "agent";
  if ("team_id" in s) return "team";
  if ("workflow_id" in s) return "workflow";
  return "";
}

sessionsCommand
  .command("list")
  .description("List sessions")
  .option("--type <type>", "Filter by type (agent, team, workflow)")
  .option("--component-id <id>", "Filter by component ID")
  .option("--user-id <id>", "Filter by user ID")
  .option(
    "--limit <n>",
    "Results per page",
    parsePositiveInt,
    20,
  )
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .option("--sort-by <field>", "Sort field")
  .addOption(
    new Option("--sort-order <order>", "Sort order").choices(["asc", "desc"]),
  )
  .option("--db-id <id>", "Database ID")
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      const result = await client.sessions.list({
        type: opts.type,
        componentId: opts.componentId,
        userId: opts.userId,
        page: opts.page,
        limit: opts.limit,
        sortBy: opts.sortBy,
        sortOrder: opts.sortOrder,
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
        columns: ["SESSION_ID", "NAME", "TYPE", "CREATED_AT"],
        keys: ["session_id", "session_name", "session_type", "created_at"],
        hints: {
          session_id: { protected: true },
          session_name: { format: fmt.firstLine, overflow: "truncate-end" },
          session_type: { priority: 1 },
          created_at: { format: fmt.relativeTime },
        },
        meta,
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

sessionsCommand
  .command("get")
  .argument("[session_id]", "Session ID; omit it to choose in a terminal")
  .description("Get session details")
  .option("--db-id <id>", "Database ID")
  .action(async (sessionId: string | undefined, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      sessionId ??= await chooseSession(cmd, client, opts.dbId);
      const session = await client.sessions.get(sessionId, {
        dbId: opts.dbId,
      });

      const format = getOutputFormat(cmd);
      if (format === "json") {
        outputDetail(cmd, session as Record<string, unknown>, {
          labels: [],
          keys: [],
        });
        return;
      }

      const s = session as Record<string, unknown>;
      outputDetail(
        cmd,
        {
          session_id: s.session_id ?? "",
          name: s.session_name ?? "",
          type: detailSessionType(s),
          state: s.session_state ? JSON.stringify(s.session_state) : "",
          created_at: s.created_at ?? "",
          updated_at: s.updated_at ?? "",
        },
        {
          labels: [
            "Session ID",
            "Name",
            "Type",
            "State",
            "Created At",
            "Updated At",
          ],
          keys: [
            "session_id",
            "name",
            "type",
            "state",
            "created_at",
            "updated_at",
          ],
        },
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, {
        resource: "Session",
        identifier: sessionId,
        listCommand: "ixora sessions list",
        ...urlContext(cmd),
      });
    }
  });

sessionsCommand
  .command("create")
  .description("Create a new session")
  .requiredOption(
    "--type <type>",
    "Session type: agent, team, workflow (required)",
  )
  .requiredOption("--component-id <id>", "Component ID (required)")
  .option("--name <name>", "Session name")
  .option("--user-id <id>", "User ID")
  .option("--db-id <id>", "Database ID")
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      const session = await client.sessions.create({
        type: opts.type,
        componentId: opts.componentId,
        name: opts.name,
        userId: opts.userId,
        dbId: opts.dbId,
      });

      const format = getOutputFormat(cmd);
      if (format === "json") {
        printJson(session);
        return;
      }

      const s = session as Record<string, unknown>;
      outputDetail(
        cmd,
        {
          session_id: s.session_id ?? "",
          name: s.session_name ?? "",
          type: opts.type,
          created_at: s.created_at ?? "",
        },
        {
          labels: ["Session ID", "Name", "Type", "Created At"],
          keys: ["session_id", "name", "type", "created_at"],
        },
      );
      writeSuccess("Session created.");
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

sessionsCommand
  .command("update")
  .argument("<session_id>", "Session ID")
  .description("Update a session")
  .option("--name <name>", "New session name")
  .option("--state <json>", "Session state as JSON string")
  .option("--metadata <json>", "Metadata as JSON string")
  .option("--summary <text>", "Session summary")
  .option("--db-id <id>", "Database ID")
  .action(async (sessionId: string, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      if (
        opts.name === undefined &&
        opts.state === undefined &&
        opts.metadata === undefined &&
        opts.summary === undefined
      ) {
        writeError("Nothing to update: pass --name, --state, --metadata and/or --summary.");
        process.exitCode = 1;
        return;
      }

      let parsedState: Record<string, unknown> | undefined;
      if (opts.state) {
        try {
          parsedState = JSON.parse(opts.state as string);
        } catch {
          writeError("Invalid JSON for --state");
          process.exitCode = 1;
          return;
        }
      }

      let parsedMetadata: Record<string, unknown> | undefined;
      if (opts.metadata) {
        try {
          parsedMetadata = JSON.parse(opts.metadata as string);
        } catch {
          writeError("Invalid JSON for --metadata");
          process.exitCode = 1;
          return;
        }
      }

      const client = getClient(cmd);
      await client.sessions.update(sessionId, {
        sessionName: opts.name,
        sessionState: parsedState,
        metadata: parsedMetadata,
        summary: opts.summary,
        dbId: opts.dbId,
      });

      reportMutation(
        cmd,
        { session_id: sessionId, action: "updated" },
        "Session updated.",
      );
    } catch (err) {
      handleError(err, {
        resource: "Session",
        identifier: sessionId,
        listCommand: "ixora sessions list",
        ...urlContext(cmd),
      });
    }
  });

sessionsCommand
  .command("delete")
  .argument("<session_id>", "Session ID")
  .description("Delete a session")
  .option("--db-id <id>", "Database ID")
  .option(
    "--dry-run",
    "Verify the session exists and emit the plan as JSON without deleting",
  )
  .action(async (sessionId: string, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      // The AgentOS delete endpoint returns 2xx whether or not the session
      // existed. Pre-check with .get() so a typo doesn't silently exit 0
      // and mislead any script that grep's for "Success:" or $?==0.
      await client.sessions.get(sessionId, { dbId: opts.dbId });
      if (isDryRun(cmd)) {
        emitDryRunPlan({ action: "sessions.delete", target: sessionId });
        return;
      }
      await client.sessions.delete(sessionId, { dbId: opts.dbId });
      reportMutation(
        cmd,
        { session_id: sessionId, action: "deleted" },
        "Session deleted.",
      );
    } catch (err) {
      handleError(err, {
        resource: "Session",
        identifier: sessionId,
        listCommand: "ixora sessions list",
        ...urlContext(cmd),
      });
    }
  });

sessionsCommand
  .command("delete-all")
  .description("Delete multiple sessions")
  .requiredOption("--ids <ids>", "Comma-separated session IDs (required)")
  .requiredOption(
    "--types <types>",
    "Comma-separated session types, must match IDs (required)",
  )
  .option("--user-id <id>", "User ID")
  .option("--db-id <id>", "Database ID")
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const sessionIds = (opts.ids as string)
        .split(",")
        .map((s: string) => s.trim());
      const sessionTypes = (opts.types as string)
        .split(",")
        .map((s: string) => s.trim());

      const client = getClient(cmd);
      await client.sessions.deleteAll({
        sessionIds,
        sessionTypes,
        userId: opts.userId,
        dbId: opts.dbId,
      });
      reportMutation(
        cmd,
        { session_ids: sessionIds, action: "deleted" },
        "Sessions deleted.",
      );
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

sessionsCommand
  .command("runs")
  .argument("<session_id>", "Session ID")
  .description("List runs for a session")
  .option("--db-id <id>", "Database ID")
  .action(async (sessionId: string, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      const runs = await client.sessions.getRuns(sessionId, {
        dbId: opts.dbId,
      });

      await outputList(cmd, runs as unknown as Record<string, unknown>[], {
        columns: ["RUN_ID", "STATUS", "CREATED_AT"],
        keys: ["run_id", "status", "created_at"],
      });
    } catch (err) {
      handleError(err, {
        resource: "Session",
        identifier: sessionId,
        listCommand: "ixora sessions list",
        ...urlContext(cmd),
      });
    }
  });

sessionsCommand
  .command("compactions")
  .argument("[session_id]", "Session ID; omit it to choose in a terminal")
  .description("List a session's context compactions, newest first")
  .addOption(
    new Option("--type <type>", "Session type").choices(["agent", "team", "workflow"]),
  )
  .option("--user-id <id>", "User ID")
  .option("--db-id <id>", "Database ID")
  .action(async (sessionId: string | undefined, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      sessionId ??= await chooseSession(cmd, client, opts.dbId);
      const params = new URLSearchParams();
      if (opts.type) params.set("type", opts.type);
      if (opts.userId) params.set("user_id", opts.userId);
      if (opts.dbId) params.set("db_id", opts.dbId);
      const qs = params.toString();
      // No SDK method yet: agno 3.2.1 added the route.
      const compactions = await client.request<Record<string, unknown>[]>(
        "GET",
        `/sessions/${encodeURIComponent(sessionId)}/compactions${qs ? `?${qs}` : ""}`,
      );

      await outputList(cmd, compactions, {
        columns: ["ID", "RUN_ID", "MESSAGES", "TOKENS_BEFORE", "TOKENS_AFTER", "ARCHIVED", "CREATED_AT"],
        keys: ["id", "run_id", "messages_compacted", "tokens_before", "tokens_after", "archived", "created_at"],
        hints: {
          id: { format: fmt.shortId },
          run_id: { format: fmt.shortId },
          created_at: { format: fmt.relativeTime },
        },
      });
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      // A bare "Not Found" is FastAPI's answer for a route the server lacks.
      if (isNotFoundError(err) && sanitizeServerMessage((err as Error).message).trim() === "Not Found") {
        writeError(`${instanceLabel(cmd)} does not list compactions: its AgentOS needs agno 3.2.1 or later.`);
        process.exitCode = 1;
        return;
      }
      handleError(err, {
        resource: "Session",
        identifier: sessionId,
        listCommand: "ixora sessions list",
        ...urlContext(cmd),
      });
    }
  });

sessionsCommand
  .command("browse")
  .description("Browse sessions and their runs interactively (terminal only)")
  .option("--type <type>", "Filter by type (agent, team, workflow)")
  .option("--component-id <id>", "Filter by component ID")
  .option("--user-id <id>", "Filter by user ID")
  .option("--limit <n>", "Rows fetched per page", parsePositiveInt, 20)
  .option("--sort-by <field>", "Sort field")
  .addOption(
    new Option("--sort-order <order>", "Sort order").choices(["asc", "desc"]),
  )
  .option("--db-id <id>", "Database ID")
  .action(async (_options, cmd) => {
    const opts = cmd.optsWithGlobals();
    const { runBrowse } = await import("../tui/browse.js");
    await runBrowse(cmd, {
      kind: "sessions",
      query: {
        type: opts.type,
        componentId: opts.componentId,
        userId: opts.userId,
        limit: opts.limit,
        sortBy: opts.sortBy,
        sortOrder: opts.sortOrder,
        dbId: opts.dbId,
      },
    });
  });

/** `get` with no session_id: choose from the newest sessions. */
function chooseSession(cmd: Command, client: AgentOSClient, dbId?: string): Promise<string> {
  return pickArgument(cmd, {
    what: "a session ID",
    listCommand: "ixora sessions list",
    message: "Session",
    empty: `No sessions on ${instanceLabel(cmd)} yet.`,
    load: async () =>
      pageChoices(await client.sessions.list({ limit: PICK_LIMIT, dbId }), "session_id", (s) => ({
        label: s.session_name,
        details: [s.session_type, ago(s.created_at)],
      })),
  });
}
