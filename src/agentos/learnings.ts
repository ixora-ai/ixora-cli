import { readFileSync } from "node:fs";
import { Command, Option } from "commander";
import {
  type AgentOSClient,
  APIError,
  type LearningResponse,
  type LearningUserStats,
} from "@ibm/agentos-sdk";
import { parsePositiveInt } from "../lib/agentos-options.js";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { handleError, sanitizeServerMessage } from "../lib/agentos-errors.js";
import { emitDryRunPlan, isDryRun } from "../lib/dry-run.js";
import {
  getOutputFormat,
  outputDetail,
  outputList,
  printJson,
  reportMutation,
  writeError,
  writeSuccess,
  writeWarning,
} from "../lib/agentos-output.js";
import { isPromptCancellation, jsonBody } from "../lib/agentos-admin.js";
import { ago, PICK_LIMIT, pageChoices, pickArgument } from "../lib/agentos-pick.js";

// `ixora learnings` — agno 3.0's LearningMachine stores (`/learnings`).
// Modelled on memories.ts; SDK option keys mirror `client.memories.*`
// (camelCase: userId, agentId, sortBy, dbId, …).

const NAMESPACE_HELP =
  "Namespace: 'shared' is the instance base that agents with learning: true or shared read; " +
  "'agent:<id>' (each _ in the id written as .) is one agent's own";

/** `create`'s namespace help: the instance refuses a member's write into either. */
const CREATE_NAMESPACE_HELP = `Required. ${NAMESPACE_HELP}; only an admin writes into 'shared' or 'agent:<id>'`;

/** Learning types that keep one record per identity (agno upserts them). */
const IDENTITY_KEYED_TYPES = [
  "user_profile",
  "user_memory",
  "session_context",
  "entity_memory",
];

const SUMMARY_MAX = 60;

type JsonObject = Record<string, unknown>;

export const learningsCommand = new Command("learnings").description(
  "Manage learnings (agent memory stores)",
);

/** Epoch seconds → `2026-09-17T10:22:05Z`; empty for null/non-numeric. */
function formatEpoch(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  return new Date(value * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * One-line summary of a learning's content for the list table:
 * `content.title`, else `content.summary`, else the first string value.
 */
function summarizeContent(content: unknown): string {
  if (!content || typeof content !== "object" || Array.isArray(content)) {
    return "";
  }
  const c = content as JsonObject;
  let text: string | undefined;
  if (typeof c.title === "string" && c.title) text = c.title;
  else if (typeof c.summary === "string" && c.summary) text = c.summary;
  else {
    text = Object.values(c).find(
      (v): v is string => typeof v === "string" && v.length > 0,
    );
  }
  if (!text) return "";
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > SUMMARY_MAX
    ? `${oneLine.slice(0, SUMMARY_MAX - 1)}…`
    : oneLine;
}

/**
 * Parse a `--<flag> <json>` value into an object. Writes the error and sets
 * exit code 1 on invalid JSON or a non-object value; returns null then.
 */
function parseJsonObjectFlag(raw: string, flag: string): JsonObject | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    writeError(`Invalid JSON for ${flag}.`);
    process.exitCode = 1;
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    writeError(`${flag} must be a JSON object, e.g. '{"title": "..."}'.`);
    process.exitCode = 1;
    return null;
  }
  return parsed as JsonObject;
}

/**
 * Resolve `--content <json>` / `--content-file <path>` into an object.
 * Returns `undefined` when neither flag was given, null after an error.
 */
function readContentFlags(opts: JsonObject): JsonObject | null | undefined {
  const inline = opts.content as string | undefined;
  const file = opts.contentFile as string | undefined;
  if (inline !== undefined && file !== undefined) {
    writeError("Pass --content or --content-file, not both.");
    process.exitCode = 1;
    return null;
  }
  if (inline !== undefined) return parseJsonObjectFlag(inline, "--content");
  if (file !== undefined) {
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      writeError(`Cannot read --content-file '${file}'.`);
      process.exitCode = 1;
      return null;
    }
    return parseJsonObjectFlag(raw, "--content-file");
  }
  return undefined;
}

