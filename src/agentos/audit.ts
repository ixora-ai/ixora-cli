import chalk from "chalk";
import { Command, InvalidArgumentError } from "commander";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { handleError, sanitizeServerMessage } from "../lib/agentos-errors.js";
import { parsePositiveInt } from "../lib/agentos-options.js";
import { type ColumnHint, fmt, getOutputFormat, outputList, writeError } from "../lib/agentos-output.js";
import { plural } from "./roles.js";

// `ixora audit`: agno's audit trail, read through its `/authz` routes. The
// change trail records who changed which role or assignment; the decision
// trail records what each authenticated request was allowed or denied. Both
// are admin-only. The server has no date filter, so `--since` cuts the page
// it returns.

interface Meta {
  page: number;
  limit: number;
  total_pages: number;
  total_count: number;
  search_time_ms?: number;
}

interface Page<T> {
  data: T[];
  meta?: Meta;
}

/** A scope as the change trail stores it: a name, or `{scope, effect}`. */
type Scoped = string | { scope: string; effect?: string };

/** `GET /authz/audit`. `created_at` is epoch seconds. */
interface Change {
  created_at: number;
  actor: string | null;
  action: string;
  target: string;
  before: Scoped[] | null;
  after: Scoped[] | null;
}

/** `GET /authz/decisions`. */
interface Decision {
  created_at: number;
  actor: string | null;
  action: string;
  target: string;
  metadata: { required?: string[] | null; token?: string | null; scopes?: string[] | null } | null;
}

interface TrailOptions {
  limit: number;
  page: number;
  search?: string;
  /** Epoch seconds; older rows are dropped. */
  since?: number;
}

const DASH = "–";
const MINUS = "−";
const DIFF_MAX = 60;
const UNITS: Record<string, number> = { m: 60, h: 3600, d: 86_400 };
/** The 404 details that mean the trail is off or the build predates it. */
const UNAVAILABLE = new Set(["Change audit is not enabled", "Decision audit is not enabled", "Not Found"]);

function parseLimit(value: string): number {
  const n = parsePositiveInt(value);
  if (n > 1000) throw new InvalidArgumentError("Must be at most 1000.");
  return n;
}

function parseSearch(value: string): string {
  if (value.length > 200) throw new InvalidArgumentError("Use up to 200 characters.");
  return value;
}

/** `30m`, `24h`, `7d`, or an ISO date or time, as the epoch second it starts at. */
function parseSince(value: string): number {
  const relative = /^(\d+)([mhd])$/.exec(value);
  if (relative) return Date.now() / 1000 - Number(relative[1]) * (UNITS[relative[2] as string] as number);
  const at = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}.*)?$/.test(value) ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(at)) throw new InvalidArgumentError("Use 30m, 24h, 7d, or an ISO date or time.");
  return at / 1000;
}

function scopeName(item: Scoped): string {
  return typeof item === "string" ? item : item.scope;
}

/** `role:ops` as `ops`; the store keeps role slugs prefixed. */
function bare(value: string): string {
  return value.replace(/^role:/, "");
}

/** The first of a before or after list, or `–` for none. */
function first(list: Scoped[]): string {
  return list[0] === undefined ? DASH : scopeName(list[0]);
}

/** What a change did, by the shapes agno writes for each action. */
function describeChange(change: Change): string {
  const before = change.before ?? [];
  const after = change.after ?? [];
  switch (change.action) {
    case "user.assigned":
    case "user.unassigned":
    case "service_account.assigned":
      return `${bare(first(before))} → ${bare(first(after))}`;
    case "role.set_scopes": {
      if (before.length === 0) return `created: ${plural(after.length, "scope")}`;
      const was = new Set(before.map(scopeName));
      const now = new Set(after.map(scopeName));
      const added = [...now].filter((s) => !was.has(s));
      const removed = [...was].filter((s) => !now.has(s));
      if (added.length + removed.length === 0) return "no scope change";
      const diff = [...added.map((s) => `+${s}`), ...removed.map((s) => `${MINUS}${s}`)].join(" ");
      return diff.length > DIFF_MAX ? `+${added.length} ${MINUS}${removed.length}` : diff;
    }
    case "role.updated":
      return `${first(before)} → ${first(after)}`;
    case "role.removed":
      return `removed (${plural(before.length, "scope")})`;
    default:
      return "-";
  }
}

/**
 * A decision's token ref. A JWT's is `<sign-in key id>.<12 hex>`: the key id's
 * first 8 characters keep the sign-in, the suffix tells its tokens apart. A
 * service account's is the 12 hex of its token hash, as stored.
 */
