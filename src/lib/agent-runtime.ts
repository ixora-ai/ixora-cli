/**
 * Agent wiring on an instance — profile bindings, the resolved model,
 * versions — and the plain-text reports `ixora agents apply|diff|bind|get`
 * print (spec journeys J1, J4, J5).
 */
import type { ApplyResponse, GitSource } from "./agent-manifest.js";
import { modelRuleLabel, type ModelWiring } from "./agentos-set-model.js";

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

/** A stored connection as the server shows it (never the password). */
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
 * `GET|PUT /agents/{id}/bindings` row: a profile slot, the connection bound to
 * it, and the one it runs on for the caller (`effective`): the binding in
 * force, else the caller's default connection, else none.
 */
export interface BindingRow {
  slot: string;
  description: string | null;
  requires: Record<string, unknown>;
  connection: Connection | null;
  effective: { connection: Connection; via: "binding" | "default" } | null;
}

export interface BindResponse {
  bindings: BindingRow[];
  findings: Finding[];
}

/** `GET /agents/{id}/runtime`; `source` "stored" is an agent built in Studio. */
export interface AgentRuntime {
  id: string;
  name: string | null;
  source: "manifest" | "code" | "stored";
  version: number | null;
  label: string | null;
  source_ref: string | null;
  source_commit: string | null;
  dirty: boolean | null;
  profiles: BindingRow[];
  unbound: string[];
  /** The caller can run it: every slot is bound or runs on their default. */
  runnable: boolean;
  /** A schedule can run it: every slot is bound (schedules never use defaults). */
  schedulable: boolean;
  model: { id: string | null; rule: ModelWiring["rule"] };
  schedules: Array<{ id: string; name: string; cron: string; enabled: boolean }>;
}

/** `GET /agents/{id}/versions` row. */
export interface AgentVersion {
  version: number;
  label: string | null;
  stage: string;
  created_at: string;
  commit: string | null;
  dirty: boolean | null;
  current: boolean;
}

/** `POST /agents/{id}/versions/{version}/current`. */
export interface RollbackResult {
  agent_id: string;
  version: number;
  previous_version: number | null;
  label: string | null;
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

/** One prompt choice per connection: name, system, user, special authorities, aligned. */
export function connectionChoices(
  connections: Connection[],
): Array<{ name: string; value: string }> {
  const labels = columns(
    connections.map((c) => [c.name, c.system_name ?? c.host, c.user, specialAuthorities(c)]),
  );
  return connections.map((c, i) => ({ name: labels[i] ?? c.name, value: c.name }));
}

/** Each slot and the connection it runs on for the caller: bound, `(your default)`, or `(unbound)`. */
export function formatProfiles(rows: BindingRow[]): string[] {
  return columns([
    ["PROFILE", "CONNECTION", "USER", "SPECIAL AUTHORITIES"],
    ...rows.map((row) => {
      if (!row.effective) return [row.slot, "(unbound)", "", ""];
      const { connection, via } = row.effective;
      return [
        row.slot,
        via === "default" ? `${connection.name} (your default)` : connection.name,
        connection.user,
        specialAuthorities(connection),
      ];
    }),
  ]);
}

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
  const { defaulted, default_connection: yourDefault, unbound, bind_command: bindCommand } = result;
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
 *   Applied order-holds version 4 (v1.1.0) on prod
 *     authority  + ORDLIB/ORDDTL *USE for inspect
 *     ohinspect@acmeprod lacks ORDLIB/ORDDTL *USE. Run:
 *       GRTOBJAUT OBJ(ORDLIB/ORDDTL) OBJTYPE(*FILE) USER(OHINSPECT) AUT(*USE)
 *     runs as you  release → your default devuser@acmeprod
 *     for other users and schedules: ixora agents bind order-holds release=<connection>
 *
 * `diff` heads it with `order-holds on <instance>: version 3 (v1.0.0) → <source>`.
 */
export function formatManifestReport(
  result: ApplyResponse,
  ctx: {
    mode: "apply" | "diff";
    instance: string;
    git: GitSource;
    connections: ReadonlyMap<string, string>;
  },
): string[] {
  const { display } = ctx.git;
  const { dirty } = ctx.git.source;
  const lines: string[] = [];
  if (ctx.mode === "diff") {
    const from =
      result.previous_version == null
        ? "new agent"
        : `version ${result.previous_version}${result.previous_label ? ` (${result.previous_label})` : ""}`;
    const to = display && !dirty ? display : "working tree";
    lines.push(`${result.agent_id} on ${ctx.instance}: ${from} → ${to}`);
    if (result.action === "unchanged") lines.push("  no changes");
  } else if (result.action === "unchanged") {
    lines.push(
      `${result.agent_id} unchanged at version ${result.version ?? result.previous_version} on ${ctx.instance}`,
    );
  } else {
    const from = display ? ` (${display}${dirty ? ", dirty" : ""})` : "";
    lines.push(`Applied ${result.agent_id} version ${result.version}${from} on ${ctx.instance}`);
  }
  for (const change of result.changes) {
    lines.push(`  ${change.class.padEnd(9)}  ${change.summary}`);
  }
  lines.push(...formatFindings(result.findings, ctx.connections));
  for (const check of result.checks) {
    lines.push(`  ${check.level.padEnd(9)}  ${check.tool ? `${check.tool}: ` : ""}${check.message}`);
  }
  lines.push(...formatApplyUnbound(result));
  return lines;
}

/** `version 4 (v1.1.0)`, `version 2 (main@3f9c2e1, dirty)`, `version 3 (built in Studio)`, or `code-defined`. */
function versionLine(runtime: AgentRuntime): string {
  if (runtime.source === "code") return "code-defined";
  if (runtime.version == null) return "no version";
  if (runtime.source === "stored") return `version ${runtime.version} (built in Studio)`;
  const ref =
    runtime.label ??
    (runtime.source_ref && runtime.source_commit
      ? `${runtime.source_ref}@${runtime.source_commit}`
      : runtime.source_commit);
  const tag = ref ? `${ref}${runtime.dirty ? ", dirty" : ""}` : "";
  return `version ${runtime.version}${tag ? ` (${tag})` : ""}`;
}

/**
 * The `agents get` layout (J5): version, the profile table, then name,
 * description, resolved model, schedules and whether a schedule can run it;
 * an unbound slot adds the `bind` command (see {@link formatReadiness}).
 */
export function formatRuntime(runtime: AgentRuntime, description: string | null): string[] {
  const lines = [`${runtime.id}  ${versionLine(runtime)}`, ""];
  if (runtime.profiles.length > 0) lines.push(...formatProfiles(runtime.profiles), "");

  const details: string[][] = [];
  if (runtime.name) details.push(["NAME", runtime.name]);
  if (description) details.push(["DESCRIPTION", description]);
  details.push([
    "MODEL",
    runtime.model.id ? `${runtime.model.id}  (${modelRuleLabel(runtime.model.rule)})` : "(none)",
  ]);
  if (runtime.schedules.length === 0) details.push(["SCHEDULE", "(none)"]);
  runtime.schedules.forEach((schedule, i) => {
    details.push([
      i === 0 ? "SCHEDULE" : "",
      `${schedule.name}  ${schedule.cron}${schedule.enabled ? "" : "  (paused)"}`,
    ]);
  });
  details.push(["SCHEDULABLE", runtime.schedulable ? "yes" : "no"]);
  lines.push(...columns(details));

  const readiness = formatReadiness(runtime.id, runtime.profiles, runtime.runnable);
  if (readiness.length > 0) lines.push("", ...readiness);
  return lines;
}