type PaginationMeta = {
  page: number;
  limit: number;
  total_pages: number;
  total_count: number;
};

/** The `{data, meta}` envelope's meta, as outputList wants it (cf. memories). */
function paginationMeta(result: unknown): PaginationMeta | undefined {
  return (result as { meta?: PaginationMeta }).meta;
}

function errorContext(cmd: Command, learningId: string | undefined) {
  return {
    resource: "Learning",
    identifier: learningId,
    listCommand: "ixora learnings list",
    ...urlContext(cmd),
  };
}

/** 409 on create: an identity-keyed store already holds a record. */
function conflictMessage(learningType: string): string {
  return (
    `A '${learningType}' record already exists for that identity. ` +
    `Identity-keyed types (${IDENTITY_KEYED_TYPES.join(", ")}) keep one record ` +
    "per user/session/entity: find it with `ixora learnings list --type " +
    `${learningType} ...\` and change it with \`ixora learnings update <learning_id>\`.`
  );
}

learningsCommand
  .command("list")
  .description("List learnings")
  .option("--type <learning_type>", "Filter by learning type")
  .option("--namespace <ns>", "Filter by namespace")
  .option("--user-id <id>", "Filter by user ID")
  .option("--agent-id <id>", "Filter by agent ID")
  .option("--team-id <id>", "Filter by team ID")
  .option("--session-id <id>", "Filter by session ID")
  .option("--entity-id <id>", "Filter by entity ID")
  .option("--entity-type <type>", "Filter by entity type")
  .option("--limit <n>", "Results per page", parsePositiveInt, 20)
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .option("--sort-by <field>", "Sort field (created_at or updated_at)")
  .addOption(
    new Option("--sort-order <order>", "Sort order").choices(["asc", "desc"]),
  )
  .option("--db-id <id>", "Database ID")
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      const result = await client.learnings.list({
        learningType: opts.type,
        namespace: opts.namespace,
        userId: opts.userId,
        agentId: opts.agentId,
        teamId: opts.teamId,
        sessionId: opts.sessionId,
        entityId: opts.entityId,
        entityType: opts.entityType,
        limit: opts.limit,
        page: opts.page,
        sortBy: opts.sortBy,
        sortOrder: opts.sortOrder,
        dbId: opts.dbId,
      });

      const data = (result.data ?? []) as LearningResponse[];
      const format = getOutputFormat(cmd);
      const rows =
        format === "table"
          ? data.map((l) => ({
              learning_id: l.learning_id,
              learning_type: l.learning_type,
              namespace: l.namespace ?? "",
              user_id: l.user_id ?? "",
              agent_id: l.agent_id ?? "",
              summary: summarizeContent(l.content),
              updated_at: formatEpoch(l.updated_at),
            }))
          : (data as unknown as JsonObject[]);

      await outputList(cmd, rows, {
        columns: ["ID", "TYPE", "NAMESPACE", "USER", "AGENT", "SUMMARY", "UPDATED"],
        keys: [
          "learning_id",
          "learning_type",
          "namespace",
          "user_id",
          "agent_id",
          "summary",
          "updated_at",
        ],
        meta: paginationMeta(result),
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

learningsCommand
  .command("get")
  .argument("[learning_id]", "Learning ID; omit it to choose in a terminal")
  .description("Show a learning, including its content and metadata")
  .option("--db-id <id>", "Database ID")
  .action(async (learningId: string | undefined, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      learningId ??= await chooseLearning(cmd, client, opts.dbId);
      const learning = await client.learnings.get(learningId, {
        dbId: opts.dbId,
      });

      if (getOutputFormat(cmd) !== "table") {
        outputDetail(cmd, learning as unknown as JsonObject, {
          labels: [],
          keys: [],
        });
        return;
      }

      outputDetail(
        cmd,
        {
          learning_id: learning.learning_id,
          learning_type: learning.learning_type,
          namespace: learning.namespace ?? "",
          user_id: learning.user_id ?? "",
          agent_id: learning.agent_id ?? "",
          team_id: learning.team_id ?? "",
          session_id: learning.session_id ?? "",
          entity_id: learning.entity_id ?? "",
          entity_type: learning.entity_type ?? "",
          created_at: formatEpoch(learning.created_at),
          updated_at: formatEpoch(learning.updated_at),
        },
        {
          labels: [
            "Learning ID",
            "Type",
            "Namespace",
            "User ID",
            "Agent ID",
            "Team ID",
            "Session ID",
            "Entity ID",
            "Entity Type",
            "Created At",
            "Updated At",
          ],
          keys: [
            "learning_id",
            "learning_type",
            "namespace",
            "user_id",
            "agent_id",
            "team_id",
            "session_id",
            "entity_id",
            "entity_type",
            "created_at",
            "updated_at",
          ],
        },
      );
      process.stdout.write(
        `\nContent:\n${JSON.stringify(learning.content ?? {}, null, 2)}\n`,
      );
      process.stdout.write(
        `\nMetadata:\n${JSON.stringify(learning.metadata ?? {}, null, 2)}\n`,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, errorContext(cmd, learningId));
    }
  });

learningsCommand
  .command("create")
  .description("Create a learning (default type: learned_knowledge)")
  .option("--type <learning_type>", "Learning type", "learned_knowledge")
  .requiredOption("--namespace <ns>", CREATE_NAMESPACE_HELP)
  .option("--content <json>", "Content as a JSON object")
  .option("--content-file <path>", "Read the content JSON object from a file")
  .option("--title <text>", "learned_knowledge shorthand: title (with --learning)")
  .option("--learning <text>", "learned_knowledge shorthand: the lesson itself")
  .option("--context <text>", "learned_knowledge shorthand: when it applies")
  .option("--tags <csv>", "learned_knowledge shorthand: comma-separated tags")
  .option("--user-id <id>", "User ID")
  .option("--agent-id <id>", "Agent ID")
  .option("--team-id <id>", "Team ID")
  .option("--session-id <id>", "Session ID")
  .option("--entity-id <id>", "Entity ID")
  .option("--entity-type <type>", "Entity type")
  .option("--metadata <json>", "Metadata as a JSON object")
  .option("--db-id <id>", "Database ID")
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const learningType = opts.type as string;

      const shorthandGiven =
        opts.title !== undefined ||
        opts.learning !== undefined ||
        opts.context !== undefined ||
        opts.tags !== undefined;
      const explicitGiven =
        opts.content !== undefined || opts.contentFile !== undefined;

      if (shorthandGiven && explicitGiven) {
        writeError(
          "Pass --content/--content-file or the --title/--learning/--context/--tags shorthand, not both.",
        );
        process.exitCode = 1;
        return;
      }

      let content: JsonObject | undefined;
      if (shorthandGiven) {
        if (learningType !== "learned_knowledge") {
          writeError(
            `--title/--learning/--context/--tags build learned_knowledge content; pass --content for type '${learningType}'.`,
          );
          process.exitCode = 1;
          return;
        }
        // agno's LearnedKnowledge parser drops a record without both.
        if (!opts.title || !opts.learning) {
          writeError(
            "learned_knowledge needs both --title and --learning (agents skip records missing either).",
          );
          process.exitCode = 1;
          return;
        }
        content = { title: opts.title, learning: opts.learning };
        if (opts.context !== undefined) content.context = opts.context;
        if (opts.tags !== undefined) {
          content.tags = (opts.tags as string)
            .split(",")
            .map((t) => t.trim())
            .filter((t) => t.length > 0);
        }
      } else {
        const parsed = readContentFlags(opts);
        if (parsed === null) return;
        if (parsed === undefined) {
          writeError(
            learningType === "learned_knowledge"
              ? "Nothing to create: pass --content <json>, --content-file <path>, or --title plus --learning."
              : "Nothing to create: pass --content <json> or --content-file <path>.",
          );
          process.exitCode = 1;
          return;
        }
        content = parsed;
      }

      let metadata: JsonObject | undefined;
      if (opts.metadata !== undefined) {
        const parsed = parseJsonObjectFlag(opts.metadata as string, "--metadata");
        if (parsed === null) return;
        metadata = parsed;
      }

      const client = getClient(cmd);
      let learning: LearningResponse;
      try {
        learning = await client.learnings.create({
          learningType,
          content,
          namespace: opts.namespace,
          userId: opts.userId,
          agentId: opts.agentId,
          teamId: opts.teamId,
          sessionId: opts.sessionId,
          entityId: opts.entityId,
          entityType: opts.entityType,
          metadata,
          dbId: opts.dbId,
        });
      } catch (err) {
        if (err instanceof APIError && err.status === 409) {
          writeError(conflictMessage(learningType));
          process.exitCode = 1;
          return;
        }
        throw err;
      }

      if (getOutputFormat(cmd) !== "table") {
        printJson(learning);
      } else {
        writeSuccess(
          `Created learning ${learning.learning_id} (${learning.learning_type}, namespace ${learning.namespace ?? opts.namespace})`,
        );
      }
      if (learning.learning_type === "learned_knowledge") {
        // Ixora's learned_knowledge store is backed by the pgvector knowledge
        // base, which only the agent's own save_learning fills; this route
        // writes the learnings table, which search_learnings never reads.
        writeWarning(
          "learned_knowledge records created here are not returned by agents' search_learnings on Ixora " +
            "(the store reads the knowledge base). Use --type entity_memory for system facts; " +
            "see ixora-ai/ixora#282.",
        );
      }
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

learningsCommand
  .command("update")
  .argument("<learning_id>", "Learning ID")
  .description("Replace a learning's content and/or metadata")
  .option("--content <json>", "Replacement content as a JSON object")
  .option("--content-file <path>", "Read the replacement content from a file")
  .option("--metadata <json>", "Replacement metadata as a JSON object")
  .option("--db-id <id>", "Database ID")
  .action(async (learningId: string, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();

      const content = readContentFlags(opts);
      if (content === null) return;

      let metadata: JsonObject | undefined;
      if (opts.metadata !== undefined) {
        const parsed = parseJsonObjectFlag(opts.metadata as string, "--metadata");
        if (parsed === null) return;
        metadata = parsed;
      }

      if (content === undefined && metadata === undefined) {
        writeError(
          "Nothing to update: pass --content <json>, --content-file <path>, and/or --metadata <json>.",
        );
        process.exitCode = 1;
        return;
      }

      const client = getClient(cmd);
      await client.learnings.update(learningId, {
        content,
        metadata,
        dbId: opts.dbId,
      });

      reportMutation(
        cmd,
        { learning_id: learningId, action: "updated" },
        "Learning updated.",
      );
    } catch (err) {
      handleError(err, errorContext(cmd, learningId));
    }
  });

