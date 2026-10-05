import { parsePositiveInt } from "../lib/agentos-options.js";
import { Command, Option } from "commander";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { handleError } from "../lib/agentos-errors.js";
import { emitDryRunPlan, isDryRun } from "../lib/dry-run.js";
import { isPromptCancellation, jsonBody } from "../lib/agentos-admin.js";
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
import type { AgentOSClient } from "@worksofadam/agentos-sdk";
import { ago, PICK_LIMIT, pageChoices, pickArgument } from "../lib/agentos-pick.js";

export const memoriesCommand = new Command("memories").description(
  "Manage memories",
);

memoriesCommand
  .command("list")
  .description("List memories")
  .option("--user-id <id>", "Filter by user ID")
  .option("--team-id <id>", "Filter by team ID")
  .option("--agent-id <id>", "Filter by agent ID")
  .option("--search <content>", "Search within memory content")
  .option("--topics <topics>", "Comma-separated topics to filter by")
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
      const parsedTopics = opts.topics
        ? (opts.topics as string).split(",").map((t: string) => t.trim())
        : undefined;

      const client = getClient(cmd);
      const result = await client.memories.list({
        userId: opts.userId,
        teamId: opts.teamId,
        agentId: opts.agentId,
        searchContent: opts.search,
        topics: parsedTopics,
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
        columns: ["ID", "MEMORY", "TOPICS", "USER_ID"],
        keys: ["memory_id", "memory", "topics", "user_id"],
        meta,
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

memoriesCommand
  .command("get")
  .argument("[memory_id]", "Memory ID; omit it to choose in a terminal")
  .description("Get memory details")
  .option("--db-id <id>", "Database ID")
  .action(async (memoryId: string | undefined, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      memoryId ??= await chooseMemory(cmd, client, opts.dbId);
      const memory = await client.memories.get(memoryId, { dbId: opts.dbId });

      const format = getOutputFormat(cmd);
      if (format === "json") {
        outputDetail(cmd, memory as Record<string, unknown>, {
          labels: [],
          keys: [],
        });
        return;
      }

      const m = memory as Record<string, unknown>;
      outputDetail(
        cmd,
        {
          memory_id: m.memory_id ?? "",
          memory: m.memory ?? "",
          topics: Array.isArray(m.topics)
            ? (m.topics as string[]).join(", ")
            : "",
          agent_id: m.agent_id ?? "",
          team_id: m.team_id ?? "",
          user_id: m.user_id ?? "",
          updated_at: m.updated_at ?? "",
        },
        {
          labels: [
            "Memory ID",
            "Memory",
            "Topics",
            "Agent ID",
            "Team ID",
            "User ID",
            "Updated At",
          ],
          keys: [
            "memory_id",
            "memory",
            "topics",
            "agent_id",
            "team_id",
            "user_id",
            "updated_at",
          ],
        },
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, {
        resource: "Memory",
        identifier: memoryId,
        listCommand: "ixora memories list",
        ...urlContext(cmd),
      });
    }
  });

memoriesCommand
  .command("create")
  .description("Create a new memory")
  .requiredOption("--memory <content>", "Memory content (required)")
  .option("--topics <topics>", "Comma-separated topics")
  .option("--user-id <id>", "User ID")
  .option("--db-id <id>", "Database ID")
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const parsedTopics = opts.topics
        ? (opts.topics as string).split(",").map((t: string) => t.trim())
        : undefined;

      const client = getClient(cmd);
      const memory = await client.memories.create({
        memory: opts.memory,
        topics: parsedTopics,
        userId: opts.userId,
        dbId: opts.dbId,
      });

      const format = getOutputFormat(cmd);
      if (format === "json") {
        printJson(memory);
        return;
      }

      const m = memory as Record<string, unknown>;
      outputDetail(
        cmd,
        {
          memory_id: m.memory_id ?? "",
          memory: m.memory ?? "",
          topics: Array.isArray(m.topics)
            ? (m.topics as string[]).join(", ")
            : "",
          user_id: m.user_id ?? "",
        },
        {
          labels: ["Memory ID", "Memory", "Topics", "User ID"],
          keys: ["memory_id", "memory", "topics", "user_id"],
        },
      );
      writeSuccess("Memory created.");
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

memoriesCommand
  .command("update")
  .argument("<memory_id>", "Memory ID")
  .description("Update a memory")
  .option("--memory <content>", "New memory content")
  .option("--topics <topics>", "Comma-separated topics (replaces the current ones)")
  .option("--user-id <id>", "Owner of the memory (default: its current owner)")
  .option("--db-id <id>", "Database ID")
  .action(async (memoryId: string, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      if (opts.memory === undefined && opts.topics === undefined) {
        writeError("Nothing to update: pass --memory and/or --topics.");
        process.exitCode = 1;
        return;
      }
      const parsedTopics = opts.topics
        ? (opts.topics as string).split(",").map((t: string) => t.trim())
        : undefined;

      // PATCH /memories/{id} rewrites the whole row: it needs the memory
      // text and the owner's user_id, and resets omitted topics to []. Fill
      // the fields not being changed from the stored memory. The SDK's
      // update() never sends user_id, so the PATCH goes through request().
      const client = getClient(cmd);
      const existing = (await client.memories.get(memoryId, {
        dbId: opts.dbId,
      })) as Record<string, unknown>;
      const query = opts.dbId
        ? `?${new URLSearchParams({ db_id: opts.dbId as string })}`
        : "";
      await client.request(
        "PATCH",
        `/memories/${encodeURIComponent(memoryId)}${query}`,
        jsonBody({
          memory: opts.memory ?? existing.memory,
          topics: parsedTopics ?? existing.topics ?? [],
          user_id: opts.userId ?? existing.user_id,
        }),
      );

      reportMutation(
        cmd,
        { memory_id: memoryId, action: "updated" },
        "Memory updated.",
      );
    } catch (err) {
      handleError(err, {
        resource: "Memory",
        identifier: memoryId,
        listCommand: "ixora memories list",
        ...urlContext(cmd),
      });
    }
  });

