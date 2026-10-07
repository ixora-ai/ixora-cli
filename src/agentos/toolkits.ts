import { APIError } from "@worksofadam/agentos-sdk";
import chalk from "chalk";
import { Command, InvalidArgumentError, Option } from "commander";
import {
  isPromptCancellation,
  jsonBody,
  promptSecret,
  readStdinSecret,
} from "../lib/agentos-admin.js";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import type { Scope } from "../lib/agent-manifest.js";
import { ConfigError, handleError, sanitizeServerMessage } from "../lib/agentos-errors.js";
import {
  askText,
  canPick,
  confirmAction,
  needArgument,
  pickOne,
} from "../lib/agentos-pick.js";
import {
  WRITE_SCOPES,
  parsePositiveInt,
  scopeOption,
  withScope,
  type ScopeFlags,
} from "../lib/agentos-options.js";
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
// (`/toolkits`), which manifest agents name under `tools.toolkits`. Each lives
// in a scope: personal (added by anyone, seen and used only by its owner),
// instance (admins manage it, everyone uses it), or builtin (`web`, and `slack`
// while the instance has SLACK_TOKEN). A bare name resolves for the caller:
// personal → instance → builtin. Header values (API keys, tokens) go from a
// masked prompt or stdin to the instance's vault: never on argv, never in
// output, and the API never returns them. Every run through a toolkit sends
// data to its host.
//
// The server URL is `add`'s second argument and `update --server-url`, and the
// call timeout is `--call-timeout`: the root program owns `--url` (the AgentOS
// endpoint) and `--timeout` (the request timeout) and consumes them wherever
// they appear on the command line.