learningsCommand
  .command("delete")
  .argument("<learning_id>", "Learning ID")
  .description("Delete a learning")
  .option("--db-id <id>", "Database ID")
  .option(
    "--dry-run",
    "Verify the learning exists and emit the plan as JSON without deleting",
  )
  .action(async (learningId: string, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      if (isDryRun(cmd)) {
        await client.learnings.get(learningId, { dbId: opts.dbId });
        emitDryRunPlan({ action: "learnings.delete", target: learningId });
        return;
      }
      await client.learnings.delete(learningId, { dbId: opts.dbId });
      reportMutation(
        cmd,
        { learning_id: learningId, action: "deleted" },
        "Learning deleted.",
      );
    } catch (err) {
      handleError(err, errorContext(cmd, learningId));
    }
  });

learningsCommand
  .command("users")
  .description("List users that own learnings")
  .option("--type <learning_type>", "Only users with this learning type")
  .option("--user-id <id>", "Filter by user ID")
  .option("--limit <n>", "Results per page", parsePositiveInt, 20)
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
      const result = await client.learnings.listUsers({
        learningType: opts.type,
        userId: opts.userId,
        limit: opts.limit,
        page: opts.page,
        sortBy: opts.sortBy,
        sortOrder: opts.sortOrder,
        dbId: opts.dbId,
      });

      const data = (result.data ?? []) as LearningUserStats[];
      const rows =
        getOutputFormat(cmd) === "table"
          ? data.map((u) => ({
              user_id: u.user_id,
              last_updated: formatEpoch(u.last_learning_updated_at),
            }))
          : (data as unknown as JsonObject[]);

      await outputList(cmd, rows, {
        columns: ["USER", "LAST UPDATED"],
        keys: ["user_id", "last_updated"],
        meta: paginationMeta(result),
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

learningsCommand
  .command("delete-user")
  .argument("<user_id>", "User ID")
  .description("Delete a user's learnings (all types, or one with --type)")
  .option("--type <learning_type>", "Only delete this learning type")
  .option("--db-id <id>", "Database ID")
  .option(
    "--dry-run",
    "Verify the user has learnings and emit the plan as JSON without deleting",
  )
  .action(async (userId: string, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      if (isDryRun(cmd)) {
        const found = await client.learnings.listUsers({
          userId,
          learningType: opts.type,
          limit: 1,
          dbId: opts.dbId,
        });
        const users = (found.data ?? []) as LearningUserStats[];
        if (!users.some((u) => u.user_id === userId)) {
          writeError(
            `No learnings found for user '${userId}'${opts.type ? ` of type '${opts.type}'` : ""}. Run \`ixora learnings users\` to see users with learnings.`,
          );
          process.exitCode = 1;
          return;
        }
        emitDryRunPlan({
          action: "learnings.delete-user",
          target: userId,
          payload: { learning_type: opts.type ?? null },
        });
        return;
      }
      await client.learnings.deleteUser(userId, {
        learningType: opts.type,
        dbId: opts.dbId,
      });
      reportMutation(
        cmd,
        {
          user_id: userId,
          learning_type: opts.type ?? null,
          action: "deleted",
        },
        opts.type
          ? `Deleted ${opts.type} learnings for user ${userId}.`
          : `Deleted all learnings for user ${userId}.`,
      );
    } catch (err) {
      handleError(err, {
        resource: "User",
        identifier: userId,
        listCommand: "ixora learnings users",
        ...urlContext(cmd),
      });
    }
  });

/** One row of `GET /learnings/knowledge`. */
interface KnowledgeEntry {
  content_id: string;
  namespace: string;
  title: string | null;
  learning: string | null;
  context: string | null;
  tags: string[];
  created_at: number | null;
}

/**
 * The refusals of Ixora's learnings routes. Their messages say what is wrong,
 * so they print bare: without this a 404 would read as a generic "not found"
 * and a 400 would gain an "Invalid request:" prefix.
 */
const LEARNING_REFUSALS: Record<string, string | undefined> = {
  learning_not_found: undefined,
  learning_already_shared: undefined,
  learning_exists: "Pass --replace to overwrite the instance base's copy",
};

function learningErrorId(err: unknown): string | undefined {
  return err instanceof APIError && err.errorId && err.errorId in LEARNING_REFUSALS ? err.errorId : undefined;
}

function handleLearningError(err: unknown, cmd: Command): never {
  const errorId = learningErrorId(err);
  if (errorId === undefined) handleError(err, urlContext(cmd));
  const hint = LEARNING_REFUSALS[errorId];
  const message = sanitizeServerMessage((err as Error).message);
  writeError(hint ? `${message}\n  ${hint}` : message);
  process.exitCode = 1;
  process.exit();
}

learningsCommand
  .command("knowledge")
  .description(
    "List the learned knowledge of one namespace (default 'shared'); the content IDs are what `learnings promote` takes",
  )
  .option("--agent <id>", "The namespace of this agent's learnings")
  .option("--namespace <ns>", NAMESPACE_HELP)
  .option("--limit <n>", "Results per page", parsePositiveInt, 20)
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      if (opts.agent !== undefined && opts.namespace !== undefined) {
        writeError("Pass --agent or --namespace, not both.");
        process.exitCode = 1;
        return;
      }
      const query = new URLSearchParams();
      if (opts.agent !== undefined) query.set("agent_id", opts.agent);
      if (opts.namespace !== undefined) query.set("namespace", opts.namespace);
      query.set("limit", String(opts.limit));
      query.set("page", String(opts.page));
      const client = getClient(cmd);
      const result = await client.request<{ data: KnowledgeEntry[]; meta: Record<string, unknown> }>(
        "GET",
        `/learnings/knowledge?${query.toString()}`,
      );
      const data = result.data ?? [];
      const rows =
        getOutputFormat(cmd) === "table"
          ? data.map((k) => ({
              content_id: k.content_id,
              namespace: k.namespace,
              title: k.title ?? "",
              created_at: formatEpoch(k.created_at),
            }))
          : (data as unknown as JsonObject[]);
      await outputList(cmd, rows, {
        columns: ["CONTENT ID", "NAMESPACE", "TITLE", "CREATED"],
        keys: ["content_id", "namespace", "title", "created_at"],
        // The route's meta is {page, limit, total}; JSON output passes it on as is.
        meta: result.meta as unknown as PaginationMeta,
      });
    } catch (err) {
      handleLearningError(err, cmd);
    }
  });

