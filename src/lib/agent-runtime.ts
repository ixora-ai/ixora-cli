/**
 * Agent wiring on an instance — profile bindings, the resolved model,
 * versions — and the plain-text reports `ixora agents apply|diff|bind|get`
 * print (spec journeys J1, J4, J5).
 */
import {
  sourceLabel,
  type ApplyResponse,
  type ApplySkill,
  type ApplyToolkit,
  type ManifestSource,
  type Scope,
} from "./agent-manifest.js";
import type { TableSpec } from "./agentos-output.js";
import { sourceLine, type RuntimeSource } from "./agent-sources.js";
import { modelRuleLabel, type ModelWiring } from "./agentos-set-model.js";
import { approvalText, type ApprovalView } from "./approval-mode.js";
import { connectionTarget, type ConnectionView } from "./connection-document.js";

/** One authority check of a bound connection against its slot's `requires` (warn only). */
export interface Finding {
  slot: string;
  kind: string;
  target: string;
  required: string;
  status: "ok" | "missing" | "unknown";
  /** The GRTOBJAUT / GRANT / CHGUSRPRF line that grants it. */
  fix: string | null;
}

/** A connection as a binding row carries it (never the password); `/connections` returns a {@link ConnectionView}. */
export interface Connection {
  id: string;
  owner: string;
  name: string;
  host: string;
  port: number;
  user: string;
  system_name: string | null;
  release: string | null;
  special_authorities: string[];
  group_profile: string | null;
  options: Record<string, string>;
  tls_fingerprint: string;
  credential_version: number;
  created_at: string;
  updated_at: string;
  last_checked_at: string | null;
  last_used_at: string | null;
  /** The owner's default: it runs the unbound slots of agents the owner may use it for. */
  is_default: boolean;
  /** On `GET /connections` and `GET /connections/{ref}` only. */
  bound_agents?: string[];
}

/**
 * A connection the caller may not read (`GET /connections/{ref}` is its
 * owner's and admins'), as binding rows show it: whose it is and its name.
 */
export interface ConnectionRef {
  owner: string;
  name: string;
}

/** Whether a binding row carries the full connection, not only its owner and name. */
export function isFullConnection(connection: Connection | ConnectionRef): connection is Connection {
  return "special_authorities" in connection;
}

/**
 * `GET|PUT /agents/{id}/bindings` row: a profile slot, the connection bound to
 * it, and the one it runs on for the caller (`effective`): the binding in
 * force (the caller's default instead when it allows override), else the
 * caller's default connection, else none. Another person's connection comes
 * as a {@link ConnectionRef}, unless the caller is an admin.
 */
export interface BindingRow {
  slot: string;
  description: string | null;
  requires: Record<string, unknown>;
  connection: Connection | ConnectionRef | null;
  /** The binding in force allows override: a person with a default connection runs the slot on it. */
  allow_override: boolean;
  effective: { connection: Connection | ConnectionRef; via: "binding" | "default" } | null;
}

export interface BindResponse {
  bindings: BindingRow[];
  findings: Finding[];
  /** Slot-wide notes, e.g. findings checked as a profile with *ALLOBJ. */
  notes: string[];
}

/** The store a manifest's `filesystem.store` attaches. */
export interface StoreView {
  scope: "agent" | "user" | "shared";
  /** The shared store's name; null for an agent or user store. */
  name: string | null;
  /** agno's namespace; `{user_id}` is filled per run for a user store. */
  namespace: string;
  access: "read" | "read_write";
  /** A shared store's owner, whether it is private, and the agents you can see that attach it. */
  owner?: string | null;
  private?: boolean | null;
  agents?: Array<{ id: string; access: "read" | "read_write" }> | null;
}

/** A manifest's `filesystem`: the Company files and the agent's store. */
export interface FileSystemView {
  company: "none" | "read" | "read_write";
  store: StoreView | null;
}

/** `GET /agents/{id}/runtime`; `source` "stored" is an agent built in Studio. */
export interface AgentRuntime {
  id: string;
  name: string | null;
  description?: string | null;
  source: "manifest" | "code" | "stored";
  version: number | null;
  source_ref: string | null;
  source_commit: string | null;
  dirty: boolean | null;
  profiles: BindingRow[];
  unbound: string[];
  /** The caller can run it: every slot is bound or runs on their default. */
  runnable: boolean;
  /** A schedule can run it: every slot is bound (schedules never use defaults). */
  schedulable: boolean;
  /** The caller may bind it: the agent's owner or an admin. */
  can_bind: boolean;
  /** A binding allows override, but this version uses a personal toolkit: everyone runs on the binding. */
  override_ignored: boolean;
  model: { id: string | null; rule: ModelWiring["rule"] };
  /** Whether confirmation-required tools pause the run, and which setting chose it. */
  approval: ApprovalView;
  schedules: Array<{ id: string; name: string; cron: string; enabled: boolean }>;
  filesystem: FileSystemView;
  /** A v3 agent's database sources; absent for a v2 agent. */
  sources?: RuntimeSource[];
}