const TRANSPORTS = ["streamable-http", "sse"];
/** The instance's rule for a toolkit name. */
const TOOLKIT_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const ADMIN_SCOPE = "agent_os:admin";
/** An RFC 7230 token: what an HTTP header name may be. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

type JsonObject = Record<string, unknown>;

/** A toolkit as the server shows it (header names, never values). */
export interface Toolkit {
  id: string | null;
  name: string;
  scope: Scope;
  /** The person, for a personal toolkit; null otherwise. */
  owner: string | null;
  /** Who added an instance toolkit (audit); null otherwise. */
  added_by?: string | null;
  url: string;
  host: string;
  /** null for the built-in `slack`, which is not an MCP server. */
  transport: "streamable-http" | "sse" | null;
  /** null: every tool the server offers. */
  include_tools: string[] | null;
  exclude_tools: string[];
  confirm: string[];
  tool_name_prefix: string | null;
  timeout_seconds: number | null;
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

function toolkitPath(name: string, flags: ScopeFlags, suffix = ""): string {
  return withScope(`/toolkits/${encodeURIComponent(name)}${suffix}`, flags);
}

// `--scope` and `--owner` on the commands that address one toolkit by name.
const SCOPE_TEXT = "Look in this scope only (default: yours, then instance, then builtin)";
const OWNER_TEXT = "Another person's personal toolkit, by user name (admin only)";

function addressFlags(cmd: Command): ScopeFlags {
  const { scope, owner } = cmd.opts<ScopeFlags>();
  return { scope, owner };
}

function notFoundContext(cmd: Command, name: string | undefined) {
  return {
    resource: "Toolkit",
    identifier: name,
    listCommand: "ixora toolkits list",
    ...urlContext(cmd),
  };
}

/** True unless `/auth/me` shows a caller without the admin scope. */
async function callerIsAdmin(cmd: Command): Promise<boolean> {
  try {
    const me = await getClient(cmd).request<{ scopes?: string[] }>("GET", "/auth/me");
    return me.scopes?.includes(ADMIN_SCOPE) ?? true;
  } catch {
    return true; // no /auth/me: the instance decides
  }
}

/**
 * A missing toolkit name in a terminal: one of the toolkits `--scope` and
 * `--owner` list. `manage` (update, remove) leaves out the built-ins, and
 * offers instance toolkits to admins only. The result addresses the chosen
 * toolkit by its own scope, so a personal and an instance toolkit of one
 * name stay apart, and carries the listed toolkits.
 */
async function chooseToolkit(
  cmd: Command,
  message: string,
  manage: boolean,
): Promise<{ name: string; flags: ScopeFlags; toolkit: Toolkit; toolkits: Toolkit[] }> {
  const flags = addressFlags(cmd);
  const [toolkits, admin] = await Promise.all([
    getClient(cmd).request<Toolkit[]>("GET", withScope("/toolkits", flags)),
    manage ? callerIsAdmin(cmd) : true,
  ]);
  const choices = toolkits
    .filter((t) => !manage || t.scope !== "builtin")
    .map((t) => ({
      name: `${t.name}  ${chalk.dim(`${t.scope}, ${t.host}`)}`,
      value: t,
      disabled: manage && t.scope === "instance" && !admin ? "(admin only)" : false,
    }));
  const toolkit = await pickOne(message, choices, {
    empty: `No toolkits you can ${manage ? "change" : "test"} on ${instanceLabel(cmd)}. Add one first: ixora toolkits add`,
  });
  return { name: toolkit.name, flags: { scope: toolkit.scope, owner: flags.owner }, toolkit, toolkits };
}

/**
 * `github`, or `github (personal: devuser)` / `github (instance)` when another
 * toolkit in `visible` shares its name, so a line says which one it means.
 */
function scopedName(toolkit: Toolkit, visible: Toolkit[]): string {
  const shared = visible.some(
    (t) => t.name === toolkit.name && t.id !== toolkit.id && t.scope !== "builtin",
  );
  if (!shared) return toolkit.name;
  return `${toolkit.name} (${toolkit.scope === "personal" ? `personal: ${toolkit.owner}` : toolkit.scope})`;
}

function validToolkitName(value: string): true | string {
  return TOOLKIT_NAME.test(value) || "A lower-case letter, then up to 31 lower-case letters, digits, or _";
}

function validServerUrl(value: string): true | string {
  try {
    const { protocol } = new URL(value);
    if (protocol === "https:" || protocol === "http:") return true;
  } catch {
    // not a URL
  }
  return "An http or https URL, such as https://mcp.acmedev.example.com/mcp";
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
  writeError(sanitizeServerMessage(err.message));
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
  scope?: Scope;
}

toolkitsCommand
  .command("add")
  .argument(
    "[name]",
    "Toolkit name: lower case, digits, underscores (agents' tools become <name>_<tool>); omit it to type it in a terminal",
  )
  .argument(
    "[url]",
    "The MCP server's URL (https; members only reach public hosts); omit it to type it in a terminal",
  )
  .description("Store an external MCP server as a toolkit (header values are prompted)")
  .addOption(
    scopeOption("personal (yours; the default) or instance (everyone's; admin only)", WRITE_SCOPES),
  )
  .addOption(transportOption("MCP transport (default: streamable-http)"))
  .option("--include <tool>", "Offer only this tool (repeatable; default: all)", collectTool)
  .option("--exclude <tool>", "Never offer this tool (repeatable)", collectTool)
  .option("--confirm <tool>", "Pause runs for approval before this tool (repeatable)", collectTool)
  .option("--prefix <prefix>", "Tool name prefix (default: the toolkit name; '' for none)")
  .option("--call-timeout <seconds>", "Per-call timeout, 1-300 seconds (default: 30)", parseTimeout)
  .option("--header <name>", "HTTP header sent with every request; its value is prompted (repeatable)", collectHeaderName)
  .option("--header-stdin", "Read header values from stdin as 'Name: value' lines")
  .option("--dry-run", "Show the request without storing anything (header names only)")
  .action(async (nameArg: string | undefined, urlArg: string | undefined, _options, cmd: Command) => {
    const opts = cmd.optsWithGlobals<AddOptions>();
    try {
      checkHeaderOptions(opts);
      if ((nameArg === undefined || urlArg === undefined) && !canPick(cmd)) {
        throw needArgument(nameArg === undefined ? "a toolkit name and URL" : "an MCP server URL");
      }
      const name = nameArg ?? (await askText("Toolkit name", { validate: validToolkitName }));
      const url = urlArg ?? (await askText("MCP server URL", { validate: validServerUrl }));
      const dryRun = isDryRun(cmd);
      if (opts.header && !dryRun && !process.stdin.isTTY) throw needTerminal();
      const body: JsonObject = { name, ...definitionBody({ ...opts, serverUrl: url }) };
      if (opts.scope) body.scope = opts.scope;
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
      // A bare name resolves to the caller's personal toolkit first.
      const test = `ixora toolkits test ${toolkit.name}${toolkit.scope === "instance" ? " --scope instance" : ""}`;
      process.stdout.write(
        `Added toolkit ${toolkit.name} (${toolkit.scope}) on ${instanceLabel(cmd)}\nTest it: ${test}\n`,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      if (reportRefusal(err)) return;
      handleError(err, urlContext(cmd));
    }
  });

toolkitsCommand
  .command("list")
  .description("List the toolkits you can use: builtin, instance, and your personal ones")
  .addOption(scopeOption("Only this scope"))
  .option("--all", "Include everyone's personal toolkits (admin only)")
  .action(async (options: ScopeFlags, cmd: Command) => {
    try {
      const toolkits = await getClient(cmd).request<Toolkit[]>(
        "GET",
        withScope("/toolkits", { scope: options.scope, all: options.all }),
      );
      const rows =
        getOutputFormat(cmd) === "table"
          ? toolkits.map((t) => ({
              name: t.name,
              scope: t.scope,
              owner: t.owner ?? "",
              url: t.url,
              transport: t.transport,
              headers: joinedOr(t.header_names, "-"),
            }))
          : (toolkits as unknown as JsonObject[]);
      await outputList(cmd, rows, {
        columns: ["NAME", "SCOPE", "OWNER", "URL", "TRANSPORT", "HEADERS"],
        keys: ["name", "scope", "owner", "url", "transport", "headers"],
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
  .argument("[name]", "Toolkit name; omit it to choose in a terminal")
  .description("Show a toolkit: scope, URL, tool filters, header names, and the agents that use it")
  .addOption(scopeOption(SCOPE_TEXT))
  .option("--owner <user>", OWNER_TEXT)
  .action(async (name: string | undefined, _options, cmd: Command) => {
    try {
      let flags = addressFlags(cmd);
      if (name === undefined) {
        if (!canPick(cmd)) throw needArgument("a toolkit name", "ixora toolkits list");
        ({ name, flags } = await chooseToolkit(cmd, "Toolkit", false));
      }
      const t = await getClient(cmd).request<Toolkit>("GET", toolkitPath(name, flags));
      if (getOutputFormat(cmd) !== "table") {
        outputDetail(cmd, t as unknown as JsonObject, { labels: [], keys: [] });
        return;
      }
      // Owner for a personal toolkit, Added by for an instance one.
      const who: Array<[string, string]> = [];
      if (t.owner) who.push(["Owner", "owner"]);
      if (t.added_by) who.push(["Added by", "added_by"]);
      outputDetail(
        cmd,
        {
          name: t.name,
          scope: t.scope,
          owner: t.owner,
          added_by: t.added_by,
          url: t.url,
          transport: t.transport,
          include: t.include_tools === null ? "(all)" : joinedOr(t.include_tools, "(none)"),
          exclude: joinedOr(t.exclude_tools, "(none)"),
          confirm: joinedOr(t.confirm, "(none)"),
          prefix: t.tool_name_prefix ?? "(none)",
          timeout: t.timeout_seconds === null ? "-" : `${t.timeout_seconds}s`,
          headers: joinedOr(t.header_names, "(none)"),
          agents: joinedOr(t.agents, "(none)"),
        },
        {
          labels: [
            "Name",
            "Scope",
            ...who.map(([label]) => label),
            "URL",
            "Transport",
            "Include",
            "Exclude",
            "Confirm",
            "Prefix",
            "Timeout",
            "Headers",
            "Agents",
          ],
          keys: [
            "name",
            "scope",
            ...who.map(([, key]) => key),
            "url",
            "transport",
            "include",
            "exclude",
            "confirm",
            "prefix",
            "timeout",
            "headers",
            "agents",
          ],
        },
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, notFoundContext(cmd, name));
    }
  });

interface UpdateOptions extends DefinitionOptions {
  allTools?: boolean;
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

/** True when a flag names something to change. */
function hasChange(opts: UpdateOptions): boolean {
  return (
    Object.keys(definitionBody(opts)).length > 0 ||
    Boolean(opts.allTools || opts.removeHeader || opts.header || opts.headerStdin)
  );
}

/** A typed `a, b` answer → the names; undefined when blank. */
function splitList(value: string): string[] | undefined {
  const names = value.split(",").map((name) => name.trim()).filter(Boolean);
  return names.length > 0 ? names : undefined;
}

function sameTools(a: string[] | null, b: string[] | null): boolean {
  if (a === null || b === null) return a === b;
  return a.length === b.length && a.every((tool, i) => tool === b[i]);
}

/** A prompt check for typed header names; never echoes one (it may hold a value). */
function validHeaderList(value: string): true | string {
  const names = splitList(value) ?? [];
  if (names.some((name) => !HEADER_NAME.test(name))) {
    return "Type header names, such as Authorization or X-Api-Key; their values are prompted next, masked";
  }
  const lower = names.map((name) => name.toLowerCase());
  return new Set(lower).size === lower.length || "A header is named twice";
}

/**
 * For a toolkit chosen in a terminal with no flags: ask what to change and set
 * the flags that change takes, as `connections update` does. False when the
 * answers change nothing.
 */
async function chooseChange(toolkit: Toolkit, opts: UpdateOptions): Promise<boolean> {
  const change = await pickOne(
    "What to change",
    [
      { name: "Server URL", value: "url" },
      { name: "Tool filters (tools offered, never offered, and paused for approval)", value: "filters" },
      { name: "Headers (set, replace, or stop sending one)", value: "headers" },
    ],
    { empty: "Nothing to change" },
  );
  if (change === "url") {
    opts.serverUrl = await askText(`New MCP server URL (now: ${toolkit.url})`, {
      validate: (value) => (value === toolkit.url ? "That is the current URL" : validServerUrl(value)),
    });
    return true;
  }
  if (change === "headers") {
    await chooseHeaders(toolkit, opts);
    return true;
  }
  // Each list defaults to the current one: Enter keeps it, Backspace clears it.
  const ask = async (message: string, current: string[] | null) =>
    splitList(await askText(message, { default: current?.join(", ") || undefined })) ?? null;
  const include = await ask("Tools to offer, separated by ',' (blank: every tool)", toolkit.include_tools);
  const exclude = (await ask("Tools never to offer, separated by ',' (blank: none)", toolkit.exclude_tools)) ?? [];
  const confirm = (await ask("Tools that pause for approval, separated by ',' (blank: none)", toolkit.confirm)) ?? [];
  if (!sameTools(include, toolkit.include_tools)) {
    if (include) opts.include = include;
    else opts.allTools = true;
  }
  if (!sameTools(exclude, toolkit.exclude_tools)) opts.exclude = exclude;
  if (!sameTools(confirm, toolkit.confirm)) opts.confirm = confirm;
  return hasChange(opts);
}

/**
 * Header names to set or replace (`--header`: each value is prompted next,
 * masked) and, when the toolkit sends headers, ones to stop sending
 * (`--remove-header`). At least one name in all.
 */
async function chooseHeaders(toolkit: Toolkit, opts: UpdateOptions): Promise<void> {
  const stored = toolkit.header_names;
  const blank = stored.length > 0 ? "; blank for none" : "";
  opts.header = splitList(
    await askText(`Headers to set or replace, separated by ',' (values are prompted next${blank})`, {
      validate: (value) => {
        const valid = validHeaderList(value);
        if (valid !== true) return valid;
        return stored.length > 0 || splitList(value) ? true : "Give a header name, such as Authorization";
      },
    }),
  );
  if (stored.length === 0) return;
  const setting = new Set((opts.header ?? []).map((name) => name.toLowerCase()));
  const sends = new Set(stored.map((name) => name.toLowerCase()));
  opts.removeHeader = splitList(
    await askText(`Headers to stop sending, separated by ',' (now: ${stored.join(", ")}; blank for none)`, {
      validate: (value) => {
        const valid = validHeaderList(value);
        if (valid !== true) return valid;
        const names = (splitList(value) ?? []).map((name) => name.toLowerCase());
        if (names.some((name) => !sends.has(name))) return `Name headers ${toolkit.name} sends: ${stored.join(", ")}`;
        if (names.some((name) => setting.has(name))) return "A header cannot be both set and stopped";
        return setting.size > 0 || names.length > 0 ? true : "Give a header to set or stop sending";
      },
    }),
  );
}

toolkitsCommand
  .command("update")
  .argument("[name]", "Toolkit name; omit it to choose in a terminal")
  .description(
    "Change a toolkit's URL, tool filters, or header values (personal: its owner; instance: an admin; no name or flags: choose the toolkit and the change)",
  )
  .addOption(scopeOption(SCOPE_TEXT))
  .option("--owner <user>", OWNER_TEXT)
  .option("--server-url <url>", "New MCP server URL (header values must be entered again)")
  .addOption(transportOption("MCP transport"))
  .option("--include <tool>", "Offer only these tools; replaces the list (repeatable)", collectTool)
  .option("--all-tools", "Offer every tool the server has (clears --include)")
  .option("--exclude <tool>", "Never offer these tools; replaces the list (repeatable)", collectTool)
  .option("--confirm <tool>", "Tools that pause for approval; replaces the list (repeatable)", collectTool)
  .option("--prefix <prefix>", "Tool name prefix ('' for none)")
  .option("--call-timeout <seconds>", "Per-call timeout, 1-300 seconds", parseTimeout)
  .option("--header <name>", "Set or replace a header value, prompted (repeatable)", collectHeaderName)
  .option("--remove-header <name>", "Stop sending a header (repeatable)", collectHeaderName)
  .option("--header-stdin", "Read header values from stdin as 'Name: value' lines")
  .option("--dry-run", "Show the request without changing anything (header names only)")
  .action(async (nameArg: string | undefined, _options, cmd: Command) => {
    const opts = cmd.optsWithGlobals<UpdateOptions>();
    let name = nameArg;
    try {
      checkHeaderOptions(opts);
      if (opts.include && opts.allTools) {
        throw new ConfigError("Pass --include or --all-tools, not both.");
      }
      let flags = addressFlags(cmd);
      if (name === undefined) {
        if (!canPick(cmd)) throw needArgument("a toolkit name", "ixora toolkits list");
        let toolkit: Toolkit;
        ({ name, flags, toolkit } = await chooseToolkit(cmd, "Toolkit to update", true));
        if (!hasChange(opts) && !(await chooseChange(toolkit, opts))) {
          process.stderr.write("Nothing changed.\n");
          return;
        }
      } else if (!hasChange(opts)) {
        throw new ConfigError(
          "Nothing to update. Pass --server-url, --transport, --include, --all-tools, --exclude, --confirm, --prefix, --call-timeout, --header, --remove-header, or --header-stdin.",
        );
      }
      const patch = definitionBody(opts);
      if (opts.allTools) patch.include_tools = null;
      if (opts.removeHeader) patch.remove_headers = opts.removeHeader;

      const dryRun = isDryRun(cmd);
      const client = getClient(cmd);
      const path = toolkitPath(name, flags);
      // A url change needs the stored header names; a dry run checks the toolkit exists.
      const current =
        opts.serverUrl || dryRun ? await client.request<Toolkit>("GET", path) : undefined;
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

      const toolkit = await client.request<Toolkit>("PATCH", path, jsonBody(patch));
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
  .argument("[name...]", "Toolkit names; omit them to choose one in a terminal")
  .description("Remove toolkits and their stored header values (refused while an agent uses one)")
  .addOption(scopeOption(SCOPE_TEXT))
  .option("--owner <user>", OWNER_TEXT)
  .action(async (nameArgs: string[], _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      const table = getOutputFormat(cmd) === "table";
      let names = nameArgs;
      let flags = addressFlags(cmd);
      // In table output, a toolkit that shares its name with another is named
      // with its scope: `visible` holds the ones the caller sees.
      let visible: Toolkit[] = [];
      let picked: Toolkit | undefined;
      if (names.length === 0) {
        if (!canPick(cmd)) throw needArgument("one or more toolkit names", "ixora toolkits list");
        const choice = await chooseToolkit(cmd, "Toolkit to remove", true);
        // --scope or --owner narrowed the choices, and may have hidden a namesake.
        visible =
          flags.scope || flags.owner
            ? await client.request<Toolkit[]>("GET", "/toolkits")
            : choice.toolkits;
        picked = choice.toolkit;
        const label = scopedName(picked, visible);
        if (!(await confirmAction(`Remove toolkit ${label} and its header values on ${instanceLabel(cmd)}?`))) {
          process.stderr.write("Nothing changed.\n");
          return;
        }
        names = [choice.name];
        flags = choice.flags;
      } else if (table) {
        visible = await client.request<Toolkit[]>("GET", "/toolkits");
      }
      const removed: string[] = [];
      const labels: string[] = [];
      const failed: { name: string; error: string }[] = [];
      for (const name of names) {
        try {
          // Read the toolkit the name resolves to, so its line can name its scope.
          const target =
            picked ?? (table ? await client.request<Toolkit>("GET", toolkitPath(name, flags)) : undefined);
          await client.request("DELETE", toolkitPath(name, flags));
          removed.push(name);
          labels.push(target ? scopedName(target, visible) : name);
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

      if (!table) {
        printJson({ removed, failed });
      } else {
        const instance = instanceLabel(cmd);
        for (const label of labels) writeSuccess(`Removed toolkit ${label} on ${instance}`);
      }
      for (const { error } of failed) writeError(error);
      if (failed.length) process.exitCode = 1;
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, urlContext(cmd));
    }
  });

toolkitsCommand
  .command("test")
  .argument("[name]", "Toolkit name; omit it to choose in a terminal")
  .description("Connect to a toolkit's MCP server and list the tools agents get (after its filters)")
  .addOption(scopeOption(SCOPE_TEXT))
  .option("--owner <user>", OWNER_TEXT)
  .action(async (nameArg: string | undefined, _options, cmd: Command) => {
    let name = nameArg;
    try {
      const client = getClient(cmd);
      let flags = addressFlags(cmd);
      if (name === undefined) {
        if (!canPick(cmd)) throw needArgument("a toolkit name", "ixora toolkits list");
        ({ name, flags } = await chooseToolkit(cmd, "Toolkit to test", false));
      }
      const result = await client.request<ToolkitTestResult>("POST", toolkitPath(name, flags, "/test"));
      if (getOutputFormat(cmd) !== "table") {
        printJson(result);
        return;
      }
      // `missing` does not say which list names a tool: read the stored filters.
      const toolkit =
        result.missing.length > 0 ? await client.request<Toolkit>("GET", toolkitPath(name, flags)) : undefined;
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
      if (isPromptCancellation(err)) throw err;
      if (reportRefusal(err)) return;
      handleError(err, notFoundContext(cmd, name));
    }
  });
