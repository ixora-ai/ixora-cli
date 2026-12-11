import { APIError } from "@ibm/agentos-sdk";
import chalk from "chalk";
import { Command, InvalidArgumentError } from "commander";
import { parse } from "yaml";
import { IBMI_SOURCE_TYPE, type LoadedManifest, loadManifest, ManifestError } from "../lib/agent-manifest.js";
import { callParams } from "../lib/agent-sources.js";
import { jsonBody } from "../lib/agentos-admin.js";
import { getClient } from "../lib/agentos-client.js";
import { describeSourceRefusal, handleError, sanitizeServerMessage } from "../lib/agentos-errors.js";
import { parsePositiveInt } from "../lib/agentos-options.js";
import {
  getJsonFields,
  getOutputFormat,
  outputList,
  printJson,
  selectFields,
  writeError,
} from "../lib/agentos-output.js";
import { connectionPath, notFoundContext } from "./connections.js";

// `ixora explore -c <connection>` — read a database through the instance as a
// stored connection you may explore (`POST /connections/{ref}/explore`), with
// the password left in the instance's vault. `-c` is required: there is no
// default connection. On an `ibmi` connection the server's statement gate
// keeps every op read-only; on a Toolbox type (postgres, mysql, sqlite, …)
// `sql` runs whatever the login's grants allow, and `describe`, `related`,
// `validate` and `services` are refused with `explore_ibmi_only`. Every type
// answers with the toolkit's Envelope (HTTP 200, `ok` true or false); a
// refusal about the request or the connection is an HTTP error with an
// `error_id`.

type JsonObject = Record<string, unknown>;

/** One exploration operation, discriminated by `op`. */
interface ExploreBody extends JsonObject {
  op: string;
}

/** The toolkit result the route returns, whether the statement ran or not. */
interface Envelope {
  ok: boolean;
  command: string;
  data?: unknown;
  error?: { code: string; message: string; details?: JsonObject };
  meta?: {
    rows?: number;
    truncated?: boolean;
    ran_as?: string;
    connection?: string;
    via?: string;
    /** What the server could not do as asked, such as a schema filter it did not apply to some rows. */
    note?: string;
  };
  ixora?: { tool: string; elapsed_ms: number; source: string };
}

/**
 * Refusals whose server detail says what to fix, printed bare: another
 * owner's connection, a manifest or tool the server cannot resolve, a body
 * that does not validate.
 */
const REFUSALS: ReadonlySet<string> = new Set([
  "connection_not_owned",
  "manifest_invalid",
  "invalid_request",
  "explore_op_unsupported",
  "invalid_identifier",
]);

/**
 * Help for a leaf that takes a statement: after `--` (Commander reads a
 * leading `-` as an option), single-quoted, or from a file when it holds
 * string literals.
 */
function statementHelp(example: string): string {
  return [
    "",
    "A statement goes after --, with every option before it. Inside single quotes the",
    "shell changes nothing, so a statement with no apostrophe (') can be single-quoted:",
    `  ixora explore -c <connection> ${example} -- 'SELECT * FROM QSYS2.SYSTEM_STATUS_INFO'`,
    "A statement with string literals ('...') goes in a file:",
    `  ixora explore -c <connection> ${example} -- "$(cat stmt.sql)"`,
    "",
  ].join("\n");
}

export const exploreCommand = new Command("explore")
  .description("Read a database (IBM i, Postgres, MySQL, SQLite, …) as one of your connections (for building agents)")
  .option(
    "-c, --connection <name>",
    "The connection to read as (name or ID): one of yours, or an instance connection (required)",
  );

// ── Names ─────────────────────────────────────────────────────────────────

/**
 * One IBM i name as the host `ibmi` CLI folds it: upper-cased, unless it is
 * written in double quotes (the quotes are dropped and the case kept).
 * `GENERATE_SQL` and `RELATED_OBJECTS` take names as typed.
 */
function foldName(name: string): string {
  const quoted = /^"(.*)"$/s.exec(name);
  return quoted ? (quoted[1] ?? "") : name.toUpperCase();
}

