/**
 * An agent on an instance — its sources, the resolved model, versions — and
 * the plain-text reports `ixora agents apply|diff|get` print.
 */
import { APIError, type AgentOSClient } from "@ibm/agentos-sdk";
import {
  sourceLabel,
  type ApplyResponse,
  type ApplySkill,
  type ApplyToolkit,
  type ManifestSource,
  type Scope,
} from "./agent-manifest.js";
import type { SourceView } from "./agent-sources.js";
import { modelRuleLabel, type ModelWiring } from "./agentos-set-model.js";
import { approvalText, type ApprovalView } from "./approval-mode.js";
import { connectionTarget, type ConnectionView } from "./connection-document.js";

/**
 * One authority check of an ibmi source's login against the source's
 * `requires` (warn only). `slot` holds the source name (the server kept the
 * field's name).
 */
export interface Finding {
  slot: string;
  kind: string;
  target: string;
  required: string;
  status: "ok" | "missing" | "unknown";
  /** The GRTOBJAUT / GRANT / CHGUSRPRF line that grants it. */
  fix: string | null;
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
  /** It runs as it is: every source's connection exists and its owner is enabled. */
  runnable: boolean;
  /** The manifest's `allow_override`: a person may name other connections for one run. */
  allow_override: boolean;
  /** An override is possible now: `allow_override` is on and the agent uses no personal toolkit. */
  override_available: boolean;
  model: { id: string | null; rule: ModelWiring["rule"] };
  /** Whether confirmation-required tools pause the run, and which setting chose it. */
  approval: ApprovalView;
  schedules: Array<{ id: string; name: string; cron: string; enabled: boolean }>;
  filesystem: FileSystemView;
  /** A manifest agent's sources; empty for a code or Studio agent. */
  sources: SourceView[];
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

/** One prompt choice per connection: name, type, scope and target, aligned; the value is its id. */
export function connectionChoices(
  connections: ConnectionView[],
): Array<{ name: string; value: string }> {
  const labels = columns(connections.map((c) => [c.name, c.type, c.scope, connectionTarget(c)]));
  return connections.map((c, i) => ({ name: labels[i] ?? c.name, value: c.id }));
}

/**
 * Missing and uncheckable authorities, each with the line that grants it.
 * `connections` maps a source to the name of its connection.
 */
export function formatFindings(
  findings: Finding[],
  connections: ReadonlyMap<string, string>,
): string[] {
  const lines: string[] = [];
  for (const finding of findings) {
    if (finding.status === "ok") continue;
    const who = connections.get(finding.slot) ?? `source ${finding.slot}`;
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

/**
 * The `apply` / `diff` report (the sources table, lends and warnings follow it):
 *
 *   Applied order-holds version 4 (v1.1.0@3f9c2e1) on prod
 *     authority  + ORDLIB/ORDDTL *USE for orders
 *     skill      ibmi (builtin) v1
 *     toolkit    github (personal: devuser) sends data to api.githubcopilot.com, outside this instance
 *     ohinspect@acmedev lacks ORDLIB/ORDDTL *USE. Run:
 *       GRTOBJAUT OBJ(ORDLIB/ORDDTL) OBJTYPE(*FILE) USER(OHINSPECT) AUT(*USE)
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
  lines.push(...result.skills.map(skillLine));
  lines.push(...result.toolkits.map(toolkitLine));
  lines.push(...formatFindings(result.findings, ctx.connections));
  for (const check of result.checks) {
    lines.push(`  ${check.level.padEnd(9)}  ${check.tool ? `${check.tool}: ` : ""}${check.message}`);
  }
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
 * The `agents get` detail rows: agent, name, description, version, resolved
 * model, approval mode, file systems, schedules (one per line), and whether
 * it runs. The sources table prints after them.
 */
export function runtimeDetail(
  runtime: AgentRuntime,
  description: string | null,
  owner: string | null = null,
): Array<[string, string]> {
  const rows: Array<[string, string]> = [["Agent", runtime.id]];
  if (runtime.name) rows.push(["Name", runtime.name]);
  if (description) rows.push(["Description", description]);
  rows.push(["Version", versionLine(runtime)]);
  if (owner) rows.push(["Owner", owner]);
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
  rows.push(["Runnable", runtime.runnable ? "yes" : "no"]);
  const override = overrideText(runtime);
  if (override) rows.push(["Override", override]);
  return rows;
}

/**
 * Whether a person may run a manifest agent's sources on other connections
 * (`agents run --connection`), for the `Override` row of `get` and `inspect`;
 * null for a code or Studio agent, which has no manifest to allow it.
 */
export function overrideText(runtime: Pick<AgentRuntime, "source" | "allow_override" | "override_available">): string | null {
  if (runtime.source !== "manifest") return null;
  if (!runtime.allow_override) return "not allowed";
  if (!runtime.override_available) return "allowed, but off while the agent uses a personal toolkit";
  return "allowed (agents run --connection <source>=<name>)";
}

/**
 * The owner (agno `user_id`) of a stored agent or team, from
 * `GET /components/{id}`, for `agents get` and `teams get`. Null when the
 * instance answers with an error (no stored row, or a caller without
 * `components:read`), when the row is another component type, or when the
 * row has no owner (a code-defined component).
 */
export async function componentOwner(
  client: AgentOSClient,
  id: string,
  type: "agent" | "team",
): Promise<string | null> {
  try {
    const component = await client.components.get(id);
    return component.component_type === type ? (component.user_id ?? null) : null;
  } catch (err) {
    if (err instanceof APIError) return null;
    throw err;
  }
}
