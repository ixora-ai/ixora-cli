import { Command } from "commander";
import { formatMinute, formatTimestamp, jsonBody } from "../lib/agentos-admin.js";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { ConfigError, handleError } from "../lib/agentos-errors.js";
import { parsePositiveInt } from "../lib/agentos-options.js";
import {
  getOutputFormat,
  outputDetail,
  outputList,
  printJson,
  reportMutation,
} from "../lib/agentos-output.js";

// `ixora filesystems` — the files manifest agents keep across runs. The
// browse commands read agno's `/filesystem` routes (read-only; agno shows the
// stores of the agents the caller may read, and the Company files with
// `wiki:read`). `stores`, `private` and `public` read and change ixora's
// shared stores (`/file-stores`): a private store attaches only to its
// owner's agents.

type JsonObject = Record<string, unknown>;

interface Meta {
  page: number;
  limit: number;
  total_pages: number;
  total_count: number;
}

interface AttachedAgent {
  id: string;
  access: string;
}

/** A `/file-stores` row. */
interface FileStore {
  name: string;
  namespace: string;
  owner: string | null;
  private: boolean;
  agents: AttachedAgent[];
  created_at: string;
  updated_at: string;
}

const LIST = "ixora filesystems list";
const STORES = "ixora filesystems stores";

