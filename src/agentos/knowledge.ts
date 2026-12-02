import { parsePositiveInt } from "../lib/agentos-options.js";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Command, Option } from "commander";
import { APIError } from "@worksofadam/agentos-sdk";
import type { AgentOSClient } from "@worksofadam/agentos-sdk";
import { getBaseUrl, getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { handleError } from "../lib/agentos-errors.js";
import {
  getOutputFormat,
  outputDetail,
  outputList,
  printJson,
  reportMutation,
  writeError,
  writeWarning,
} from "../lib/agentos-output.js";
import { isPromptCancellation, jsonBody } from "../lib/agentos-admin.js";
import { ago, canPick, needArgument, PICK_LIMIT, pageChoices, pickArgument, pickOne } from "../lib/agentos-pick.js";
import { confirmed } from "./roles.js";

/** A knowledge base as `GET /knowledge-bases` lists it. */
export interface KnowledgeBase {
  id: string;
  name: string;
  description: string;
  embedder: string | null;
  dimensions: number | null;
  table_name: string;
  builtin: boolean;
  /** agno's id: the `knowledge_id` of the content, status and search routes. */
  knowledge_id: string | null;
  created_by: string | null;
  created_at: string | null;
  updated_at: string | null;
  available: boolean;
  documents: number | null;
  agents: string[];
}

/** agno's knowledge ids look like a UUID: they need no lookup. */
const AGNO_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const basePath = (ref: string, suffix = "") => `/knowledge-bases/${encodeURIComponent(ref)}${suffix}`;

/**
 * The `knowledge_id` agno's knowledge routes take for `--knowledge-id`: a
 * knowledge base's id or name becomes agno's id for it. An agno id, or a name
 * the instance does not know, passes through unchanged (agno answers).
 */
export async function knowledgeIdOf(
  client: AgentOSClient,
  ref: string | undefined,
): Promise<string | undefined> {
  if (ref === undefined || AGNO_ID.test(ref)) return ref;
  try {
    const base = await client.request<KnowledgeBase>("GET", basePath(ref));
    return base.knowledge_id ?? ref;
  } catch (err) {
    if (err instanceof APIError && err.status === 404) return ref;
    throw err;
  }
}

/** `a, b` or `(none)`. */
function agentsText(agents: string[]): string {
  return agents.length ? agents.join(", ") : "(none)";
}

/** The knowledge base `ref` names, chosen in a terminal when omitted. */
async function chooseBase(
  cmd: Command,
  ref: string | undefined,
  message: string,
  customOnly: boolean,
): Promise<string> {
  if (ref !== undefined) return ref;
  if (!canPick(cmd)) throw needArgument("a knowledge base id", "ixora knowledge bases");
  const bases = await getClient(cmd).request<KnowledgeBase[]>("GET", "/knowledge-bases");
  return pickOne(
    message,
    bases.map((b) => ({
      name: `${b.id}  ${b.name}`,
      value: b.id,
      description: b.embedder ?? undefined,
      disabled: customOnly && b.builtin ? "built-in" : false,
    })),
    { empty: `No knowledge bases on ${instanceLabel(cmd)}. Create one: ixora knowledge create "<name>"` },
  );
}

/** One knowledge base, as `get`, `create` and `update` print it. */
function printBase(cmd: Command, b: KnowledgeBase, extra: Record<string, unknown> = {}): void {
  if (getOutputFormat(cmd) !== "table") {
    outputDetail(cmd, { ...b, ...extra } as unknown as Record<string, unknown>, { labels: [], keys: [] });
    return;
  }
  outputDetail(
    cmd,
    {
      id: b.id,
      name: b.name,
      description: b.description || "(none)",
      embedder: b.available ? (b.embedder ?? "") : `${b.embedder ?? ""} (unavailable)`,
      dimensions: b.dimensions ?? "",
      documents: b.documents ?? "",
      created_by: b.builtin ? "(built-in)" : (b.created_by ?? ""),
      knowledge_id: b.knowledge_id ?? "",
      agents: agentsText(b.agents),
    },
    {
      labels: ["ID", "Name", "Description", "Embedder", "Dimensions", "Documents", "Created by", "Knowledge ID", "Agents"],
      keys: ["id", "name", "description", "embedder", "dimensions", "documents", "created_by", "knowledge_id", "agents"],
    },
  );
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
        knowledgeId: await knowledgeIdOf(client, opts.knowledgeId),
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
      const scope = opts.knowledgeId ? ` --knowledge-id ${opts.knowledgeId}` : "";
      process.stderr.write(
        `Check status: ixora knowledge status ${result.id}${scope}\n`,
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
        knowledgeId: await knowledgeIdOf(client, opts.knowledgeId),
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
  .argument("[id]", "Knowledge base id or name, or a content ID; omit it to choose content in a terminal")
  .description(
    "Show a knowledge base (embedder, documents, agents that use it), or knowledge content by its ID",
  )
  .option("--db-id <id>", "Database ID (content)")
  .option("--knowledge-id <id>", "Knowledge base of the content: its id, name, or agno ID")
  .action(async (contentId: string | undefined, _options, cmd) => {
    const opts = cmd.optsWithGlobals();
    try {
      const client = getClient(cmd);
      // A knowledge base first: content IDs never name one. --knowledge-id
      // or --db-id say the argument is content.
      if (contentId !== undefined && !opts.knowledgeId && !opts.dbId) {
        try {
          printBase(cmd, await client.request<KnowledgeBase>("GET", basePath(contentId)));
          return;
        } catch (err) {
          if (!(err instanceof APIError && err.status === 404)) throw err;
        }
      }
      contentId ??= await chooseContent(cmd, client, opts);
      const result = await client.knowledge.get(contentId, {
        dbId: opts.dbId,
        knowledgeId: await knowledgeIdOf(client, opts.knowledgeId),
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
        knowledgeId: await knowledgeIdOf(client, opts.knowledgeId),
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
        knowledgeId: await knowledgeIdOf(client, opts.knowledgeId),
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
        knowledgeId: await knowledgeIdOf(client, opts.knowledgeId),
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
        knowledgeId: await knowledgeIdOf(client, opts.knowledgeId),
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
        knowledgeId: await knowledgeIdOf(client, opts.knowledgeId),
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
  .description("List the knowledge bases: built-in and created, with embedder, creator and document count")
  .action(async (_options, cmd) => {
    try {
      const bases = await getClient(cmd).request<KnowledgeBase[]>("GET", "/knowledge-bases");
      const table = getOutputFormat(cmd) === "table";
      await outputList(
        cmd,
        (table
          ? bases.map((b) => ({
              ...b,
              embedder: b.available ? (b.embedder ?? "") : `${b.embedder ?? ""} (unavailable)`,
              created_by: b.builtin ? "(built-in)" : (b.created_by ?? ""),
              documents: b.documents ?? "",
            }))
          : bases) as unknown as Record<string, unknown>[],
        {
          columns: ["ID", "NAME", "EMBEDDER", "CREATED BY", "DOCUMENTS"],
          keys: ["id", "name", "embedder", "created_by", "documents"],
        },
      );
    } catch (err) {
      handleError(err, { resource: "Knowledge base", ...urlContext(cmd) });
    }
  });

knowledgeCommand
  .command("create")
  .argument("<name>", "Display name; its id (a slug) comes from it and never changes")
  .description("Create a knowledge base: the server embeds one test string to check the embedder")
  .option("--embedder <provider:model>", "Embedding model (default: the instance's IXORA_EMBEDDING_MODEL)")
  .option("--description <text>", "What it holds")
  .action(async (name: string, options: { embedder?: string; description?: string }, cmd) => {
    try {
      const body: Record<string, unknown> = { name };
      if (options.embedder !== undefined) body.embedder = options.embedder;
      if (options.description !== undefined) body.description = options.description;
      const b = await getClient(cmd).request<KnowledgeBase>("POST", "/knowledge-bases", jsonBody(body));
      printBase(cmd, b);
      if (getOutputFormat(cmd) === "table") {
        process.stderr.write(
          `Created knowledge base ${b.id} on ${instanceLabel(cmd)}. Add content: ixora knowledge upload <file> --knowledge-id ${b.id}\n`,
        );
      }
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

knowledgeCommand
  .command("update")
  .argument("[id]", "Knowledge base id or name; omit it to choose in a terminal")
  .description("Change a knowledge base's display name or description (its id stays)")
  .option("--name <name>", "New display name")
  .option("--description <text>", "New description")
  .action(async (ref: string | undefined, options: { name?: string; description?: string }, cmd) => {
    try {
      if (options.name === undefined && options.description === undefined) {
        writeError("Nothing to update. Pass --name or --description.");
        process.exitCode = 1;
        return;
      }
      const id = await chooseBase(cmd, ref, "Knowledge base to update", true);
      const body: Record<string, unknown> = {};
      if (options.name !== undefined) body.name = options.name;
      if (options.description !== undefined) body.description = options.description;
      const b = await getClient(cmd).request<KnowledgeBase>("PATCH", basePath(id), jsonBody(body));
      printBase(cmd, b);
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, urlContext(cmd));
    }
  });

knowledgeCommand
  .command("set-embedder")
  .argument("[id]", "Knowledge base id or name; omit it to choose in a terminal")
  .argument("[embedder]", "New embedding model, provider:model")
  .description("Re-embed every document of a knowledge base with another embedding model (no re-upload)")
  .option("--yes", "Re-embed without the confirmation prompt")
  .action(async (ref: string | undefined, embedder: string | undefined, options: { yes?: boolean }, cmd) => {
    try {
      const client = getClient(cmd);
      const id = await chooseBase(cmd, ref, "Knowledge base to re-embed", true);
      if (embedder === undefined) {
        writeError("Give the new embedding model as provider:model, for example ollama:nomic-embed-text.");
        process.exitCode = 1;
        return;
      }
      const current = await client.request<KnowledgeBase>("GET", basePath(id));
      const ok = await confirmed(
        options.yes,
        `Re-embed ${current.id} (${current.documents ?? 0} documents) with ${embedder}, replacing ${current.embedder}? ` +
          `Search uses the new model from then on. Agents that use it: ${agentsText(current.agents)}.`,
        "re-embed",
      );
      if (!ok) return;
      const b = await client.request<KnowledgeBase & { reembedded: number }>(
        "POST",
        basePath(id, "/embedder"),
        jsonBody({ embedder }),
      );
      printBase(cmd, b, { reembedded: b.reembedded });
      if (getOutputFormat(cmd) === "table") {
        process.stderr.write(`Re-embedded ${b.reembedded} chunks of ${b.id} with ${b.embedder}.\n`);
      }
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, urlContext(cmd));
    }
  });

knowledgeCommand
  .command("remove")
  .argument("[id]", "Knowledge base id or name; omit it to choose in a terminal")
  .description("Remove a knowledge base and all its content; agents that use it find it missing")
  .option("--yes", "Remove without the confirmation prompt")
  .action(async (ref: string | undefined, options: { yes?: boolean }, cmd) => {
    try {
      const client = getClient(cmd);
      const id = await chooseBase(cmd, ref, "Knowledge base to remove", true);
      const current = await client.request<KnowledgeBase>("GET", basePath(id));
      const ok = await confirmed(
        options.yes,
        `Remove knowledge base ${current.id} and its ${current.documents ?? 0} documents on ${instanceLabel(cmd)}? ` +
          `This cannot be undone. Agents that use it: ${agentsText(current.agents)}.`,
        "remove",
      );
      if (!ok) return;
      const result = await client.request<{ id: string; removed: boolean; agents: string[] }>(
        "DELETE",
        basePath(current.id),
      );
      reportMutation(cmd, result as unknown as Record<string, unknown>, `Removed knowledge base ${result.id}.`);
      if (getOutputFormat(cmd) === "table" && result.agents.length) {
        writeWarning(
          `These agents name it and find it missing on their next run: ${result.agents.join(", ")}. Remove it from their manifests.`,
        );
      }
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, urlContext(cmd));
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
        await client.knowledge.list({ limit: PICK_LIMIT, dbId: opts.dbId, knowledgeId: await knowledgeIdOf(client, opts.knowledgeId) }),
        "id",
        (k) => ({ label: k.name, details: [k.type, k.status] }),
      ),
  });
}
