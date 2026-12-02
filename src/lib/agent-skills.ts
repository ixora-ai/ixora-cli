/**
 * Platform skills — upload a local skill folder to the instance's `/skills`
 * store and resolve `skills: [{path}]` manifest entries by pushing them first.
 *
 * A skill folder is `SKILL.md` (YAML frontmatter + body) plus optional
 * `references/` and `scripts/` text files. The CLI ships the contents in the
 * request body, never a filesystem path, so the same command works against a
 * remote `--url` target. Tracking: ixora-ai/ixora#275.
 */
import { APIError, type AgentOSClient } from "@worksofadam/agentos-sdk";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { ManifestError, type AgentManifest, type Scope, type SkillRef } from "./agent-manifest.js";
import { jsonBody } from "./agentos-admin.js";
import { scopeParams, withScope, type ScopeFlags } from "./agentos-options.js";

export const SKILL_FILE = "SKILL.md";
export const SKILL_DIRS = ["references", "scripts"] as const;

export interface SkillBundle {
  /** Folder name — the server's fallback when the frontmatter has no `name`. */
  name: string;
  files: Record<string, string>;
}

export interface SkillRecord {
  id: string;
  name: string;
  version: number;
  scope: Scope;
  /** The person, for a personal skill; null for builtin and instance. */
  owner: string | null;
  description: string;
  frontmatter: Record<string, unknown>;
  scripts: string[];
  references: string[];
  content_hash: string;
  created_at: string;
  files?: Record<string, string>;
}

/** A component whose current config pins one version of a skill. */
export interface SkillReference {
  component_id: string;
  name: string | null;
  /** The skill version that component pins. */
  version: number;
}

export interface PushSkillResult extends SkillRecord {
  action: "created" | "unchanged";
  /** Every component pinning any version of this skill (see `stalePinsWarning`). */
  referenced_by: SkillReference[];
}

export interface SkillDetail extends SkillRecord {
  versions: number[];
}

/** Read a skill folder into the `{relative_path: text}` upload shape. */
export function readSkillFolder(dir: string): SkillBundle {
  const root = resolve(dir);
  let stat;
  try {
    stat = statSync(root);
  } catch {
    throw new ManifestError(`Skill folder not found: ${dir}`);
  }
  if (!stat.isDirectory()) throw new ManifestError(`Skill path is not a folder: ${dir}`);
  const files: Record<string, string> = {};
  const skillMd = join(root, SKILL_FILE);
  try {
    files[SKILL_FILE] = readFileSync(skillMd, "utf8");
  } catch {
    throw new ManifestError(`Skill folder ${dir} has no ${SKILL_FILE}.`);
  }
  for (const sub of SKILL_DIRS) {
    const base = join(root, sub);
    let isDir = false;
    try {
      isDir = statSync(base).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) continue;
    const walk = (current: string): void => {
      for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          files[relative(root, full).split("\\").join("/")] = readFileSync(full, "utf8");
        }
      }
    };
    walk(base);
  }
  return { name: basename(root), files };
}

/** Push a skill folder; without `scope` the server files it in the caller's personal scope. */
export async function pushSkill(
  client: AgentOSClient,
  dir: string,
  scope?: Scope,
): Promise<PushSkillResult> {
  const bundle = readSkillFolder(dir);
  try {
    return await client.request<PushSkillResult>(
      "POST",
      "/skills",
      jsonBody(scope ? { ...bundle, scope } : bundle),
    );
  } catch (err) {
    if (err instanceof APIError && err.status === 400) {
      // The server answers a list of validation errors for a bad bundle.
      throw new ManifestError(`Skill ${dir} rejected: ${err.message}`);
    }
    if (err instanceof APIError && err.status === 409) {
      throw new ManifestError(err.message);
    }
    throw err;
  }
}

export async function listSkills(client: AgentOSClient, flags: ScopeFlags = {}): Promise<SkillRecord[]> {
  return client.request<SkillRecord[]>("GET", withScope("/skills", flags));
}

export async function getSkill(
  client: AgentOSClient,
  name: string,
  opts: ScopeFlags & { version?: number; files?: boolean } = {},
): Promise<SkillDetail> {
  const params = scopeParams(opts);
  if (opts.version !== undefined) params.set("version", String(opts.version));
  if (opts.files) params.set("files", "true");
  const query = params.toString();
  return client.request<SkillDetail>(
    "GET",
    `/skills/${encodeURIComponent(name)}${query ? `?${query}` : ""}`,
  );
}

export async function deleteSkill(
  client: AgentOSClient,
  name: string,
  flags: ScopeFlags = {},
): Promise<void> {
  await client.request<void>("DELETE", withScope(`/skills/${encodeURIComponent(name)}`, flags));
}

/**
 * Push every `skills: [{path}]` entry to the applier's personal scope and
 * rewrite it to `{name, scope, version}` so the manifest can be compiled.
 * Paths resolve relative to `baseDir`. Returns a new manifest and the push
 * results (for reporting); the input is not mutated.
 */
export async function pushManifestSkillPaths(
  client: AgentOSClient,
  spec: AgentManifest,
  baseDir: string,
): Promise<{ spec: AgentManifest; pushed: PushSkillResult[] }> {
  if (!spec.skills?.some((ref) => typeof ref !== "string" && ref.path)) {
    return { spec, pushed: [] };
  }
  const pushed: PushSkillResult[] = [];
  const skills: Array<string | SkillRef> = [];
  for (const ref of spec.skills) {
    if (typeof ref === "string" || !ref.path) {
      skills.push(ref);
      continue;
    }
    const result = await pushSkill(client, resolve(baseDir, ref.path));
    pushed.push(result);
    skills.push({ name: result.name, scope: result.scope, version: result.version });
  }
  return { spec: { ...spec, skills }, pushed };
}
