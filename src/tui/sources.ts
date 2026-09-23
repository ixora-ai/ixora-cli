import type { AgentOSClient } from "@worksofadam/agentos-sdk";
import type { Column, Line, Page, PageMeta, Source, Tone } from "./types.js";

// What `sessions browse` and `traces browse` show, fetched with the same SDK
// calls as `sessions list` / `sessions runs` and `traces list` / `traces get`.

type Json = Record<string, unknown>;

// ── Formatting ───────────────────────────────────────────────────────────

/** Epoch ms of an ISO string or epoch seconds/ms; undefined when unparseable. */
export function toMillis(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === "string" && value) {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? undefined : ms;
  }
  return undefined;
}

export function relativeTime(value: unknown, now: number = Date.now()): string {
  const ms = toMillis(value);
  if (ms === undefined) return "";
  const seconds = Math.max(0, Math.round((now - ms) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(ms).toISOString().slice(0, 10);
}

/** "2026-09-23 21:31:53 UTC · 2h ago" */
function when(value: unknown): string {
  const ms = toMillis(value);
  if (ms === undefined) return "";
  const stamp = new Date(ms).toISOString().slice(0, 19).replace("T", " ");
  return `${stamp} UTC · ${relativeTime(ms)}`;
}

export function seconds(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  return value < 1 ? `${Math.round(value * 1000)}ms` : `${value.toFixed(2)}s`;
}

/** The first non-blank line of a text, or of an object's compact JSON. */
export function firstLine(value: unknown): string {
  if (value === undefined || value === null) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
}

export function statusTone(status: string): Tone | undefined {
  const s = status.toUpperCase();
  if (s === "OK" || s === "COMPLETED" || s === "SUCCESS") return "green";
  if (s === "ERROR" || s === "FAILED" || s === "CANCELLED") return "red";
  if (s === "RUNNING" || s === "PENDING" || s === "PAUSED") return "yellow";
  return undefined;
}

function str(value: unknown): string {
  return value === undefined || value === null ? "" : String(value);
}

function short(id: string, wide: boolean): string {
  return wide ? id : id.slice(0, 8);
}

/** `Label    value` rows, skipping empty values. */
function fields(rows: [string, string, Tone?][]): Line[] {
  return rows
    .filter(([, value]) => value !== "")
    .map(([label, value, tone]) => ({ text: `${label.padEnd(9)} ${value}`, tone }));
}

function asPage(result: unknown): Page<Json> {
  const r = result as { data?: Json[]; meta?: PageMeta };
  return { rows: r.data ?? [], meta: r.meta };
}

// ── Sessions ─────────────────────────────────────────────────────────────

export interface SessionQuery {
  type?: string;
  componentId?: string;
  userId?: string;
  limit?: number;
  sortBy?: string;
  sortOrder?: "asc" | "desc";
  dbId?: string;
}

export interface RunSummary {
  id: string;
  parent: string;
  status: string;
  model: string;
  duration: string;
  created: unknown;
  input: string;
  output: string;
}

export interface SessionItem {
  session: Json;
  runs?: RunSummary[];
  /** The runs fetch failed; the detail pane fetches again. */
  runsFailed?: boolean;
}

export function summarizeRun(run: Json): RunSummary {
  const metrics = (run.metrics ?? {}) as {
    duration?: unknown;
    details?: { model?: { id?: unknown }[] };
  };
  return {
    id: str(run.run_id),
    parent: str(run.parent_run_id),
    status: str(run.status),
    model: str(metrics.details?.model?.[0]?.id ?? run.model),
    duration: seconds(metrics.duration),
    created: run.created_at,
    input: firstLine(run.run_input ?? run.input),
    output: firstLine(run.content),
  };
}

function component(s: Json): [string, string] {
  if (s.team_id) return ["Team", str(s.team_id)];
  if (s.workflow_id) return ["Workflow", str(s.workflow_id)];
  return ["Agent", str(s.agent_id)];
}

export function sessionLines(item: SessionItem, runs: RunSummary[]): Line[] {
  const s = item.session;
  const metrics = (s.metrics ?? {}) as { input_tokens?: unknown; output_tokens?: unknown };
  const tokens =
    typeof s.total_tokens === "number"
      ? `${s.total_tokens.toLocaleString("en-US")}` +
        (typeof metrics.input_tokens === "number" && typeof metrics.output_tokens === "number"
          ? ` (in ${metrics.input_tokens.toLocaleString("en-US")} · out ${metrics.output_tokens.toLocaleString("en-US")})`
          : "")
      : "";
  const state =
    s.session_state && typeof s.session_state === "object" && Object.keys(s.session_state).length > 0
      ? JSON.stringify(s.session_state)
      : "";
  const lines = fields([
    ["Session", str(s.session_id)],
    ["Name", str(s.session_name)],
    component(s),
    ["User", str(s.user_id)],
    ["Type", str(s.session_type)],
    ["Created", when(s.created_at)],
    ["Updated", when(s.updated_at)],
    ["Tokens", tokens],
    ["State", state],
  ]);
  lines.push({ text: "" }, { text: `Runs (${runs.length})`, bold: true });
  if (runs.length === 0) lines.push({ text: "  (no runs)", dim: true });
  for (const run of runs) {
    const indent = run.parent ? "    " : "  ";
    const head = [run.status.padEnd(9), run.model, run.duration, relativeTime(run.created), `run ${short(run.id, false)}`]
      .filter(Boolean)
      .join("  ");
    lines.push({ text: `${indent}${head}`, tone: statusTone(run.status) });
    if (run.input) lines.push({ text: `${indent}  in   ${run.input}` });
    if (run.output) lines.push({ text: `${indent}  out  ${run.output}`, dim: true });
  }
  return lines;
}

export function sessionsSource(client: AgentOSClient, query: SessionQuery): Source<SessionItem> {
  const runsOf = async (item: SessionItem): Promise<RunSummary[]> => {
    const runs = await client.sessions.getRuns(str(item.session.session_id), { dbId: query.dbId });
    return (runs as Json[]).map(summarizeRun);
  };
  const columns: Column<SessionItem>[] = [
    { header: "SESSION", text: (r, wide) => short(str(r.session.session_id), wide) },
    { header: "AGENT/TEAM", max: 24, text: (r) => component(r.session)[1] },
    { header: "USER", max: 16, text: (r) => str(r.session.user_id) },
    { header: "RUNS", align: "right", text: (r) => (r.runs ? String(r.runs.length) : r.runsFailed ? "?" : "…") },
    { header: "UPDATED", text: (r) => relativeTime(r.session.updated_at ?? r.session.created_at) },
    { header: "NAME", grow: true, text: (r) => str(r.session.session_name) },
  ];
  return {
    noun: "sessions",
    columns,
    id: (r) => str(r.session.session_id),
    load: async (page) => {
      const result = await client.sessions.list({ ...query, page });
      const { rows, meta } = asPage(result);
      return { rows: rows.map((session) => ({ session })), meta };
    },
    enrich: async (item) => {
      try {
        return { ...item, runs: await runsOf(item) };
      } catch {
        return { ...item, runsFailed: true };
      }
    },
    detail: async (item) => sessionLines(item, item.runs ?? (await runsOf(item))),
  };
}

// ── Traces ───────────────────────────────────────────────────────────────

export interface TraceQuery {
  runId?: string;
  sessionId?: string;
  userId?: string;
  agentId?: string;
  status?: string;
  limit?: number;
  dbId?: string;
}

interface Span {
  name?: unknown;
  type?: unknown;
  duration?: unknown;
  start_time?: unknown;
  status?: unknown;
  input?: unknown;
  metadata?: Json;
  spans?: Span[];
}

function spanExtra(span: Span): string {
  const m = span.metadata ?? {};
  const tokens = (i: unknown, o: unknown) =>
    typeof i === "number" && typeof o === "number" ? `${i}→${o} tok` : "";
  switch (str(span.type).toUpperCase()) {
    case "LLM":
      return [str(m.model), tokens(m.input_tokens, m.output_tokens)].filter(Boolean).join("  ");
    case "TOOL":
      return firstLine(m.parameters ?? span.input);
    default:
      return tokens(m.total_input_tokens, m.total_output_tokens);
  }
}

export function traceLines(trace: Json): Line[] {
  const [label, owner] = component(trace);
  const lines = fields([
    ["Trace", str(trace.trace_id)],
    ["Name", str(trace.name)],
    ["Status", str(trace.status), statusTone(str(trace.status))],
    ["Duration", str(trace.duration)],
    ["Spans", trace.total_spans === undefined ? "" : `${str(trace.total_spans)} (${str(trace.error_count ?? 0)} errors)`],
    ["Started", when(trace.start_time)],
    [label, owner],
    ["User", str(trace.user_id)],
    ["Session", str(trace.session_id)],
    ["Run", str(trace.run_id)],
    ["Input", firstLine(trace.input)],
    ["Output", firstLine(trace.output)],
  ]);
  if (trace.error) lines.push({ text: `${"Error".padEnd(9)} ${firstLine(trace.error)}`, tone: "red" });

  const start = toMillis(trace.start_time);
  const tree = Array.isArray(trace.tree) ? (trace.tree as Span[]) : [];
  lines.push({ text: "" }, { text: "Spans", bold: true });
  lines.push({ text: `  ${"AT".padStart(8)}  ${"TOOK".padStart(7)}  ${"TYPE".padEnd(5)}  NAME`, dim: true });
  if (tree.length === 0) lines.push({ text: "  (no spans)", dim: true });
  const walk = (span: Span, depth: number) => {
    const at = toMillis(span.start_time);
    const offset = start !== undefined && at !== undefined ? `+${((at - start) / 1000).toFixed(2)}s` : "";
    const type = str(span.type).toUpperCase();
    const status = str(span.status);
    const extra = spanExtra(span);
    lines.push({
      text: `  ${offset.padStart(8)}  ${str(span.duration).padStart(7)}  ${type.padEnd(5)}  ${"  ".repeat(depth)}${str(span.name)}${extra ? `  ${extra}` : ""}`,
      tone: status && status !== "OK" ? "red" : type === "TOOL" ? "cyan" : undefined,
      bold: depth === 0,
    });
    for (const child of span.spans ?? []) walk(child, depth + 1);
  };
  for (const span of tree) walk(span, 0);
  return lines;
}

export function tracesSource(client: AgentOSClient, query: TraceQuery): Source<Json> {
  const columns: Column<Json>[] = [
    { header: "TRACE", text: (r, wide) => short(str(r.trace_id), wide) },
    { header: "NAME", grow: true, text: (r) => str(r.name) },
    { header: "STATUS", text: (r) => str(r.status), tone: (r) => statusTone(str(r.status)) },
    { header: "DURATION", align: "right", text: (r) => str(r.duration) },
    { header: "STARTED", text: (r) => relativeTime(r.start_time) },
  ];
  return {
    noun: "traces",
    columns,
    id: (r) => str(r.trace_id),
    load: async (page) => asPage(await client.traces.list({ ...query, page })),
    detail: async (row) =>
      traceLines((await client.traces.get(str(row.trace_id), { dbId: query.dbId })) as Json),
  };
}
