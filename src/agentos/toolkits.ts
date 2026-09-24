import { APIError } from "@worksofadam/agentos-sdk";
import { Command, InvalidArgumentError, Option } from "commander";
import {
  isPromptCancellation,
  jsonBody,
  promptSecret,
  readStdinSecret,
} from "../lib/agentos-admin.js";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { ConfigError, handleError } from "../lib/agentos-errors.js";
import { parsePositiveInt } from "../lib/agentos-options.js";
import {
  fmt,
  getOutputFormat,
  isWideOutput,
  outputDetail,
  outputList,
  printJson,
  reportMutation,
  writeError,
  writeSuccess,
  writeTable,
  writeWarning,
} from "../lib/agentos-output.js";
import { emitDryRunPlan, isDryRun } from "../lib/dry-run.js";

// `ixora toolkits` — external MCP servers stored on the instance
// (`/toolkits`), which manifest agents name under `tools.toolkits`. Anyone may
// add one and owns it; everyone sees the definitions. Header values (API keys,
// tokens) go from a masked prompt or stdin to the instance's vault: never on
// argv, never in output, and the API never returns them. Every run through a
// toolkit uses its owner's header values and sends data to its host.
//
// The server URL is `add`'s second argument and `update --server-url`, and the
// call timeout is `--call-timeout`: the root program owns `--url` (the AgentOS
// endpoint) and `--timeout` (the request timeout) and consumes them wherever
// they appear on the command line.

const TRANSPORTS = ["streamable-http", "sse"];
/** An RFC 7230 token: what an HTTP header name may be. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

type JsonObject = Record<string, unknown>;

/** A toolkit as the server shows it (header names, never values). */
export interface Toolkit {
  id: string | null;
  name: string;
  /** null for the built-in `web`. */
  owner: string | null;
  builtin: boolean;
  url: string;
  host: string;
  transport: "streamable-http" | "sse";
  /** null: every tool the server offers. */
  include_tools: string[] | null;
  exclude_tools: string[];
  confirm: string[];
  tool_name_prefix: string | null;
  timeout_seconds: number | null;
  shared: boolean;
  header_names: string[];
  created_at: string | null;
  updated_at: string | null;
  /** On `GET /toolkits/{name}` only: agents whose current config uses it. */
  agents?: string[];
}

/** `POST /toolkits/{name}/test`. */
export interface ToolkitTestResult {
  name: string;
  host: string;
  tools: Array<{ name: string; agent_name: string; description: string; confirm: boolean }>;
  /** Names in include/exclude/confirm the server does not offer. */
  missing: string[];
}

export const toolkitsCommand = new Command("toolkits").description(
  "Manage toolkits: external MCP servers agents can call (sends data outside the instance)",
);

// ── Option coercers ───────────────────────────────────────────────────────

function collectTool(value: string, previous: string[] = []): string[] {
  const tool = value.trim();
  if (!tool) throw new InvalidArgumentError("Must not be empty.");
  return [...previous, tool];
}

/**
 * Collects `--header` / `--remove-header` as given; `checkHeaderOptions`
 * validates them in the action. Commander echoes a value its coercer rejects,
 * and `--header 'Authorization: Bearer …'` (curl's form) would print the token.
 */
function collectHeaderName(value: string, previous: string[] = []): string[] {
  return [...previous, value.trim()];
}

function parseTimeout(value: string): number {
  const seconds = parsePositiveInt(value);
  if (seconds > 300) throw new InvalidArgumentError("Must be 1-300 seconds.");
  return seconds;
}

function transportOption(description: string): Option {
  return new Option("--transport <transport>", description).choices(TRANSPORTS);
}

// ── Headers ───────────────────────────────────────────────────────────────

/**
 * `--header-stdin` input → `{Name: value}`: one `Name: value` per line, blank
 * lines skipped. Errors name the line number, never its text, so a value
 * never reaches the terminal.
 */
export function parseHeaderLines(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  const seen = new Set<string>();
  text.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    const colon = line.indexOf(":");
    const name = colon > 0 ? line.slice(0, colon).trim() : "";
    const value = colon > 0 ? line.slice(colon + 1).trim() : "";
    if (!HEADER_NAME.test(name) || !value) {
      throw new ConfigError(`--header-stdin line ${i + 1}: expected 'Name: value'.`);
    }
    if (seen.has(name.toLowerCase())) {
      throw new ConfigError(`--header-stdin: header ${name} is given twice.`);
    }
    seen.add(name.toLowerCase());
    headers[name] = value;
  });
  if (seen.size === 0) throw new ConfigError("--header-stdin: no 'Name: value' lines were piped.");
  return headers;
}

