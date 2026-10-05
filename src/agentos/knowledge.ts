import { parsePositiveInt } from "../lib/agentos-options.js";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Command, Option } from "commander";
import { getBaseUrl, getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { handleError } from "../lib/agentos-errors.js";
import {
  getOutputFormat,
  outputDetail,
  outputList,
  printJson,
  reportMutation,
  writeError,
} from "../lib/agentos-output.js";
import { isPromptCancellation } from "../lib/agentos-admin.js";
import type { AgentOSClient } from "@worksofadam/agentos-sdk";
import { ago, PICK_LIMIT, pageChoices, pickArgument } from "../lib/agentos-pick.js";

/** A knowledge base as `GET /config` lists it. */
interface KnowledgeInstance {
  id?: string;
  name?: string;
  db_id?: string;
  table?: string;
}

/** `GET /config`, the part `knowledge bases` reads. */
interface ConfigShape {
  knowledge?: { knowledge_instances?: KnowledgeInstance[] };
}

/**
 * Build the discovery command that points a user at the content in their
 * knowledge base when a lookup by content_id fails, scoped to whichever
 * KB/DB they targeted so the suggestion is runnable as-is.
 */
function knowledgeListHint(opts: {
  knowledgeId?: string;
  dbId?: string;
}): string {
  if (opts.knowledgeId)
    return `ixora knowledge list --knowledge-id ${opts.knowledgeId}`;
  if (opts.dbId) return `ixora knowledge list --db-id ${opts.dbId}`;
  return "ixora knowledge list";
}

export const knowledgeCommand = new Command("knowledge").description(
  "Manage knowledge base",
);

knowledgeCommand
  .command("upload")
  .argument("[file_path]", "Local file path to upload")
  .description("Upload content to knowledge base")
  // Renamed from agno-cli's --url to --from-url to avoid collision with the
  // global --url AgentOS endpoint override.
  .option("--from-url <url>", "Upload from URL instead of file")
  .option("--name <name>", "Content name")
  .option("--description <desc>", "Content description")
  .option("--db-id <id>", "Database ID")
  .option("--knowledge-id <id>", "Knowledge base ID")
  .action(async (filePath: string | undefined, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);

      if (!filePath && !opts.fromUrl) {
        writeError("Provide a file path or --from-url");
        process.exitCode = 1;
        return;
      }

      if (filePath && opts.fromUrl) {
        writeError("Provide either a file path or --from-url, not both");
        process.exitCode = 1;
        return;
      }

      const uploadOpts: Record<string, unknown> = {
        name: opts.name,
        description: opts.description,
        dbId: opts.dbId,
        knowledgeId: opts.knowledgeId,
      };

      if (filePath) {
        const resolved = resolve(filePath);
        if (!existsSync(resolved)) {
          writeError(`File not found: ${resolved}`);
          process.exitCode = 1;
          return;
        }
        uploadOpts.file = resolved;
      } else {
        uploadOpts.url = opts.fromUrl;
      }

      const result = (await client.knowledge.upload(uploadOpts)) as Record<
        string,
        unknown
      >;

      const format = getOutputFormat(cmd);
      if (format === "json") {
        printJson(result);
      } else {
        outputDetail(
          cmd,
          {
            id: result.id ?? "",
            name: result.name ?? "",
            status: result.status ?? "",
            type: result.type ?? "",
          },
          {
            labels: ["ID", "Name", "Status", "Type"],
            keys: ["id", "name", "status", "type"],
          },
        );
      }
      process.stderr.write(
        `Check status: ixora knowledge status ${result.id}\n`,
      );
    } catch (err) {
      handleError(err, {
        resource: "Knowledge base",
        ...urlContext(cmd),
      });
    }
  });