/** `ordlib.ordhdr` → `ORDLIB.ORDHDR`; `ORDLIB."MixedCase"` → `ORDLIB.MixedCase`. */
function foldQualifiedName(name: string): string {
  const parts: string[] = [];
  let part = "";
  let quoted = false;
  for (const ch of name) {
    if (ch === '"') quoted = !quoted;
    if (ch === "." && !quoted) {
      parts.push(part);
      part = "";
    } else {
      part += ch;
    }
  }
  parts.push(part);
  return parts.map(foldName).join(".");
}

// ── Tool parameters ───────────────────────────────────────────────────────

/** `--param name=value`, repeatable → `{name: value}` (a repeated name: the last wins). */
function collectParam(
  value: string,
  previous: Record<string, string> = {},
): Record<string, string> {
  const eq = value.indexOf("=");
  if (eq <= 0) {
    throw new InvalidArgumentError("Expected name=value, e.g. --param customer=ACME.");
  }
  return { ...previous, [value.slice(0, eq)]: value.slice(eq + 1) };
}

function isMapping(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The tool's declaration: inline under `tools`, else in the `tools:` block of
 * a `tool_files` text. A text that does not parse is skipped.
 */
function toolDeclaration(loaded: LoadedManifest, tool: string): unknown {
  const inline = loaded.manifest.tools?.[tool];
  if (inline) return inline;
  for (const key of loaded.manifest.tool_files ?? []) {
    let parsed: unknown;
    try {
      parsed = parse(loaded.files[key] ?? "");
    } catch {
      continue;
    }
    const spec = isMapping(parsed) && isMapping(parsed.tools) ? parsed.tools[tool] : undefined;
    if (isMapping(spec)) return spec;
  }
  return undefined;
}

/** Names of the parameters a declaration types as `array`. */
function arrayParameters(spec: unknown): Set<string> {
  const params = isMapping(spec) && Array.isArray(spec.parameters) ? spec.parameters : [];
  return new Set(
    params.flatMap((p: unknown) =>
      isMapping(p) && p.type === "array" && typeof p.name === "string" ? [p.name] : [],
    ),
  );
}

/**
 * A JSON list as an array; anything else as the raw string, which the server
 * refuses for an array parameter ("must be a JSON array").
 */
function jsonArrayOr(raw: string): unknown {
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value : raw;
  } catch {
    return raw;
  }
}

interface ToolOptions {
  param?: Record<string, string>;
  params?: string;
  limit?: number;
}

/** Names of the parameters a declaration types as `string`. */
function stringParameters(spec: JsonObject): Set<string> {
  const params = Array.isArray(spec.parameters) ? spec.parameters : [];
  return new Set(
    params.flatMap((p: unknown) =>
      isMapping(p) && p.type === "string" && typeof p.name === "string" ? [p.name] : [],
    ),
  );
}

/**
 * `tool`: one tool of the manifest, found inline or in a `tool_files` text,
 * and its parameters (`--params` first, each `--param` over it). The tool is
 * sent as `definition` (its ixora/v3 document without `source`) with
 * `source_type`, the type of the source it names: `ibmi` for an `ibmi-sql`
 * tool, a Toolbox type for any other. The server checks it against the
 * connection's type.
 *
 * - An `ibmi-sql` tool's values stay strings (the server converts them to the
 *   declared type) except an `array` parameter's JSON list.
 * - Toolbox does not convert values, so a value that reads as JSON is sent
 *   typed, as `agents call` sends it, except for a parameter the tool
 *   declares as `string`.
 */