/** `GET /agents/{id}/versions` row. */
export interface AgentVersion {
  version: number;
  stage: string;
  ref: string | null;
  commit: string | null;
  dirty: boolean | null;
  created_at: string;
  current: boolean;
  /** The version's manifest model preferences; null when it names none. */
  model?: string | null;
  reasoning_model?: string | null;
  followup_model?: string | null;
}

/** `POST /agents/{id}/versions/{version}/current`. */
export interface RollbackResult {
  agent_id: string;
  version: number;
  previous_version: number | null;
  source: ManifestSource;
}

// ---------------------------------------------------------------------------
// Bind arguments
// ---------------------------------------------------------------------------

export class BindError extends Error {}

/**
 * `[<slot>=]<connection>...` → the `bindings` map `PUT /agents/{id}/bindings`
 * takes. A bare connection (key `""`) fills an agent's only slot, so it must
 * be the sole argument.
 */
export function parseBindArgs(args: string[]): Record<string, string> {
  const bindings: Record<string, string> = {};
  for (const arg of args) {
    const eq = arg.indexOf("=");
    const slot = eq === -1 ? "" : arg.slice(0, eq).trim();
    const connection = (eq === -1 ? arg : arg.slice(eq + 1)).trim();
    if (!connection || (eq !== -1 && !slot)) {
      throw new BindError(
        `Invalid binding '${arg}'. Use <slot>=<connection>, or just <connection> for a single-slot agent.`,
      );
    }
    if (!slot && args.length > 1) {
      throw new BindError(
        `Name the slot for '${arg}' (<slot>=<connection>): a bare connection only fills a single-slot agent.`,
      );
    }
    if (slot in bindings) throw new BindError(`Slot '${slot}' is bound twice.`);
    bindings[slot] = connection;
  }
  return bindings;
}

/** The `ixora agents bind` line that fills every unbound slot, or null when none is. */
export function bindCommandFor(agentId: string, rows: BindingRow[]): string | null {
  const unbound = rows.filter((row) => !row.connection).map((row) => row.slot);
  if (unbound.length === 0) return null;
  if (rows.length === 1) return `ixora agents bind ${agentId} <connection>`;
  return `ixora agents bind ${agentId} ${unbound.map((slot) => `${slot}=<connection>`).join(" ")}`;
}

// ---------------------------------------------------------------------------
// Text rendering
// ---------------------------------------------------------------------------

/** Left-aligned columns two spaces apart; no borders, no trailing spaces. */
export function columns(rows: string[][]): string[] {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, i) => {
      widths[i] = Math.max(widths[i] ?? 0, cell.length);
    });
  }
  return rows.map((row) =>
    row
      .map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd((widths[i] ?? 0) + 2)))
      .join("")
      .trimEnd(),
  );
}

export function specialAuthorities(connection: Connection): string {
  return connection.special_authorities.length > 0
    ? connection.special_authorities.join(" ")
    : "(none)";
}

/** One prompt choice per connection: name, type, scope and target, aligned; the value is its id. */
export function connectionChoices(
  connections: ConnectionView[],
): Array<{ name: string; value: string }> {
  const labels = columns(connections.map((c) => [c.name, c.type, c.scope, connectionTarget(c)]));
  return connections.map((c, i) => ({ name: labels[i] ?? c.name, value: c.id }));
}

/** The profile table of `agents get` and `agents bind`. */
export const PROFILE_TABLE: TableSpec = {
  columns: ["PROFILE", "CONNECTION", "USER", "SPECIAL AUTHORITIES"],
  keys: ["profile", "connection", "user", "special"],
};

/**
 * Each slot and the connection it runs on for the caller: bound, `(your
 * default)`, or `(unbound)`. Those who can bind the agent (`canBind`: its
 * owner or an admin) see a binding that allows override as the binding,
 * `(override allowed)`. Another person's connection shows its owner
 * (`owner: <name>`) and no user or special authorities, which the server
 * does not send.
 */