knowledgeCommand
  .command("list")
  .description("List knowledge content")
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
  .option("--knowledge-id <id>", "Knowledge base ID")
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      const result = await client.knowledge.list({
        limit: opts.limit,
        page: opts.page,
        sortBy: opts.sortBy,
        sortOrder: opts.sortOrder,
        dbId: opts.dbId,
        knowledgeId: opts.knowledgeId,
      });

      const r = result as unknown as Record<string, unknown>;
      const data = r.data as Record<string, unknown>[];
      const meta = r.meta as
        | {
            page: number;
            limit: number;
            total_pages: number;
            total_count: number;
          }
        | undefined;

      await outputList(cmd, data, {
        columns: ["ID", "NAME", "STATUS", "TYPE"],
        keys: ["id", "name", "status", "type"],
        meta,
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

knowledgeCommand
  .command("get")
  .argument("[content_id]", "Content ID; omit it to choose in a terminal")
  .description("Get knowledge content details")
  .option("--db-id <id>", "Database ID")
  .option("--knowledge-id <id>", "Knowledge base ID")
  .action(async (contentId: string | undefined, _options, cmd) => {
    const opts = cmd.optsWithGlobals();
    try {
      const client = getClient(cmd);
      contentId ??= await chooseContent(cmd, client, opts);
      const result = await client.knowledge.get(contentId, {
        dbId: opts.dbId,
        knowledgeId: opts.knowledgeId,
      });

      const format = getOutputFormat(cmd);
      if (format === "json") {
        outputDetail(cmd, result as Record<string, unknown>, {
          labels: [],
          keys: [],
        });
        return;
      }

      const k = result as Record<string, unknown>;
      outputDetail(
        cmd,
        {
          id: k.id ?? "",
          name: k.name ?? "",
          status: k.status ?? "",
          type: k.type ?? "",
        },
        {
          labels: ["ID", "Name", "Status", "Type"],
          keys: ["id", "name", "status", "type"],
        },
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      // A 404 here is overwhelmingly a bad content_id (the positional arg);
      // the backend conflates it with a missing KB, so label it for the
      // common case and echo the id + a scoped discovery command.
      handleError(err, {
        resource: "Knowledge content",
        identifier: contentId,
        listCommand: knowledgeListHint(opts),
        ...urlContext(cmd),
      });
    }
  });

knowledgeCommand
  .command("search")
  .argument("<query>", "Search query")
  .description("Search knowledge base")
  .option(
    "--search-type <type>",
    "Search type: vector, keyword, hybrid",
    "vector",
  )
  .option("--max-results <n>", "Maximum results", parsePositiveInt,
  )
  .option(
    "--limit <n>",
    "Results per page",
    parsePositiveInt,
    20,
  )
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .option("--db-id <id>", "Database ID")
  .option("--knowledge-id <id>", "Knowledge base ID")
  .action(async (query: string, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      const result = await client.knowledge.search(query, {
        searchType: opts.searchType,
        maxResults: opts.maxResults,
        dbId: opts.dbId,
        knowledgeId: opts.knowledgeId,
        page: opts.page,
        limit: opts.limit,
      });

      const sr = result as unknown as Record<string, unknown>;
      const data = sr.data as Record<string, unknown>[];
      const meta = sr.meta as
        | {
            page: number;
            limit: number;
            total_pages: number;
            total_count: number;
          }
        | undefined;

      // Truncate content for table display only. JSON output is for
      // scripts and carries the full chunk text — the content record from
      // `knowledge get` is metadata-only, so search is the only path to it.
      const truncateForTable = getOutputFormat(cmd) === "table";
      await outputList(
        cmd,
        data.map((item) => {
          const rawContent = String(item.content ?? "");
          return {
            id: item.id ?? "",
            content:
              truncateForTable && rawContent.length > 80
                ? `${rawContent.substring(0, 77)}...`
                : rawContent,
            name: item.name ?? "",
            score: item.reranking_score ?? "",
          };
        }),
        {
          columns: ["ID", "CONTENT", "NAME", "SCORE"],
          keys: ["id", "content", "name", "score"],
          meta,
        },
      );
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

knowledgeCommand
  .command("status")
  .argument("<content_id>", "Content ID")
  .description("Get knowledge content processing status")
  .option("--db-id <id>", "Database ID")
  .option("--knowledge-id <id>", "Knowledge base ID")
  .action(async (contentId: string, _options, cmd) => {
    const opts = cmd.optsWithGlobals();
    try {
      const client = getClient(cmd);
      const result = await client.knowledge.getStatus(contentId, {
        dbId: opts.dbId,
        knowledgeId: opts.knowledgeId,
      });

      const s = result as Record<string, unknown>;
      const format = getOutputFormat(cmd);
      if (format === "json") {
        printJson(result);
      } else {
        outputDetail(
          cmd,
          {
            content_id: s.id ?? "",
            status: s.status ?? "",
            error: s.status_message ?? "",
          },
          {
            labels: ["Content ID", "Status", "Error"],
            keys: ["content_id", "status", "error"],
          },
        );
      }

      // The status endpoint returns 200 when processing terminally failed.
      // Never exit 0 on a failure the user asked about.
      const statusVal = String(s.status ?? "").toLowerCase();
      if (statusVal === "failed" || statusVal === "error") {
        const detail = String(s.status_message ?? "");
        writeError(
          `Content processing ${statusVal}${detail ? `: ${detail}` : "."}`,
        );
        process.exitCode = 1;
      }
    } catch (err) {
      // An unknown content_id is a 404, labelled as `knowledge get` does.
      handleError(err, {
        resource: "Knowledge content",
        identifier: contentId,
        listCommand: knowledgeListHint(opts),
        ...urlContext(cmd),
      });
    }
  });

knowledgeCommand
  .command("delete")
  .argument("<content_id>", "Content ID")
  .description("Delete knowledge content")
  .option("--db-id <id>", "Database ID")
  .option("--knowledge-id <id>", "Knowledge base ID")
  .action(async (contentId: string, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      await client.knowledge.delete(contentId, {
        dbId: opts.dbId,
        knowledgeId: opts.knowledgeId,
      });
      reportMutation(
        cmd,
        { content_id: contentId, action: "deleted" },
        "Knowledge content deleted.",
      );
    } catch (err) {
      handleError(err, { resource: "Knowledge base", ...urlContext(cmd) });
    }
  });

knowledgeCommand
  .command("delete-all")
  .description("Delete all knowledge content")
  .option("--db-id <id>", "Database ID")
  .option("--knowledge-id <id>", "Knowledge base ID")
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      await client.knowledge.deleteAll({
        dbId: opts.dbId,
        knowledgeId: opts.knowledgeId,
      });
      reportMutation(
        cmd,
        { knowledge_id: opts.knowledgeId ?? null, action: "deleted", scope: "all" },
        "All knowledge content deleted.",
      );
    } catch (err) {
      handleError(err, { resource: "Knowledge base", ...urlContext(cmd) });
    }
  });

knowledgeCommand
  .command("config")
  .description("Get knowledge base configuration")
  .option("--db-id <id>", "Database ID")
  .option("--knowledge-id <id>", "Knowledge base ID")
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      const result = await client.knowledge.getConfig({
        dbId: opts.dbId,
        knowledgeId: opts.knowledgeId,
      });

      const format = getOutputFormat(cmd);
      if (format === "json") {
        printJson(result);
        return;
      }

      const c = result as Record<string, unknown>;
      outputDetail(
        cmd,
        {
          readers: c.readers ? JSON.stringify(c.readers) : "",
          chunkers: c.chunkers ? JSON.stringify(c.chunkers) : "",
          vector_dbs: c.vector_dbs ? JSON.stringify(c.vector_dbs) : "",
        },
        {
          labels: ["Readers", "Chunkers", "Vector DBs"],
          keys: ["readers", "chunkers", "vector_dbs"],
        },
      );
    } catch (err) {
      handleError(err, { resource: "Knowledge base", ...urlContext(cmd) });
    }
  });

