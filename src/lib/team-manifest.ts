/**
 * Team manifest (`ixora/v3`, `kind: Team`): read a manifest (a file, or a
 * folder's `team.md` or `team.yaml`), build the bundle the server applies, and send it to
 * `POST /teams:apply` or `POST /teams:diff`.
 *
 * The CLI keeps no copy of the team schema: the server validates the manifest
 * and its messages print as they are. The CLI checks only what it needs to
 * read the files the manifest references.
 */
import type { AgentOSClient } from "@ibm/agentos-sdk";
import { dirname, join } from "node:path";
import {
  API_VERSION,
  bundlePath,
  ManifestError,
  parseManifestText,
  readGitSource,
  readText,
  resolveManifestPath,
  sourceLabel,
  withBody,
  type ManifestChange,
  type ManifestSource,
} from "./agent-manifest.js";
import { jsonBody } from "./agentos-admin.js";
import { isNotFoundError } from "./agentos-errors.js";
import { columns } from "./agent-runtime.js";

/** The manifest a folder argument stands for: one of these, Markdown or YAML. */
export const TEAM_MANIFEST_FILES = ["team.md", "team.yaml"] as const;

export const TEAM_MODES = ["coordinate", "route", "broadcast"] as const;
export type TeamMode = (typeof TEAM_MODES)[number];

export interface TeamManifest {
  apiVersion?: string;
  kind?: string;
  id?: string;
  name?: string;
  description?: string;
  instructions?: string | { file: string };
  model?: string;
  mode?: TeamMode;
  /** Ids of applied ixora/v3 agents. */
  members?: string[];
  [key: string]: unknown;
}

/** The body of `POST /teams:apply` and `POST /teams:diff`. */
export interface TeamBundle {
  manifest: TeamManifest;
  files: Record<string, string>;
  source: ManifestSource;
  expected_version?: number;
}

export type MemberState = "current" | "stale" | "blocked" | "gone" | "hidden";

/** One member of a team and the version the team runs it at. */
export interface MemberPin {
  agent_id: string;
  name: string | null;
  pinned_version: number | null;
  previous_pinned_version?: number | null;
  current_version: number | null;
  state: MemberState;
}

export interface TeamApplyResponse {
  team_id: string;
  action: "created" | "updated" | "repinned" | "unchanged";
  version: number | null;
  previous_version: number | null;
  source: ManifestSource;
  previous_source: ManifestSource | null;
  changes: ManifestChange[];
  /** The server's notices, such as the owner notice an admin gets for someone else's team. */
  warnings: string[];
  /** The team's owner (agno user_id), or the caller on a create; an apply never changes it. */
  owner: string | null;
  members: MemberPin[];
}