function shortToken(ref: unknown, _row: Record<string, unknown>, ctx: { wide: boolean }): string {
  if (typeof ref !== "string" || ref === "") return "-";
  const dot = ref.lastIndexOf(".");
  return ctx.wide || dot < 0 ? ref : `${ref.slice(0, 8)}.${ref.slice(dot + 1)}`;
}

/** The refusals the audit routes make; true when one was printed. */
function printRefusal(cmd: Command, err: unknown): boolean {
  const { status, message } = (err ?? {}) as { status?: unknown; message?: unknown };
  const instance = instanceLabel(cmd);
  if (status === 403) {
    writeError(`Only admins read the audit trail on ${instance}.`);
  } else if (status === 404 && typeof message === "string" && UNAVAILABLE.has(sanitizeServerMessage(message))) {
    writeError(
      `The audit trail is not available on ${instance}: it needs IXORA_AUTH=token and an Ixora build with the audit trail.`,
    );
  } else {
    return false;
  }
  process.exitCode = 1;
  return true;
}

/**
 * One page of a trail, newest first, with `--since` applied. `table` names the
 * columns and turns a row into its table form; JSON output keeps the raw rows.
 */
async function readTrail<T extends { created_at: number }>(
  cmd: Command,
  trail: "audit" | "decisions",
  table: {
    columns: string[];
    keys: string[];
    hints: Record<string, ColumnHint>;
    row: (item: T) => Record<string, unknown>;
  },
): Promise<void> {
  try {
    const opts = cmd.opts<TrailOptions>();
    const params = new URLSearchParams({
      limit: String(opts.limit),
      page: String(opts.page),
      sort_by: "created_at",
      sort_order: "desc",
    });
    if (opts.search !== undefined) params.set("search", opts.search);
    const { data, meta } = await getClient(cmd).request<Page<T>>("GET", `/authz/${trail}?${params}`);

    const rows = opts.since === undefined ? data : data.filter((item) => item.created_at >= (opts.since as number));
    await outputList(
      cmd,
      getOutputFormat(cmd) === "table" ? rows.map(table.row) : (rows as unknown as Record<string, unknown>[]),
      { columns: table.columns, keys: table.keys, hints: table.hints, meta },
    );
    // Every row is newer than the cutoff, so older ones may be on the next page.
    if (opts.since !== undefined && rows.length === data.length && meta && meta.total_pages > meta.page) {
      process.stderr.write(`More rows: --page ${meta.page + 1}\n`);
    }
  } catch (err) {
    if (printRefusal(cmd, err)) return;
    handleError(err, urlContext(cmd));
  }
}

function trailOptions(cmd: Command): Command {
  return cmd
    .option("--limit <n>", "Rows per page (1-1000)", parseLimit, 20)
    .option("--page <n>", "Page number", parsePositiveInt, 1)
    .option(
      "--search <text>",
      "Only rows whose actor, action or target contains this text (case-insensitive)",
      parseSearch,
    )
    .option("--since <when>", "Only rows newer than 30m, 24h, 7d, or an ISO date or time", parseSince);
}

export const auditCommand = new Command("audit").description(
  "Read the audit trail (admin): role and assignment changes, and what each request was allowed or denied",
);

trailOptions(
  auditCommand
    .command("changes", { isDefault: true })
    .description("List who changed which role or assignment, newest first (the default)"),
).action(async (_options, cmd: Command) => {
  await readTrail<Change>(cmd, "audit", {
    columns: ["TIME", "ACTOR", "ACTION", "TARGET", "CHANGE"],
    keys: ["created_at", "actor", "action", "target", "change"],
    hints: { created_at: { format: fmt.relativeTime }, action: { priority: 1 } },
    row: (c) => ({
      created_at: c.created_at,
      actor: c.actor ?? "-",
      action: c.action,
      target: bare(c.target),
      change: describeChange(c),
    }),
  });
});

trailOptions(
  auditCommand.command("decisions").description("List what each request was allowed or denied, newest first"),
).action(async (_options, cmd: Command) => {
  await readTrail<Decision>(cmd, "decisions", {
    columns: ["TIME", "ACTOR", "DECISION", "TARGET", "REQUIRED", "TOKEN"],
    keys: ["created_at", "actor", "decision", "target", "required", "token"],
    hints: {
      created_at: { format: fmt.relativeTime },
      decision: { format: (v) => (v === "denied" ? chalk.red("denied") : String(v)) },
      required: { priority: 1 },
      token: { format: shortToken, priority: 2 },
    },
    row: (d) => ({
      created_at: d.created_at,
      actor: d.actor ?? "-",
      decision: d.action.replace(/^access\./, ""),
      target: d.target,
      required: d.metadata?.required?.length ? d.metadata.required.join(", ") : "-",
      token: d.metadata?.token ?? "",
    }),
  });
});