export function profileRows(rows: BindingRow[], canBind = false): Array<Record<string, string>> {
  return rows.map((row) => {
    if (!row.effective) return { profile: row.slot, connection: "(unbound)", user: "", special: "" };
    const override = canBind && row.allow_override ? row.connection : null;
    const connection = override ?? row.effective.connection;
    const full = isFullConnection(connection);
    const notes = [
      ...(full ? [] : [`owner: ${connection.owner}`]),
      ...(override ? ["override allowed"] : row.effective.via === "default" ? ["your default"] : []),
    ];
    return {
      profile: row.slot,
      connection: notes.length > 0 ? `${connection.name} (${notes.join(", ")})` : connection.name,
      user: full ? connection.user : "",
      special: full ? specialAuthorities(connection) : "",
    };
  });
}

/** `agents get` when a binding allows override but this version uses a personal toolkit. */
export const OVERRIDE_IGNORED =
  "Override ignored: this version uses a personal toolkit, so everyone runs on the binding.";

/**
 * Missing and uncheckable authorities, each with the line that grants it.
 * `connections` maps a slot to the name of the connection bound to it.
 */
export function formatFindings(
  findings: Finding[],
  connections: ReadonlyMap<string, string>,
): string[] {
  const lines: string[] = [];
  for (const finding of findings) {
    if (finding.status === "ok") continue;
    const who = connections.get(finding.slot) ?? `profile ${finding.slot}`;
    const what = finding.required ? `${finding.target} ${finding.required}` : finding.target;
    if (finding.status === "unknown") {
      lines.push(`  ${who}: could not check ${what}`);
      continue;
    }
    lines.push(finding.fix ? `  ${who} lacks ${what}. Run:` : `  ${who} lacks ${what}.`);
    if (finding.fix) lines.push(`    ${finding.fix}`);
  }
  return lines;
}

export function formatUnbound(unbound: string[], bindCommand: string | null): string[] {
  if (unbound.length === 0) return [];
  const lines = [`Not runnable: ${unbound.length} profile${unbound.length === 1 ? "" : "s"} unbound`];
  if (bindCommand) lines.push(`  ${bindCommand}`);
  return lines;
}

/**
 * What an agent's unbound slots mean for `bind` and `get`: "Not runnable" when
 * the caller cannot run it; when they can because a slot runs on their default
 * connection, the bind line other users and schedules still need.
 */
export function formatReadiness(agentId: string, rows: BindingRow[], runnable: boolean): string[] {
  const bindCommand = bindCommandFor(agentId, rows);
  if (!bindCommand) return [];
  if (!runnable) {
    return formatUnbound(rows.filter((row) => !row.connection).map((row) => row.slot), bindCommand);
  }
  return [`For other users and schedules: ${bindCommand}`];
}

/**
 * The unbound slots of an apply or diff, for the applier: they run on the
 * applier's default connection (other users and schedules still need the bind
 * line), or, with no default, they keep the agent from running.
 */
function formatApplyUnbound(result: ApplyResponse): string[] {
  const { defaulted, default_connection: yourDefault, bind_command: bindCommand } = result;
  // An ixora/v3 ibmi source is bound by apply to its managed connection, never
  // by `agents bind` or a default: a diff shows it unbound only because the
  // apply has not run yet.
  const managed = new Set((result.sources ?? []).filter((s) => s.engine === "ibmi").map((s) => s.name));
  const unbound = result.unbound.filter((slot) => !managed.has(slot));
  if (defaulted.length > 0 && yourDefault) {
    const lines = [`  runs as you  ${defaulted.join(", ")} → your default ${yourDefault}`];
    if (bindCommand) lines.push(`  for other users and schedules: ${bindCommand}`);
    return lines;
  }
  const lines = formatUnbound(unbound, bindCommand);
  if (lines.length > 0 && !yourDefault) {
    lines.push("  or set your default: ixora connections default <name>");
  }
  return lines;
}

/**
 * The `apply` / `diff` report:
 *
 *   Applied order-holds version 4 (v1.1.0@3f9c2e1) on prod
 *     authority  + ORDLIB/ORDDTL *USE for inspect
 *     skill      ibmi (builtin) v1
 *     toolkit    github (personal: devuser) sends data to api.githubcopilot.com, outside this instance
 *     ohinspect@acmeprod lacks ORDLIB/ORDDTL *USE. Run:
 *       GRTOBJAUT OBJ(ORDLIB/ORDDTL) OBJTYPE(*FILE) USER(OHINSPECT) AUT(*USE)
 *     runs as you  release → your default devuser@acmeprod
 *     for other users and schedules: ixora agents bind order-holds release=<connection>
 *
 * `diff` heads it with `order-holds on <instance>: version 3 (v1.0.0@9a1b2c3) → <source>`.
 */
