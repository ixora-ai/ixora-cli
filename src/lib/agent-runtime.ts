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
  /** On `GET /connections` and `GET /connections/{ref}` only. */
  bound_agents?: string[];
}

/** `GET|PUT /agents/{id}/bindings` row: a profile slot and the connection filling it. */
export interface BindingRow {
  slot: string;
  description: string | null;
  requires: Record<string, unknown>;
  connection: Connection | null;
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

export function formatProfiles(rows: BindingRow[]): string[] {
  return columns([
    ["PROFILE", "CONNECTION", "USER", "SPECIAL AUTHORITIES"],
    ...rows.map((row) => [
      row.slot,
      row.connection?.name ?? "(unbound)",
      row.connection?.user ?? "",
      row.connection ? specialAuthorities(row.connection) : "",
    ]),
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
 * The `apply` / `diff` report:
 *
 *   Applied order-holds version 4 (v1.1.0)
 *     authority  + ORDLIB/ORDDTL *USE for inspect
 *     ohinspect@acmeprod lacks ORDLIB/ORDDTL *USE. Run:
 *       GRTOBJAUT OBJ(ORDLIB/ORDDTL) OBJTYPE(*FILE) USER(OHINSPECT) AUT(*USE)
 *   Not runnable: 1 profile unbound
 *     ixora agents bind order-holds release=<connection>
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
    lines.push(`${result.agent_id} unchanged at version ${result.version ?? result.previous_version}`);
  } else {
    const from = display ? ` (${display}${dirty ? ", dirty" : ""})` : "";
    lines.push(`Applied ${result.agent_id} version ${result.version}${from}`);
  }
  for (const change of result.changes) {
    lines.push(`  ${change.class.padEnd(9)}  ${change.summary}`);
  }
  lines.push(...formatFindings(result.findings, ctx.connections));
  for (const check of result.checks) {
    lines.push(`  ${check.level.padEnd(9)}  ${check.tool ? `${check.tool}: ` : ""}${check.message}`);
  }
  lines.push(...formatUnbound(result.unbound, result.bind_command));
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
 * description, resolved model and schedules; an unbound slot adds the
 * `bind` command that makes the agent runnable.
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
  lines.push(...columns(details));

  const unbound = formatUnbound(runtime.unbound, bindCommandFor(runtime.id, runtime.profiles));
  if (unbound.length > 0) lines.push("", ...unbound);
  return lines;
}