memoriesCommand
  .command("delete")
  .argument("<memory_id>", "Memory ID")
  .description("Delete a memory")
  .option("--db-id <id>", "Database ID")
  .option(
    "--dry-run",
    "Verify the memory exists and emit the plan as JSON without deleting",
  )
  .action(async (memoryId: string, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      if (isDryRun(cmd)) {
        await client.memories.get(memoryId, { dbId: opts.dbId });
        emitDryRunPlan({ action: "memories.delete", target: memoryId });
        return;
      }
      await client.memories.delete(memoryId, { dbId: opts.dbId });
      reportMutation(
        cmd,
        { memory_id: memoryId, action: "deleted" },
        "Memory deleted.",
      );
    } catch (err) {
      handleError(err, {
        resource: "Memory",
        identifier: memoryId,
        listCommand: "ixora memories list",
        ...urlContext(cmd),
      });
    }
  });

memoriesCommand
  .command("delete-all")
  .description("Delete multiple memories")
  .requiredOption("--ids <ids>", "Comma-separated memory IDs (required)")
  .option("--user-id <id>", "User ID")
  .option("--db-id <id>", "Database ID")
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const memoryIds = (opts.ids as string)
        .split(",")
        .map((s: string) => s.trim());

      const client = getClient(cmd);
      await client.memories.deleteAll({
        memoryIds,
        userId: opts.userId,
        dbId: opts.dbId,
      });
      reportMutation(
        cmd,
        { memory_ids: memoryIds, action: "deleted" },
        "Memories deleted.",
      );
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

memoriesCommand
  .command("topics")
  .description("List memory topics")
  .option("--user-id <id>", "Filter by user ID")
  .option("--db-id <id>", "Database ID")
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      const result = await client.memories.getTopics({
        userId: opts.userId,
        dbId: opts.dbId,
      });

      const format = getOutputFormat(cmd);
      if (format === "json") {
        printJson(result);
        return;
      }

      if (Array.isArray(result)) {
        await outputList(
          cmd,
          result.map((t) => ({ topic: String(t) })),
          {
            columns: ["TOPIC"],
            keys: ["topic"],
          },
        );
      } else {
        printJson(result);
      }
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

memoriesCommand
  .command("stats")
  .description("Get memory statistics")
  .option("--user-id <id>", "Filter by user ID")
  .option("--limit <n>", "Results per page", parsePositiveInt,
  )
  .option("--page <n>", "Page number", parsePositiveInt)
  .option("--db-id <id>", "Database ID")
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      const result = await client.memories.getStats({
        userId: opts.userId,
        limit: opts.limit,
        page: opts.page,
        dbId: opts.dbId,
      });

      const page = result as unknown as {
        data: Record<string, unknown>[];
        meta?: {
          page: number;
          limit: number;
          total_pages: number;
          total_count: number;
        };
      };
      await outputList(cmd, page.data, {
        columns: ["USER_ID", "TOTAL_MEMORIES", "LAST_UPDATED"],
        keys: ["user_id", "total_memories", "last_memory_updated_at"],
        hints: { last_memory_updated_at: { format: fmt.relativeTime } },
        meta: page.meta,
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

memoriesCommand
  .command("optimize")
  .description("Optimize memories for a user")
  .requiredOption("--user-id <id>", "User ID (required)")
  .option("--model <model>", "Model to use for optimization")
  .option("--apply", "Apply optimizations immediately")
  .option("--db-id <id>", "Database ID")
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      const result = await client.memories.optimize({
        userId: opts.userId,
        model: opts.model,
        // agno applies by default; send false so a plain run only previews.
        apply: Boolean(opts.apply),
        dbId: opts.dbId,
      });

      const format = getOutputFormat(cmd);
      if (format === "json") {
        printJson(result);
        return;
      }

      writeSuccess(
        `Memory optimization ${opts.apply ? "applied" : "previewed"}.`,
      );
      printJson(result);
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

/** `get` with no memory_id: choose from the latest memories. */
function chooseMemory(cmd: Command, client: AgentOSClient, dbId?: string): Promise<string> {
  return pickArgument(cmd, {
    what: "a memory ID",
    listCommand: "ixora memories list",
    message: "Memory",
    empty: `No memories on ${instanceLabel(cmd)} yet.`,
    load: async () =>
      pageChoices(await client.memories.list({ limit: PICK_LIMIT, dbId }), "memory_id", (m) => ({
        label: m.memory,
        details: [m.user_id, ago(m.updated_at)],
      })),
  });
}