export function formatManifestReport(
  result: ApplyResponse,
  ctx: {
    mode: "apply" | "diff";
    instance: string;
    connections: ReadonlyMap<string, string>;
  },
): string[] {
  const label = sourceLabel(result.source);
  const lines: string[] = [];
  if (ctx.mode === "diff") {
    const previous = sourceLabel(result.previous_source);
    const from =
      result.previous_version == null
        ? "new agent"
        : `version ${result.previous_version}${previous ? ` (${previous})` : ""}`;
    lines.push(`${result.agent_id} on ${ctx.instance}: ${from} → ${label ?? "files outside git"}`);
    if (result.action === "unchanged") lines.push("  no changes");
  } else {
    const version = result.version ?? result.previous_version;
    const at = `version ${version}${label ? ` (${label})` : ""} on ${ctx.instance}`;
    lines.push(
      result.action === "unchanged"
        ? `${result.agent_id} unchanged at ${at}`
        : `Applied ${result.agent_id} ${at}`,
    );
  }
  for (const change of result.changes) {
    lines.push(`  ${change.class.padEnd(9)}  ${change.summary}`);
  }
  lines.push(...(result.sources ?? []).map(sourceLine));
  lines.push(...result.skills.map(skillLine));
  lines.push(...result.toolkits.map(toolkitLine));
  lines.push(...formatFindings(result.findings, ctx.connections));
  for (const check of result.checks) {
    lines.push(`  ${check.level.padEnd(9)}  ${check.tool ? `${check.tool}: ` : ""}${check.message}`);
  }
  lines.push(...formatApplyUnbound(result));
  return lines;
}

/** `builtin`, `instance`, or `personal: devuser`: where a name resolved for the applier. */
function scopeLabel(scope: Scope, owner: string | null): string {
  return scope === "personal" && owner ? `personal: ${owner}` : scope;
}

/** The skill version an agent pins and its scope, printed on every apply and diff. */
function skillLine(skill: ApplySkill): string {
  return `  ${"skill".padEnd(9)}  ${skill.name} (${scopeLabel(skill.scope, skill.owner)}) v${skill.version}`;
}

/** Where a toolkit the agent calls sends its data, printed on every apply and diff. */
function toolkitLine(toolkit: ApplyToolkit): string {
  const scope = scopeLabel(toolkit.scope, toolkit.owner);
  return `  ${"toolkit".padEnd(9)}  ${toolkit.name} (${scope}) sends data to ${toolkit.host}, outside this instance`;
}

/** `version 4 (v1.1.0@3f9c2e1)`, `version 2 (main@3f9c2e1, dirty)`, `version 3 (built in Studio)`, or `code-defined`. */
function versionLine(runtime: AgentRuntime): string {
  if (runtime.source === "code") return "code-defined";
  if (runtime.version == null) return "no version";
  if (runtime.source === "stored") return `version ${runtime.version} (built in Studio)`;
  const label = sourceLabel({
    ref: runtime.source_ref,
    commit: runtime.source_commit,
    dirty: Boolean(runtime.dirty),
  });
  return `version ${runtime.version}${label ? ` (${label})` : ""}`;
}

/** The agent's file systems on one line, or null when it has none. */
export function filesText(filesystem: FileSystemView | undefined): string | null {
  if (!filesystem) return null;
  const lines: string[] = [];
  if (filesystem.company !== "none") lines.push(`Company files (${filesystem.company})`);
  const store = filesystem.store;
  if (store) {
    const what = store.scope === "shared" ? `shared store ${store.name}` : `${store.scope} store`;
    const notes = [store.access, ...(store.private ? ["private"] : [])];
    lines.push(`${what} (${notes.join(", ")})`);
  }
  return lines.length ? lines.join("; ") : null;
}

/**
 * The `agents get` detail rows (J5): agent, name, description, version,
 * resolved model, approval mode, schedules (one per line), and whether a schedule can run
 * it. The profile table and the readiness lines print after them.
 */
export function runtimeDetail(runtime: AgentRuntime, description: string | null): Array<[string, string]> {
  const rows: Array<[string, string]> = [["Agent", runtime.id]];
  if (runtime.name) rows.push(["Name", runtime.name]);
  if (description) rows.push(["Description", description]);
  rows.push(["Version", versionLine(runtime)]);
  rows.push([
    "Model",
    runtime.model.id ? `${runtime.model.id} (${modelRuleLabel(runtime.model.rule)})` : "(none)",
  ]);
  rows.push(["Approvals", approvalText(runtime.approval)]);
  const files = filesText(runtime.filesystem);
  if (files) rows.push(["Files", files]);
  rows.push([
    "Schedules",
    runtime.schedules.length === 0
      ? "(none)"
      : runtime.schedules
          .map((s) => `${s.name}  ${s.cron}${s.enabled ? "" : "  (paused)"}`)
          .join("\n"),
  ]);
  rows.push(["Schedulable", runtime.schedulable ? "yes" : "no"]);
  return rows;
}