function toolBody(tool: string, path: string, options: ToolOptions): ExploreBody {
  const loaded = loadManifest(path);
  const spec = toolDeclaration(loaded, tool);
  if (!isMapping(spec)) {
    const defined = Object.keys(loaded.manifest.tools ?? {});
    throw new ManifestError(
      `Tool '${tool}' is not in this manifest${defined.length ? `; it defines ${defined.join(", ")}` : ""}${loaded.manifest.tool_files?.length ? " (and its tool_files)" : ""}.`,
    );
  }
  const { type: _type, source, ...declaration } = spec;
  const ibmi = spec.type === "ibmi-sql";
  const sourceType = typeof source === "string" ? loaded.manifest.sources?.[source]?.type : undefined;
  if (typeof sourceType !== "string" || (sourceType === IBMI_SOURCE_TYPE) !== ibmi) {
    const declared = Object.keys(loaded.manifest.sources ?? {});
    const kind = typeof sourceType !== "string" ? "" : ibmi ? "ibmi " : "Toolbox ";
    throw new ManifestError(
      `Tool '${tool}': its source ${JSON.stringify(source ?? null)} is not a declared ${kind}source of this manifest (${declared.join(", ") || "none"}).`,
    );
  }
  let parameters: Record<string, unknown>;
  if (ibmi) {
    const arrays = arrayParameters(spec);
    parameters = {
      ...callParams(options.params),
      ...Object.fromEntries(
        Object.entries(options.param ?? {}).map(([name, raw]) => [name, arrays.has(name) ? jsonArrayOr(raw) : raw]),
      ),
    };
  } else {
    const strings = stringParameters(spec);
    parameters = callParams(options.params, options.param);
    for (const [name, raw] of Object.entries(options.param ?? {})) {
      if (strings.has(name)) parameters[name] = raw;
    }
  }
  return {
    op: "tool",
    tool,
    parameters,
    definition: { type: spec.type, ...declaration },
    source_type: sourceType,
    ...(options.limit === undefined ? {} : { limit: options.limit }),
  } as ExploreBody;
}

// ── Request and output ────────────────────────────────────────────────────

/** The `-c` connection; null when it is missing. */
function connectionRef(cmd: Command): string | null {
  return cmd.optsWithGlobals<{ connection?: string }>().connection ?? null;
}

/** What `--json <fields>` projects: the rows, validate's referenced objects, or describe's object. */
function rowsOf(op: string, env: Envelope): JsonObject | JsonObject[] {
  if (op === "validate") {
    return (env.data as { referenced_objects: JsonObject[] }).referenced_objects;
  }
  return env.data as JsonObject | JsonObject[];
}

/**
 * `<ran_as> via <connection> · <n> rows · <ms> ms[ · truncated at <n> rows]`,
 * dim on stderr, then the server's `meta.note` on its own line.
 */
function writeFooter(env: Envelope): void {
  const meta = env.meta;
  if (meta?.ran_as) {
    const parts = [`${meta.ran_as} via ${meta.connection}`];
    if (meta.rows !== undefined) parts.push(`${meta.rows} rows`);
    const ms = env.ixora?.elapsed_ms;
    if (ms) parts.push(`${Math.round(ms)} ms`);
    if (meta.truncated) {
      parts.push(meta.rows === undefined ? "truncated" : `truncated at ${meta.rows} rows`);
    }
    process.stderr.write(`${chalk.dim(parts.join(" · "))}\n`);
  }
  if (meta?.note) process.stderr.write(`Note: ${meta.note}\n`);
}

/**
 * Envelope codes for a Toolbox process that is busy or did not start: the
 * instance's condition, not the user's, so exit 2 as `agents run` and
 * `agents call` do for `toolbox_at_capacity` and `toolbox_unavailable`.
 */
const INSTANCE_CODES: ReadonlySet<string> = new Set(["RUNTIME_TOOLBOX_AT_CAPACITY", "RUNTIME_TOOLBOX_UNAVAILABLE"]);