async function readHeaderStdin(): Promise<Record<string, string>> {
  return parseHeaderLines(await readStdinSecret("--header-stdin"));
}

/** A masked prompt per header name; the caller has checked for a terminal. */
async function promptHeaders(toolkit: string, names: string[]): Promise<Record<string, string>> {
  const headers: Record<string, string> = {};
  for (const name of names) {
    headers[name] = await promptSecret(`Value for header ${name} on toolkit ${toolkit}:`);
  }
  return headers;
}

function needTerminal(): ConfigError {
  return new ConfigError(
    "No terminal to prompt for header values. Pipe them as 'Name: value' lines with --header-stdin.",
  );
}

// ── Helpers ───────────────────────────────────────────────────────────────

function toolkitPath(name: string, suffix = ""): string {
  return `/toolkits/${encodeURIComponent(name)}${suffix}`;
}

function notFoundContext(cmd: Command, name: string) {
  return {
    resource: "Toolkit",
    identifier: name,
    listCommand: "ixora toolkits list",
    ...urlContext(cmd),
  };
}

/**
 * Refusals whose detail says what to fix, printed bare rather than as
 * `Invalid request:` / `Validation error:` / `Server error:`: a refused URL,
 * a url change without the header values, a bad definition, an MCP server
 * that could not be reached. The 403s and 409s print bare through
 * `handleError`.
 */
const REFUSALS: ReadonlySet<string> = new Set([
  "toolkit_url_refused",
  "toolkit_headers_required",
  "invalid_toolkit",
  "toolkit_unreachable",
]);

function reportRefusal(err: unknown): boolean {
  if (!(err instanceof APIError) || !REFUSALS.has(err.errorId ?? "")) return false;
  writeError(err.message);
  process.exitCode = 1;
  return true;
}

/**
 * agno refuses to build a toolkit whose include or exclude list names a tool
 * the server does not offer, so agents lose the whole toolkit; an unknown
 * confirm name only logs a warning, and the toolkit still attaches.
 */
function missingToolWarning(name: string, tool: string, toolkit: Toolkit | undefined): string {
  const list = toolkit?.include_tools?.includes(tool)
    ? "include"
    : toolkit?.exclude_tools.includes(tool)
      ? "exclude"
      : "confirm";
  const consequence =
    list === "confirm"
      ? "agents still get the toolkit, and this entry has no effect"
      : "agents run without this toolkit until you fix it";
  return `${name}'s ${list} list names '${tool}', which the server does not offer; ${consequence} (ixora toolkits update ${name}).`;
}

function joinedOr(values: string[] | null | undefined, empty: string): string {
  return values && values.length > 0 ? values.join(", ") : empty;
}

/** The definition fields `add` and `update` share, as the API names them. */
interface DefinitionOptions {
  serverUrl?: string;
  transport?: string;
  include?: string[];
  exclude?: string[];
  confirm?: string[];
  prefix?: string;
  callTimeout?: number;
  header?: string[];
  headerStdin?: boolean;
}

function definitionBody(opts: DefinitionOptions): JsonObject {
  const body: JsonObject = {};
  if (opts.serverUrl !== undefined) body.url = opts.serverUrl;
  if (opts.transport !== undefined) body.transport = opts.transport;
  if (opts.include !== undefined) body.include_tools = opts.include;
  if (opts.exclude !== undefined) body.exclude_tools = opts.exclude;
  if (opts.confirm !== undefined) body.confirm = opts.confirm;
  if (opts.prefix !== undefined) body.tool_name_prefix = opts.prefix;
  if (opts.callTimeout !== undefined) body.timeout_seconds = opts.callTimeout;
  return body;
}

/** Header names only, each once; errors never echo a malformed one (it may hold a value). */
function checkHeaderNames(flag: string, names: string[] | undefined): void {
  const seen = new Set<string>();
  for (const name of names ?? []) {
    if (!HEADER_NAME.test(name)) {
      throw new ConfigError(
        `${flag} takes an HTTP header name such as Authorization or X-Api-Key; the value is prompted, never passed on the command line.`,
      );
    }
    if (seen.has(name.toLowerCase())) throw new ConfigError(`Header ${name} is named twice.`);
    seen.add(name.toLowerCase());
  }
}