learningsCommand
  .command("promote")
  .argument("<id>", "An entity learning ID (learnings list) or a learned knowledge content ID (learnings knowledge)")
  .description("Copy a learning into the instance base 'shared', where every agent that reads the base finds it (admin)")
  .option("--replace", "Overwrite the base's own copy of the same entity")
  .action(async (id: string, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      const replace = opts.replace === true;
      let result: JsonObject;
      try {
        result = await client.request<JsonObject>(
          "POST",
          `/learnings/${encodeURIComponent(id)}:promote`,
          jsonBody({ replace }),
        );
      } catch (err) {
        // Not an entity learning: try the id as learned knowledge.
        if (learningErrorId(err) !== "learning_not_found") throw err;
        result = await client.request<JsonObject>(
          "POST",
          `/learnings/knowledge/${encodeURIComponent(id)}:promote`,
          jsonBody({}),
        );
      }
      if (getOutputFormat(cmd) !== "table") {
        printJson(result);
        return;
      }
      const newId = (result.learning_id ?? result.content_id) as string;
      writeSuccess(
        `Promoted ${id} to namespace ${String(result.namespace)} as ${newId}` +
          (result.replaced === true ? ", replacing the base's copy." : "."),
      );
    } catch (err) {
      handleLearningError(err, cmd);
    }
  });

/** `get` with no learning_id: choose from the latest learnings. */
function chooseLearning(cmd: Command, client: AgentOSClient, dbId?: string): Promise<string> {
  return pickArgument(cmd, {
    what: "a learning ID",
    listCommand: "ixora learnings list",
    message: "Learning",
    empty: `No learnings on ${instanceLabel(cmd)} yet.`,
    load: async () =>
      pageChoices(await client.learnings.list({ limit: PICK_LIMIT, dbId }), "learning_id", (l) => ({
        label: summarizeContent(l.content as LearningResponse["content"]),
        details: [l.learning_type, ago(l.updated_at)],
      })),
  });
}