/** Table: the rows (describe: the DDL) and a footer naming who ran it. JSON: the envelope. Exit 1 when not `ok` (2 for an instance condition). */
async function printResult(cmd: Command, op: string, env: Envelope): Promise<void> {
  if (!env.ok) process.exitCode = INSTANCE_CODES.has(env.error?.code ?? "") ? 2 : 1;
  if (getOutputFormat(cmd) !== "table") {
    const fields = getJsonFields(cmd);
    printJson(fields && env.ok ? selectFields(rowsOf(op, env), fields) : env);
    return;
  }
  if (!env.ok) {
    writeError(`${env.error?.code}: ${env.error?.message}`);
  } else if (op === "describe") {
    const ddl = String((env.data as { sql?: unknown }).sql ?? "");
    process.stdout.write(ddl.endsWith("\n") ? ddl : `${ddl}\n`);
  } else {
    // A Toolbox tool can return nested values (Postgres `list_schemas` has a
    // `grants` object): a table cell shows them as JSON.
    const rows = (rowsOf(op, env) as JsonObject[]).map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([k, v]) => [k, v !== null && typeof v === "object" ? JSON.stringify(v) : v]),
      ),
    );
    const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))];
    await outputList(cmd, rows, { columns: keys, keys });
    if (op === "validate") {
      process.stderr.write(
        `Parse only: lists referenced objects; it does not check that they exist or that ${env.meta?.ran_as ?? "the connection"} may read them. An empty list can mean the statement does not parse. Run it with 'ixora explore sql', or test the tool with 'ixora explore tool'.\n`,
      );
    }
  }
  writeFooter(env);
}

/** Print a refusal the user acts on and exit 1; false for any other error. */
function reportExploreRefusal(err: unknown, ref: string): boolean {
  if (err instanceof APIError && err.errorId === "explore_ibmi_only") {
    // The hint names the connection, which handleError's context cannot carry.
    writeError(describeSourceRefusal(err, ref)?.message ?? sanitizeServerMessage(err.message));
  } else if (
    err instanceof ManifestError ||
    (err instanceof APIError && REFUSALS.has(err.errorId ?? ""))
  ) {
    writeError(err instanceof APIError ? sanitizeServerMessage(err.message) : err.message);
  } else {
    return false;
  }
  process.exitCode = 1;
  return true;
}

/** Run one operation as the `-c` connection and print its result. */
async function explore(cmd: Command, buildBody: () => ExploreBody): Promise<void> {
  const ref = connectionRef(cmd);
  if (ref === null) {
    writeError("Name a connection: ixora explore -c <connection> …");
    process.exitCode = 1;
    return;
  }
  try {
    const body = buildBody();
    const client = getClient(cmd);
    const env = await client.request<Envelope>(
      "POST",
      connectionPath(ref, "/explore"),
      jsonBody(body),
    );
    await printResult(cmd, body.op, env);
  } catch (err) {
    if (reportExploreRefusal(err, ref)) return;
    handleError(err, notFoundContext(cmd, ref));
  }
}

// ── Commands ──────────────────────────────────────────────────────────────

exploreCommand
  .command("schemas")
  .description(
    "List schemas: on IBM i Q* and SYS* included, at most 100 (narrow with --filter); on MySQL the databases; not on SQLite; on another type its list_schemas tool where it has one",
  )
  .option("--filter <pattern>", "SQL LIKE pattern on the schema name, e.g. 'ORD%'")
  .action(async (options: { filter?: string }, cmd: Command) => {
    await explore(cmd, () => ({ op: "schemas", filter: options.filter ?? "" }));
  });

exploreCommand
  .command("tables")
  .argument("[schema]", "Schema (library); required on IBM i, optional elsewhere (SQLite has none)")
  .description("List the tables in a schema (views and physical files too on IBM i), or in every schema the login may read")
  .action(async (schema: string | undefined, _options, cmd: Command) => {
    await explore(cmd, () => ({ op: "tables", ...(schema === undefined ? {} : { schema_name: schema }) }));
  });

exploreCommand
  .command("columns")
  .argument("<schema>", "Schema (library); on SQLite any name, such as main")
  .argument("<table>", "Table, view, or physical file")
  .description("List a table's columns (IBM i, postgres, mysql and sqlite)")
  .action(async (schema: string, table: string, _options, cmd: Command) => {
    await explore(cmd, () => ({ op: "columns", schema_name: schema, table_name: table }));
  });

