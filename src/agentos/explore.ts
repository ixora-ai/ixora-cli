import { type AgentOSClient, APIError } from "@ibm/agentos-sdk";
import chalk from "chalk";
import { Command, InvalidArgumentError } from "commander";
import { parse } from "yaml";
import { isV3, type LoadedManifest, loadManifest, ManifestError } from "../lib/agent-manifest.js";
import type { ConnectionView } from "../lib/connection-document.js";
import { jsonBody } from "../lib/agentos-admin.js";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { handleError, sanitizeServerMessage } from "../lib/agentos-errors.js";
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

// `ixora explore` — read the IBM i through the instance as one of your own
// stored connections (`POST /connections/{ref}/explore`): its user profile,
// JDBC options, and library list, with the password left in the instance's
// vault. Read-only whatever the connection's `access`: the server decides
// what a statement may do. A statement's outcome is the toolkit's Envelope
// (HTTP 200, `ok` true or false); a refusal about the request or the
// connection is an HTTP error with an `error_id`.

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
  "unknown_tool",
  "invalid_request",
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
  .description("Read the IBM i as one of your connections, read-only (for building agents)")
  .option(
    "-c, --connection <name>",
    "One of your connections (name or ID); default: your default connection",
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
 * The tool's declaration: inline under `tools.ibmi`, else in the `tools:`
 * block of an `ibmi_files` text. A text that does not parse is skipped; the
 * server reports it (`manifest_invalid`).
 */
function toolDeclaration(loaded: LoadedManifest, tool: string): unknown {
  const inline = loaded.manifest.tools?.ibmi?.[tool];
  if (inline) return inline;
  for (const key of loaded.manifest.tools?.ibmi_files ?? []) {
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
  limit?: number;
}

/**
 * `tool`: the manifest's `tools` block and its `ibmi_files` texts, as apply
 * sends them, and the parameters. Values stay strings (the server converts
 * them to the declared type) except an `array` parameter's JSON list.
 */
function toolBody(tool: string, path: string, options: ToolOptions): ExploreBody {
  const loaded = loadManifest(path);
  if (isV3(loaded.manifest)) {
    throw new ManifestError(
      "explore tool runs ixora/v2 tools. For an ixora/v3 agent, apply it and call the tool: ixora agents call <agent_id> <tool> -p key=value",
    );
  }
  const tools = loaded.manifest.tools ?? {};
  const toolFiles = new Set(tools.ibmi_files ?? []);
  const arrays = arrayParameters(toolDeclaration(loaded, tool));
  return {
    op: "tool",
    tool,
    parameters: Object.fromEntries(
      Object.entries(options.param ?? {}).map(([name, raw]) => [
        name,
        arrays.has(name) ? jsonArrayOr(raw) : raw,
      ]),
    ),
    tools,
    files: Object.fromEntries(Object.entries(loaded.files).filter(([key]) => toolFiles.has(key))),
    ...(options.limit === undefined ? {} : { limit: options.limit }),
  };
}

// ── Request and output ────────────────────────────────────────────────────

/** `-c` as given, else the id of the caller's default connection. */
async function connectionRef(cmd: Command, client: AgentOSClient): Promise<string> {
  const given = cmd.optsWithGlobals<{ connection?: string }>().connection;
  if (given !== undefined) return given;
  const conn = await client.request<ConnectionView>("GET", "/connections:default");
  return conn.id;
}

/** What `--json <fields>` projects: the rows, validate's referenced objects, or describe's object. */
function rowsOf(op: string, env: Envelope): JsonObject | JsonObject[] {
  if (op === "validate") {
    return (env.data as { referenced_objects: JsonObject[] }).referenced_objects;
  }
  return env.data as JsonObject | JsonObject[];
}

/** `<ran_as> via <connection> · <n> rows · <ms> ms[ · truncated at <n> rows]`, dim on stderr. */
function writeFooter(env: Envelope): void {
  const meta = env.meta;
  if (!meta?.ran_as) return;
  const parts = [`${meta.ran_as} via ${meta.connection}`];
  if (meta.rows !== undefined) parts.push(`${meta.rows} rows`);
  const ms = env.ixora?.elapsed_ms;
  if (ms) parts.push(`${Math.round(ms)} ms`);
  if (meta.truncated) {
    parts.push(meta.rows === undefined ? "truncated" : `truncated at ${meta.rows} rows`);
  }
  process.stderr.write(`${chalk.dim(parts.join(" · "))}\n`);
}

/** Table: the rows (describe: the DDL) and a footer naming who ran it. JSON: the envelope. Exit 1 when not `ok`. */
async function printResult(cmd: Command, op: string, env: Envelope): Promise<void> {
  if (!env.ok) process.exitCode = 1;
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
    const rows = rowsOf(op, env) as JsonObject[];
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
function reportExploreRefusal(err: unknown, cmd: Command): boolean {
  if (err instanceof APIError && err.errorId === "no_default_connection") {
    writeError(
      `You have no default connection on ${instanceLabel(cmd)}. Pass -c <connection>, or set one: ixora connections default <name>`,
    );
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

/** Run one operation as `-c` (else your default connection) and print its result. */
async function explore(cmd: Command, buildBody: () => ExploreBody): Promise<void> {
  let ref: string | undefined;
  try {
    const body = buildBody();
    const client = getClient(cmd);
    ref = await connectionRef(cmd, client);
    const env = await client.request<Envelope>(
      "POST",
      connectionPath(ref, "/explore"),
      jsonBody(body),
    );
    await printResult(cmd, body.op, env);
  } catch (err) {
    if (reportExploreRefusal(err, cmd)) return;
    handleError(err, ref === undefined ? urlContext(cmd) : notFoundContext(cmd, ref));
  }
}

// ── Commands ──────────────────────────────────────────────────────────────

exploreCommand
  .command("schemas")
  .description("List schemas, Q* and SYS* included (at most 100: narrow with --filter)")
  .option("--filter <pattern>", "SQL LIKE pattern on the schema name, e.g. 'ORD%'")
  .action(async (options: { filter?: string }, cmd: Command) => {
    await explore(cmd, () => ({ op: "schemas", filter: options.filter ?? "" }));
  });

exploreCommand
  .command("tables")
  .argument("<schema>", "Schema (library)")
  .description("List the tables, views, and physical files in a schema (at most 100)")
  .action(async (schema: string, _options, cmd: Command) => {
    await explore(cmd, () => ({ op: "tables", schema_name: schema }));
  });

exploreCommand
  .command("columns")
  .argument("<schema>", "Schema (library)")
  .argument("<table>", "Table, view, or physical file")
  .description("List a table's columns")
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
  .description("List the objects that depend on a file: indexes, views, triggers, keys")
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
    "Print the DDL of SCHEMA.OBJECT (QSYS2.GENERATE_SQL; needs access read call or all)",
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
    "Parse a statement with the connection's naming and list the objects it references (no execution; does not check that they exist)",
  )
  .addHelpText("after", statementHelp("validate"))
  .action(async (statement: string, _options, cmd: Command) => {
    await explore(cmd, () => ({ op: "validate", statement }));
  });

exploreCommand
  .command("sql")
  .argument("<statement>", "One SELECT, WITH, or VALUES statement")
  .usage("[options] [--] <statement>")
  .option("--limit <n>", "Rows to return (default 100, at most the instance's IBMI_MAX_ROWS)", parsePositiveInt)
  .description("Run one read-only statement: SELECT, WITH, or VALUES (default 100 rows)")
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
  .description("List IBM i SQL services (QSYS2.SERVICES_INFO)")
  .action(async (options: { filter?: string }, cmd: Command) => {
    await explore(cmd, () => ({ op: "services", filter: options.filter ?? "" }));
  });

exploreCommand
  .command("tool")
  .argument("<name>", "Tool name, as the manifest defines it")
  .argument("<manifest>", "Manifest file or folder (the argument `agents apply` takes)")
  .option(
    "--param <name=value>",
    "A parameter the tool declares (repeatable; an array parameter takes a JSON list)",
    collectParam,
  )
  .option(
    "--limit <n>",
    "Rows to return (default 100); a tool's own limit parameter is --param limit=<n>",
    parsePositiveInt,
  )
  .description(
    "Run one SQL tool from an agent manifest, read-only, with its parameters bound as the agent binds them",
  )
  .action(async (name: string, path: string, options: ToolOptions, cmd: Command) => {
    await explore(cmd, () => toolBody(name, path, options));
  });