function checkHeaderOptions(opts: DefinitionOptions & { removeHeader?: string[] }): void {
  if (opts.header && opts.headerStdin) {
    throw new ConfigError("Pass --header or --header-stdin, not both.");
  }
  checkHeaderNames("--header", opts.header);
  checkHeaderNames("--remove-header", opts.removeHeader);
}

// ── Commands ──────────────────────────────────────────────────────────────

interface AddOptions extends DefinitionOptions {
  shared?: boolean;
}

toolkitsCommand
  .command("add")
  .argument("<name>", "Toolkit name: lower case, digits, underscores (agents' tools become <name>_<tool>)")
  .argument("<url>", "The MCP server's URL (https; members only reach public hosts)")
  .description("Store an external MCP server as a toolkit; you own it (header values are prompted)")
  .addOption(transportOption("MCP transport (default: streamable-http)"))
  .option("--include <tool>", "Offer only this tool (repeatable; default: all)", collectTool)
  .option("--exclude <tool>", "Never offer this tool (repeatable)", collectTool)
  .option("--confirm <tool>", "Pause runs for approval before this tool (repeatable)", collectTool)
  .option("--prefix <prefix>", "Tool name prefix (default: the toolkit name; '' for none)")
  .option("--call-timeout <seconds>", "Per-call timeout, 1-300 seconds (default: 30)", parseTimeout)
  .option("--shared", "Let every agent use it, with your header values (admin only)")
  .option("--header <name>", "HTTP header sent with every request; its value is prompted (repeatable)", collectHeaderName)
  .option("--header-stdin", "Read header values from stdin as 'Name: value' lines")
  .option("--dry-run", "Show the request without storing anything (header names only)")
  .action(async (name: string, url: string, _options, cmd: Command) => {
    const opts = cmd.optsWithGlobals<AddOptions>();
    try {
      checkHeaderOptions(opts);
      const dryRun = isDryRun(cmd);
      if (opts.header && !dryRun && !process.stdin.isTTY) throw needTerminal();
      const body: JsonObject = { name, ...definitionBody({ ...opts, serverUrl: url }) };
      if (opts.shared) body.shared = true;
      const piped = opts.headerStdin ? await readHeaderStdin() : undefined;
      if (dryRun) {
        const headerNames = piped ? Object.keys(piped) : (opts.header ?? []);
        emitDryRunPlan({
          action: "toolkits.add",
          target: name,
          payload: { ...body, headers: headerNames },
        });
        return;
      }
      const headers = piped ?? (await promptHeaders(name, opts.header ?? []));
      if (Object.keys(headers).length > 0) body.headers = headers;

      const toolkit = await getClient(cmd).request<Toolkit>("POST", "/toolkits", jsonBody(body));
      if (getOutputFormat(cmd) !== "table") {
        printJson(toolkit);
        return;
      }
      process.stdout.write(
        `Added toolkit ${toolkit.name} on ${instanceLabel(cmd)}\nTest it: ixora toolkits test ${toolkit.name}\n`,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      if (reportRefusal(err)) return;
      handleError(err, urlContext(cmd));
    }
  });

toolkitsCommand
  .command("list")
  .description("List the toolkits on the instance, the built-in web first")
  .action(async (_options, cmd: Command) => {
    try {
      const toolkits = await getClient(cmd).request<Toolkit[]>("GET", "/toolkits");
      const rows =
        getOutputFormat(cmd) === "table"
          ? toolkits.map((t) => ({
              name: t.name,
              owner: t.builtin ? "builtin" : (t.owner ?? ""),
              url: t.url,
              transport: t.transport,
              shared: t.shared ? "yes" : "no",
              headers: joinedOr(t.header_names, "-"),
            }))
          : (toolkits as unknown as JsonObject[]);
      await outputList(cmd, rows, {
        columns: ["NAME", "OWNER", "URL", "TRANSPORT", "SHARED", "HEADERS"],
        keys: ["name", "owner", "url", "transport", "shared", "headers"],
        hints: {
          name: { protected: true },
          url: { overflow: "truncate-middle" },
          transport: { priority: 1 },
          headers: { priority: 2 },
        },
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

toolkitsCommand
  .command("get")
  .argument("<name>", "Toolkit name")
  .description("Show a toolkit: URL, tool filters, header names, and the agents that use it")
  .action(async (name: string, _options, cmd: Command) => {
    try {
      const t = await getClient(cmd).request<Toolkit>("GET", toolkitPath(name));
      if (getOutputFormat(cmd) !== "table") {
        outputDetail(cmd, t as unknown as JsonObject, { labels: [], keys: [] });
        return;
      }
      outputDetail(
        cmd,
        {
          name: t.name,
          owner: t.builtin ? "builtin" : (t.owner ?? ""),
          url: t.url,
          transport: t.transport,
          include: t.include_tools === null ? "(all)" : joinedOr(t.include_tools, "(none)"),
          exclude: joinedOr(t.exclude_tools, "(none)"),
          confirm: joinedOr(t.confirm, "(none)"),
          prefix: t.tool_name_prefix ?? "(none)",
          timeout: t.timeout_seconds === null ? "-" : `${t.timeout_seconds}s`,
          shared: t.shared ? "yes" : "no",
          headers: joinedOr(t.header_names, "(none)"),
          agents: joinedOr(t.agents, "(none)"),
        },
        {
          labels: [
            "Name",
            "Owner",
            "URL",
            "Transport",
            "Include",
            "Exclude",
            "Confirm",
            "Prefix",
            "Timeout",
            "Shared",
            "Headers",
            "Agents",
          ],
          keys: [
            "name",
            "owner",
            "url",
            "transport",
            "include",
            "exclude",
            "confirm",
            "prefix",
            "timeout",
            "shared",
            "headers",
            "agents",
          ],
        },
      );
    } catch (err) {
      handleError(err, notFoundContext(cmd, name));
    }
  });

interface UpdateOptions extends DefinitionOptions {
  allTools?: boolean;
  shared?: boolean;
  removeHeader?: string[];
}

/**
 * The header values an update sends: piped, or prompted for each `--header`
 * and, when `--server-url` moves the toolkit, for every stored header not removed or
 * already supplied (values are bound to the URL, so they must be re-sent).
 * Dry runs never prompt; they return names mapped to "".
 */
async function updateHeaders(
  name: string,
  opts: UpdateOptions,
  current: Toolkit | undefined,
  dryRun: boolean,
): Promise<Record<string, string>> {
  const piped = opts.headerStdin ? await readHeaderStdin() : undefined;
  const supplied = new Set(
    [...Object.keys(piped ?? {}), ...(opts.header ?? [])].map((h) => h.toLowerCase()),
  );
  const removed = new Set((opts.removeHeader ?? []).map((h) => h.toLowerCase()));
  const resend = opts.serverUrl
    ? (current?.header_names ?? []).filter(
        (h) => !supplied.has(h.toLowerCase()) && !removed.has(h.toLowerCase()),
      )
    : [];
  if (piped) {
    if (resend.length > 0) {
      throw new ConfigError(
        `--server-url changes where the header values are sent: pipe a value for every header (missing: ${resend.join(", ")}).`,
      );
    }
    return piped;
  }
  const names = [...(opts.header ?? []), ...resend];
  if (dryRun) return Object.fromEntries(names.map((h) => [h, ""]));
  if (names.length > 0 && !process.stdin.isTTY) throw needTerminal();
  return promptHeaders(name, names);
}

toolkitsCommand
  .command("update")
  .argument("<name>", "Toolkit name")
  .description("Change a toolkit's URL, tool filters, sharing, or header values (its owner or an admin)")
  .option("--server-url <url>", "New MCP server URL (header values must be entered again)")
  .addOption(transportOption("MCP transport"))
  .option("--include <tool>", "Offer only these tools; replaces the list (repeatable)", collectTool)
  .option("--all-tools", "Offer every tool the server has (clears --include)")
  .option("--exclude <tool>", "Never offer these tools; replaces the list (repeatable)", collectTool)
  .option("--confirm <tool>", "Tools that pause for approval; replaces the list (repeatable)", collectTool)
  .option("--prefix <prefix>", "Tool name prefix ('' for none)")
  .option("--call-timeout <seconds>", "Per-call timeout, 1-300 seconds", parseTimeout)
  .option("--shared", "Let every agent use it, with the owner's header values (admin only)")
  .option("--no-shared", "Stop sharing it")
  .option("--header <name>", "Set or replace a header value, prompted (repeatable)", collectHeaderName)
  .option("--remove-header <name>", "Stop sending a header (repeatable)", collectHeaderName)
  .option("--header-stdin", "Read header values from stdin as 'Name: value' lines")
  .option("--dry-run", "Show the request without changing anything (header names only)")
  .action(async (name: string, _options, cmd: Command) => {
    const opts = cmd.optsWithGlobals<UpdateOptions>();
    try {
      checkHeaderOptions(opts);
      if (opts.include && opts.allTools) {
        throw new ConfigError("Pass --include or --all-tools, not both.");
      }
      const patch = definitionBody(opts);
      if (opts.allTools) patch.include_tools = null;
      if (opts.shared !== undefined) patch.shared = opts.shared;
      if (opts.removeHeader) patch.remove_headers = opts.removeHeader;
      if (Object.keys(patch).length === 0 && !opts.header && !opts.headerStdin) {
        throw new ConfigError(
          "Nothing to update. Pass --server-url, --transport, --include, --all-tools, --exclude, --confirm, --prefix, --call-timeout, --shared, --no-shared, --header, --remove-header, or --header-stdin.",
        );
      }

      const dryRun = isDryRun(cmd);
      const client = getClient(cmd);
      // A url change needs the stored header names; a dry run checks the toolkit exists.
      const current =
        opts.serverUrl || dryRun ? await client.request<Toolkit>("GET", toolkitPath(name)) : undefined;
      const headers = await updateHeaders(name, opts, current, dryRun);
      if (dryRun) {
        emitDryRunPlan({
          action: "toolkits.update",
          target: name,
          payload: { ...patch, headers: Object.keys(headers) },
        });
        return;
      }
      if (Object.keys(headers).length > 0) patch.headers = headers;

      const toolkit = await client.request<Toolkit>("PATCH", toolkitPath(name), jsonBody(patch));
      reportMutation(
        cmd,
        toolkit as unknown as JsonObject,
        `Updated toolkit ${toolkit.name} on ${instanceLabel(cmd)}`,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      if (reportRefusal(err)) return;
      handleError(err, notFoundContext(cmd, name));
    }
  });

toolkitsCommand
  .command("remove")
  .argument("<name...>", "Toolkit names")
  .description("Remove toolkits and their stored header values (refused while an agent uses one)")
  .action(async (names: string[], _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      const removed: string[] = [];
      const failed: { name: string; error: string }[] = [];
      for (const name of names) {
        try {
          await client.request("DELETE", toolkitPath(name));
          removed.push(name);
        } catch (err) {
          if (!(err instanceof APIError)) throw err;
          if (err.status === 404) {
            failed.push({
              name,
              error: `Toolkit '${name}' not found. Run \`ixora toolkits list\` to see the toolkits.`,
            });
          } else if (err.errorId && err.status >= 400 && err.status < 500) {
            // toolkit_in_use names the agents; not_toolkit_owner and toolkit_builtin say why.
            failed.push({ name, error: err.message });
          } else {
            throw err;
          }
        }
      }

      if (getOutputFormat(cmd) !== "table") {
        printJson({ removed, failed });
      } else {
        const instance = instanceLabel(cmd);
        for (const name of removed) writeSuccess(`Removed toolkit ${name} on ${instance}`);
      }
      for (const { error } of failed) writeError(error);
      if (failed.length) process.exitCode = 1;
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

toolkitsCommand
  .command("test")
  .argument("<name>", "Toolkit name")
  .description("Connect to a toolkit's MCP server and list the tools agents get (after its filters)")
  .action(async (name: string, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      const result = await client.request<ToolkitTestResult>("POST", toolkitPath(name, "/test"));
      if (getOutputFormat(cmd) !== "table") {
        printJson(result);
        return;
      }
      // `missing` does not say which list names a tool: read the stored filters.
      const toolkit =
        result.missing.length > 0 ? await client.request<Toolkit>("GET", toolkitPath(name)) : undefined;
      const count = result.tools.length;
      process.stdout.write(`${result.name} (${result.host}): ${count} tool${count === 1 ? "" : "s"}\n`);
      if (count > 0) {
        await writeTable(
          result.tools.map((tool) => ({
            tool: tool.agent_name,
            confirm: tool.confirm ? "yes" : "",
            description: tool.description,
          })),
          {
            columns: ["TOOL", "CONFIRM", "DESCRIPTION"],
            keys: ["tool", "confirm", "description"],
            hints: { tool: { protected: true }, description: { format: fmt.firstLine } },
          },
          isWideOutput(cmd),
        );
      }
      for (const missing of result.missing) {
        writeWarning(missingToolWarning(result.name, missing, toolkit));
      }
    } catch (err) {
      if (reportRefusal(err)) return;
      handleError(err, notFoundContext(cmd, name));
    }
  });