exploreCommand
  .command("related")
  .argument("<library>", "Library of the file (upper-cased unless double-quoted)")
  .argument("<file>", "Database file (upper-cased unless double-quoted)")
  .option(
    "--type <type>",
    "Only this kind of object: INDEX, VIEW, TRIGGER, FOREIGN KEY, LOGICAL FILE, … (the server checks it)",
  )
  .description("List the objects that depend on a file: indexes, views, triggers, keys (IBM i only)")
  .action(async (library: string, file: string, options: { type?: string }, cmd: Command) => {
    await explore(cmd, () => ({
      op: "related",
      schema_name: foldName(library),
      table_name: foldName(file),
      object_type: options.type ?? "",
    }));
  });

exploreCommand
  .command("describe")
  .argument("<schema.object>", "Qualified object name (each part upper-cased unless double-quoted)")
  .option("--type <type>", "Object type: TABLE (default), VIEW, INDEX, PROCEDURE, FUNCTION, …")
  .description(
    "Print the DDL of SCHEMA.OBJECT (IBM i only; QSYS2.GENERATE_SQL; needs access read call or all)",
  )
  .action(async (name: string, options: { type?: string }, cmd: Command) => {
    await explore(cmd, () => ({
      op: "describe",
      object_name: foldQualifiedName(name),
      ...(options.type === undefined ? {} : { object_type: options.type }),
    }));
  });

exploreCommand
  .command("validate")
  .argument("<statement>", "SQL statement")
  .usage("[options] [--] <statement>")
  .description(
    "Parse a statement with the connection's naming and list the objects it references (IBM i only; no execution; does not check that they exist)",
  )
  .addHelpText("after", statementHelp("validate"))
  .action(async (statement: string, _options, cmd: Command) => {
    await explore(cmd, () => ({ op: "validate", statement }));
  });

exploreCommand
  .command("sql")
  .argument("<statement>", "One statement; on IBM i a SELECT, WITH, or VALUES")
  .usage("[options] [--] <statement>")
  .option("--limit <n>", "Rows to return (default 100, on IBM i at most the instance's IBMI_MAX_ROWS)", parsePositiveInt)
  .description(
    "Run one statement (default 100 rows). On IBM i only SELECT, WITH, or VALUES; on another type, where it has execute_sql, whatever the login's grants allow",
  )
  .addHelpText("after", statementHelp("sql --limit 5"))
  .action(async (statement: string, options: { limit?: number }, cmd: Command) => {
    await explore(cmd, () => ({
      op: "sql",
      statement,
      ...(options.limit === undefined ? {} : { limit: options.limit }),
    }));
  });

exploreCommand
  .command("services")
  .option("--filter <pattern>", "SQL LIKE pattern on SERVICE_NAME, in upper case, e.g. 'ACTIVE_JOB%'")
  .description("List IBM i SQL services (IBM i only; QSYS2.SERVICES_INFO)")
  .action(async (options: { filter?: string }, cmd: Command) => {
    await explore(cmd, () => ({ op: "services", filter: options.filter ?? "" }));
  });

exploreCommand
  .command("tool")
  .argument("<name>", "Tool name, as the manifest defines it")
  .argument("<manifest>", "Manifest file or folder (the argument `agents apply` takes)")
  .option(
    "-p, --param <name=value>",
    "A parameter the tool declares (repeatable; an array parameter takes a JSON list)",
    collectParam,
  )
  .option("--params <json>", "Every parameter as one JSON object; --param values override its keys")
  .option(
    "--limit <n>",
    "Rows to return (default 100); a tool's own limit parameter is --param limit=<n>",
    parsePositiveInt,
  )
  .description(
    "Run one SQL tool from an agent manifest, of any source type, with its parameters bound as the agent binds them (a confirm: true tool is refused)",
  )
  .action(async (name: string, path: string, options: ToolOptions, cmd: Command) => {
    await explore(cmd, () => toolBody(name, path, options));
  });