knowledgeCommand
  .command("bases")
  .description("List available knowledge bases")
  .action(async (_options, cmd) => {
    try {
      const client = getClient(cmd);
      const config = (await client.getConfig()) as unknown as ConfigShape;
      const instances: KnowledgeInstance[] =
        config.knowledge?.knowledge_instances ?? [];

      await outputList(cmd, instances as unknown as Record<string, unknown>[], {
        columns: ["ID", "NAME", "DB", "TABLE"],
        keys: ["id", "name", "db_id", "table"],
      });
    } catch (err) {
      handleError(err, { resource: "Knowledge base", ...urlContext(cmd) });
    }
  });

/** `get` with no content_id: choose from the knowledge contents. */
function chooseContent(
  cmd: Command,
  client: AgentOSClient,
  opts: { dbId?: string; knowledgeId?: string },
): Promise<string> {
  return pickArgument(cmd, {
    what: "a content ID",
    listCommand: knowledgeListHint(opts),
    message: "Content",
    empty: `No knowledge contents on ${instanceLabel(cmd)}. Add one first: ixora knowledge upload`,
    load: async () =>
      pageChoices(
        await client.knowledge.list({ limit: PICK_LIMIT, dbId: opts.dbId, knowledgeId: opts.knowledgeId }),
        "id",
        (k) => ({ label: k.name, details: [k.type, k.status] }),
      ),
  });
}