export interface LoadedTeamManifest {
  file: string;
  baseDir: string;
  manifest: TeamManifest;
  files: Record<string, string>;
  /** Files read into `manifest` itself, so the bundle does not carry them. */
  inlined: string[];
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** What the CLI must know before it reads files; every other rule is the server's. */
export function validateTeamManifest(spec: TeamManifest): void {
  if (spec.apiVersion !== API_VERSION) {
    throw new ManifestError(
      spec.apiVersion === undefined
        ? `Missing apiVersion: set apiVersion: ${API_VERSION}.`
        : `Unsupported apiVersion '${String(spec.apiVersion)}'. A team manifest is apiVersion: ${API_VERSION}.`,
    );
  }
  if (spec.kind === "Agent") {
    throw new ManifestError("This is an agent manifest (kind: Agent). Apply it with `ixora agents apply`.");
  }
  if (spec.kind !== "Team") {
    throw new ManifestError(
      spec.kind === undefined ? "Missing kind: set kind: Team." : `Unsupported kind '${String(spec.kind)}'. A team manifest is kind: Team.`,
    );
  }
  if (spec.instructions !== undefined && spec.instructions !== null && typeof spec.instructions !== "string") {
    const ref = spec.instructions as unknown;
    if (!isMapping(ref) || typeof ref.file !== "string" || Object.keys(ref).length !== 1) {
      throw new ManifestError("`instructions` must be a string or {file: <path>}.");
    }
  }
}

/** Read and check a team manifest, and read its instructions file into `files`. */
export function loadTeamManifest(pathArg: string): LoadedTeamManifest {
  const file = resolveManifestPath(pathArg, TEAM_MANIFEST_FILES);
  const baseDir = dirname(file);
  const parsed = parseManifestText(readText(file, "Manifest"), file);
  validateTeamManifest(parsed.manifest as TeamManifest);
  const { manifest, inlined } = withBody(parsed.manifest as TeamManifest, parsed.body, baseDir);
  const files: Record<string, string> = {};
  const out: TeamManifest = { ...manifest };
  if (isMapping(manifest.instructions)) {
    const key = bundlePath(manifest.instructions.file, "instructions.file");
    files[key] = readText(join(baseDir, key), "instructions.file");
    out.instructions = { file: key };
  }
  return { file, baseDir, manifest: out, files, inlined };
}

/** The bundle for a loaded manifest, with where it came from in git. */
export function teamBundle(loaded: LoadedTeamManifest, expectedVersion?: number): TeamBundle {
  const paths = [loaded.file.slice(loaded.baseDir.length + 1), ...Object.keys(loaded.files), ...loaded.inlined];
  return {
    manifest: loaded.manifest,
    files: loaded.files,
    source: readGitSource(loaded.baseDir, paths),
    ...(expectedVersion === undefined ? {} : { expected_version: expectedVersion }),
  };
}

/** `POST /teams:apply` writes a version when the definition changed or a member moved on; `:diff` never writes. */
export async function submitTeamBundle(
  client: AgentOSClient,
  bundle: TeamBundle,
  mode: "apply" | "diff",
): Promise<TeamApplyResponse> {
  return client.request<TeamApplyResponse>("POST", `/teams:${mode}`, jsonBody(bundle));
}

/** A stored team's members and their pins; null for a code-defined team or one the caller cannot see (404). */
export async function teamMembers(client: AgentOSClient, teamId: string): Promise<MemberPin[] | null> {
  try {
    return await client.request<MemberPin[]>("GET", `/teams/${encodeURIComponent(teamId)}/members`);
  } catch (err) {
    if (isNotFoundError(err)) return null;
    throw err;
  }
}

/** The display name `teams create` gives a team without --name: `shop-team` → `Shop Team`. */
export function titleFromId(id: string): string {
  return id
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function pinText(member: MemberPin, mode: "apply" | "diff"): string {
  const pin = member.pinned_version;
  if (pin == null) return "has no published version";
  const previous = member.previous_pinned_version;
  const verb = mode === "diff" ? "would pin" : "pinned at";
  if (previous != null && previous !== pin) return `${verb} version ${previous} → ${pin}`;
  if (mode === "diff" && previous === pin) return `pins version ${pin}`;
  return `${verb} version ${pin}`;
}

/**
 * The `teams apply` / `diff` / `create` report:
 *
 *   Applied shop-team version 1 (main@4a814ca) on local
 *     member     postgres-sales  Sales Analyst (Postgres)  pinned at version 2
 *
 * `diff` heads it with `shop-team on local: new team → main@4a814ca`.
 */
export function formatTeamReport(
  result: TeamApplyResponse,
  ctx: { mode: "apply" | "diff"; instance: string },
): string[] {
  const label = sourceLabel(result.source);
  const lines: string[] = [];
  if (ctx.mode === "diff") {
    const previous = sourceLabel(result.previous_source);
    const from =
      result.previous_version == null
        ? "new team"
        : `version ${result.previous_version}${previous ? ` (${previous})` : ""}`;
    lines.push(`${result.team_id} on ${ctx.instance}: ${from} → ${label ?? "files outside git"}`);
    if (result.action === "unchanged") {
      lines.push("  no changes");
      return lines;
    }
  } else {
    const at = `version ${result.version ?? result.previous_version}${label ? ` (${label})` : ""} on ${ctx.instance}`;
    if (result.action === "unchanged") return [`${result.team_id} unchanged at ${at}`];
    lines.push(`${result.action === "repinned" ? "Re-pinned" : "Applied"} ${result.team_id} ${at}`);
  }
  for (const change of result.changes) {
    lines.push(`  ${change.class.padEnd(9)}  ${change.summary}`);
  }
  lines.push(
    ...columns(
      result.members.map((m) => [`  ${"member".padEnd(9)}`, m.agent_id, m.name ?? "", pinText(m, ctx.mode)]),
    ),
  );
  return lines;
}

/** The `teams get` member table: MEMBER, PINNED, CURRENT, STATE. */
export function memberTable(members: MemberPin[]): string[] {
  return columns([
    ["MEMBER", "PINNED", "CURRENT", "STATE"],
    ...members.map((m) => [
      m.agent_id,
      m.pinned_version == null ? "-" : String(m.pinned_version),
      m.current_version == null ? "-" : String(m.current_version),
      m.state,
    ]),
  ]);
}

/** One sentence per member that is not current: what it means for the team, and what fixes it. */
export function memberNotes(teamId: string, members: MemberPin[]): string[] {
  return members.flatMap((m) => {
    switch (m.state) {
      case "stale":
        return [
          `${m.agent_id} has a newer version that ${teamId} does not run yet. Pin its current version: ixora teams apply <manifest>`,
        ];
      case "blocked":
        return [
          `${m.agent_id} changed its sources or tools after ${teamId} pinned it, so runs of ${teamId} are refused. Pin its current version: ixora teams apply <manifest>`,
        ];
      case "hidden":
        return [
          `${m.agent_id} is an agent you may not see, so its name and current version are not shown.`,
        ];
      case "gone":
        return [
          `${m.agent_id} is archived, so ${teamId} cannot run it. Restore it (ixora components restore ${m.agent_id}) or remove it from the team's manifest and apply it.`,
        ];
      default:
        return [];
    }
  });
}