function str(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function query(base: string, params: Record<string, unknown>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `${base}?${qs}` : base;
}

function agentIds(agents: unknown): string {
  if (!Array.isArray(agents)) return "";
  return agents
    .map((a) => (typeof a === "string" ? a : str((a as JsonObject).id)))
    .join(", ");
}

/**
 * The filesystem a browse command reads, and its other argument. With
 * `--agent`, the agent's filesystem is read and a lone argument is the other
 * one (`read --agent perf-watch findings.md`); otherwise the first argument
 * is a filesystem ID from `list`.
 */
function target(
  first: string | undefined,
  second: string | undefined,
  opts: { agent?: string },
  what: string,
  required: boolean,
): { params: { filesystem_id?: string; agent_id?: string }; arg: string | undefined; label: string } {
  if (opts.agent && second === undefined) {
    if (required && first === undefined) throw new ConfigError(`Give the ${what}.`);
    return { params: { agent_id: opts.agent }, arg: first, label: opts.agent };
  }
  if (first === undefined) {
    throw new ConfigError(`Name the filesystem, as \`${LIST}\` shows its ID, or give --agent <id>.`);
  }
  if (required && second === undefined) throw new ConfigError(`Give the ${what}.`);
  return { params: { filesystem_id: first, agent_id: opts.agent }, arg: second, label: first };
}

function parseNonNegativeInt(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new ConfigError("--offset must be a whole number, 0 or more.");
  return n;
}

function fail(cmd: Command, err: unknown, resource: string, identifier?: string, listCommand = LIST): never {
  handleError(err, { resource, identifier, listCommand, ...urlContext(cmd) });
}

export const filesystemsCommand = new Command("filesystems").description(
  "Browse the files agents keep across runs, and manage shared file stores",
);

// ── browse: agno's /filesystem routes ──────────────────────────────────────

filesystemsCommand
  .command("list")
  .description("List the filesystems you can read: agent stores and the Company files")
  .option("--agent <id>", "Only this agent's filesystems")
  .option("--query <text>", "Only filesystems whose ID or namespace contains this")
  .option("--limit <n>", "Results per page (at most 100)", parsePositiveInt, 50)
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .action(async (_options, cmd: Command) => {
    try {
      const opts = cmd.opts();
      const result = await getClient(cmd).request<{ namespaces: JsonObject[]; meta: Meta }>(
        "GET",
        query("/filesystem/namespaces", {
          agent_id: opts.agent,
          query: opts.query,
          limit: opts.limit,
          page: opts.page,
        }),
      );
      const rows =
        getOutputFormat(cmd) === "table"
          ? result.namespaces.map((fs) => ({
              id: str(fs.id),
              kind: fs.company ? "company" : "store",
              agents: agentIds(fs.agents),
              files: str(fs.file_count),
              bytes: str(fs.total_bytes),
            }))
          : result.namespaces;
      await outputList(cmd, rows, {
        columns: ["ID", "KIND", "AGENTS", "FILES", "BYTES"],
        keys: ["id", "kind", "agents", "files", "bytes"],
        meta: result.meta,
      });
    } catch (err) {
      fail(cmd, err, "Agent", cmd.opts().agent, "ixora agents list");
    }
  });

filesystemsCommand
  .command("files")
  .argument("[filesystem]", `Filesystem ID, as \`${LIST}\` shows it; omit it for every filesystem`)
  .description("List files at any depth, across filesystems or in one")
  .option("--agent <id>", "Only this agent's filesystems")
  .option("--search <text>", "Only files whose contents contain this")
  .option("--sort <field>", "Sort by type, size or updated_at (default: path)")
  .option("--desc", "Sort in descending order")
  .option("--limit <n>", "Results per page (at most 100)", parsePositiveInt, 50)
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .action(async (filesystem: string | undefined, _options, cmd: Command) => {
    try {
      const opts = cmd.opts();
      const result = await getClient(cmd).request<{ entries: JsonObject[]; meta: Meta }>(
        "GET",
        query("/filesystem/files", {
          filesystem_id: filesystem,
          agent_id: opts.agent,
          query: opts.search,
          sort_by: opts.sort,
          sort_order: opts.desc ? "desc" : undefined,
          limit: opts.limit,
          page: opts.page,
        }),
      );
      const rows =
        getOutputFormat(cmd) === "table"
          ? result.entries.map((f) => ({
              filesystem: str(f.filesystem_id),
              path: str(f.path),
              bytes: str(f.size_bytes),
              updated: formatMinute(f.updated_at, ""),
              match: opts.search ? str(f.snippet) : "",
            }))
          : result.entries;
      await outputList(cmd, rows, {
        columns: opts.search
          ? ["FILESYSTEM", "PATH", "BYTES", "UPDATED", "MATCH"]
          : ["FILESYSTEM", "PATH", "BYTES", "UPDATED"],
        keys: opts.search
          ? ["filesystem", "path", "bytes", "updated", "match"]
          : ["filesystem", "path", "bytes", "updated"],
        meta: result.meta,
      });
    } catch (err) {
      fail(cmd, err, "Filesystem", filesystem);
    }
  });

filesystemsCommand
  .command("entries")
  .argument("[filesystem]", `Filesystem ID, as \`${LIST}\` shows it; leave it out with --agent`)
  .argument("[directory]", "Directory inside the filesystem (default: its top)")
  .description("List the files and folders directly under a directory")
  .option("--agent <id>", "The agent's filesystem, instead of an ID")
  .option("--sort <field>", "Sort by type, size or updated_at (default: path)")
  .option("--desc", "Sort in descending order")
  .option("--limit <n>", "Results per page (at most 100)", parsePositiveInt, 50)
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .action(async (first: string | undefined, second: string | undefined, _options, cmd: Command) => {
    try {
      const opts = cmd.opts();
      const { params, arg: directory } = target(first, second, opts, "directory", false);
      const result = await getClient(cmd).request<{ entries: JsonObject[]; meta: Meta }>(
        "GET",
        query("/filesystem/entries", {
          ...params,
          directory,
          sort_by: opts.sort,
          sort_order: opts.desc ? "desc" : undefined,
          limit: opts.limit,
          page: opts.page,
        }),
      );
      const rows =
        getOutputFormat(cmd) === "table"
          ? result.entries.map((e) => ({
              path: e.type === "directory" ? `${str(e.path)}/` : str(e.path),
              type: str(e.type),
              bytes: str(e.size_bytes),
              updated: formatMinute(e.updated_at, ""),
            }))
          : result.entries;
      await outputList(cmd, rows, {
        columns: ["PATH", "TYPE", "BYTES", "UPDATED"],
        keys: ["path", "type", "bytes", "updated"],
        meta: result.meta,
      });
    } catch (err) {
      fail(cmd, err, "Filesystem", first);
    }
  });

filesystemsCommand
  .command("read")
  .argument("[filesystem]", `Filesystem ID, as \`${LIST}\` shows it; leave it out with --agent`)
  .argument("[path]", "File path inside the filesystem")
  .description("Print a file")
  .option("--agent <id>", "The agent's filesystem, instead of an ID")
  .option("--offset <n>", "Read one part from this character offset, not the whole file", parseNonNegativeInt)
  .option("--user <name>", "Admins: read this user's partition")
  .action(async (first: string | undefined, second: string | undefined, _options, cmd: Command) => {
    let where: ReturnType<typeof target> | undefined;
    try {
      const opts = cmd.opts();
      where = target(first, second, opts, "file path", true);
      const client = getClient(cmd);
      const base = {
        ...where.params,
        path: where.arg,
        user_id: opts.user,
      };
      const offset = opts.offset as number | undefined;
      let read = await client.request<JsonObject>(
        "GET",
        query("/filesystem/content", { ...base, offset: offset ?? 0 }),
      );
      let content = str(read.content);
      // The server returns one part a read; without --offset, follow next_offset to the end.
      while (offset === undefined && typeof read.next_offset === "number") {
        read = await client.request<JsonObject>(
          "GET",
          query("/filesystem/content", { ...base, offset: read.next_offset }),
        );
        content += str(read.content);
      }
      if (getOutputFormat(cmd) !== "table") {
        printJson({ ...read, content });
        return;
      }
      process.stdout.write(content.endsWith("\n") || content === "" ? content : `${content}\n`);
      if (offset !== undefined && typeof read.next_offset === "number") {
        process.stderr.write(`The file continues. Read the next part with --offset ${read.next_offset}.\n`);
      }
    } catch (err) {
      const list = where?.params.filesystem_id
        ? `ixora filesystems files ${where.params.filesystem_id}`
        : `ixora filesystems files --agent ${where?.label ?? "<id>"}`;
      fail(cmd, err, "File", where?.arg, list);
    }
  });

filesystemsCommand
  .command("search")
  .argument("[filesystem]", `Filesystem ID, as \`${LIST}\` shows it; leave it out with --agent`)
  .argument("[text]", "Text to find in file contents")
  .description("Find files in one filesystem whose contents contain text")
  .option("--agent <id>", "The agent's filesystem, instead of an ID")
  .option("--dir <directory>", "Only files under this directory")
  .option("--user <name>", "Admins: search this user's partition")
  .option("--limit <n>", "Results per page (at most 100)", parsePositiveInt, 50)
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .action(async (first: string | undefined, second: string | undefined, _options, cmd: Command) => {
    try {
      const opts = cmd.opts();
      const { params, arg: text } = target(first, second, opts, "text to find", true);
      const result = await getClient(cmd).request<{ entries: JsonObject[]; meta: Meta }>(
        "GET",
        query("/filesystem/search", {
          ...params,
          query: text,
          directory: opts.dir,
          user_id: opts.user,
          limit: opts.limit,
          page: opts.page,
        }),
      );
      const rows =
        getOutputFormat(cmd) === "table"
          ? result.entries.map((e) => ({
              path: str(e.path),
              line: str(e.line),
              matches: str(e.match_count),
              snippet: str(e.snippet),
            }))
          : result.entries;
      await outputList(cmd, rows, {
        columns: ["PATH", "LINE", "MATCHES", "SNIPPET"],
        keys: ["path", "line", "matches", "snippet"],
        meta: result.meta,
      });
    } catch (err) {
      fail(cmd, err, "Filesystem", first);
    }
  });

// ── shared stores: ixora's /file-stores ────────────────────────────────────

function storeRow(store: FileStore): JsonObject {
  return {
    name: store.name,
    owner: store.owner ?? "",
    private: store.private ? "yes" : "no",
    agents: store.agents.map((a) => (a.access === "read" ? `${a.id} (read)` : a.id)).join(", "),
    updated: formatTimestamp(store.updated_at),
  };
}

filesystemsCommand
  .command("stores")
  .argument("[name]", "One shared store")
  .description("List shared file stores, or show one, with the agents that attach it")
  .action(async (name: string | undefined, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      if (name) {
        const store = await client.request<FileStore>("GET", `/file-stores/${encodeURIComponent(name)}`);
        outputDetail(cmd, getOutputFormat(cmd) === "table" ? { ...storeRow(store), namespace: store.namespace } : (store as unknown as JsonObject), {
          labels: ["Name", "Namespace", "Owner", "Private", "Agents", "Updated"],
          keys: ["name", "namespace", "owner", "private", "agents", "updated"],
        });
        return;
      }
      const stores = await client.request<FileStore[]>("GET", "/file-stores");
      await outputList(
        cmd,
        getOutputFormat(cmd) === "table" ? stores.map(storeRow) : (stores as unknown as JsonObject[]),
        {
          columns: ["NAME", "OWNER", "PRIVATE", "AGENTS", "UPDATED"],
          keys: ["name", "owner", "private", "agents", "updated"],
        },
      );
    } catch (err) {
      fail(cmd, err, "File store", name, STORES);
    }
  });

for (const [verb, isPrivate, effect] of [
  ["private", true, "Only its owner's agents attach it now"],
  ["public", false, "Any agent may attach it now"],
] as const) {
  filesystemsCommand
    .command(verb)
    .argument("<name>", `Shared store, as \`${STORES}\` lists it`)
    .description(
      isPrivate
        ? "Make a shared store private: only its owner's agents attach it (owner or admin)"
        : "Make a shared store public: any agent may attach it (owner or admin)",
    )
    .action(async (name: string, _options, cmd: Command) => {
      try {
        const store = await getClient(cmd).request<FileStore>(
          "PUT",
          `/file-stores/${encodeURIComponent(name)}`,
          jsonBody({ private: isPrivate }),
        );
        reportMutation(
          cmd,
          store as unknown as JsonObject,
          `Made the file store ${name} ${verb} on ${instanceLabel(cmd)}. ${effect}, from each agent's next run.`,
        );
      } catch (err) {
        fail(cmd, err, "File store", name, STORES);
      }
    });
}
