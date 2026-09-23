/**
 * Agent manifest v2 — read a manifest (a file, or a folder's `agent.yaml`),
 * build the bundle the server applies (the manifest, the files it references,
 * and where it came from in git), and send it to `POST /manifests:apply` or
 * `POST /manifests:diff`.
 *
 * The server validates, compiles, versions and classifies changes. The CLI
 * checks only what it must before it pushes local skill folders, and ships
 * file contents, never paths the server would read.
 */
import type { AgentOSClient } from "@worksofadam/agentos-sdk";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import { parse } from "yaml";
import { AGENT_MANIFEST_SCHEMA } from "./agent-manifest-schema.js";
import type { Finding } from "./agent-runtime.js";

export const API_VERSION = "ixora/v2";
/** The manifest a folder argument stands for. */
export const MANIFEST_FILE = "agent.yaml";

export interface SkillRef {
  name?: string;
  version?: number;
  path?: string;
}

export interface ManifestTools {
  profile?: string;
  toolsets?: string[];
  ibmi?: Record<string, Record<string, unknown>>;
  ibmi_files?: string[];
}

export interface AgentManifest {
  apiVersion?: string;
  kind?: string;
  id?: string;
  name?: string;
  description?: string;
  instructions?: string | { file: string };
  model?: string;
  profiles?: Record<string, unknown>;
  tools?: ManifestTools;
  skills?: Array<string | SkillRef>;
  knowledge?: string;
  learning?: boolean;
  options?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Where the manifest came from, recorded with the version it creates. */
export interface ManifestSource {
  ref: string | null;
  commit: string | null;
  dirty: boolean;
}

/** The body of `POST /manifests:apply` and `POST /manifests:diff`. */
export interface ManifestBundle {
  manifest: AgentManifest;
  files: Record<string, string>;
  source: ManifestSource;
  expected_version?: number;
}

export type ChangeClass = "content" | "surface" | "authority";

export interface ManifestChange {
  class: ChangeClass;
  summary: string;
}

/** A static check of a slot's tool statements against its `requires` (warn only); `tool` is null for a slot-wide note. */
export interface ToolCheck {
  tool: string | null;
  slot: string;
  level: "warning" | "note";
  message: string;
}

export interface ApplyResponse {
  agent_id: string;
  action: "created" | "updated" | "unchanged";
  version: number | null;
  previous_version: number | null;
  label: string | null;
  previous_label: string | null;
  changes: ManifestChange[];
  warnings: string[];
  unbound: string[];
  bind_command: string | null;
  findings: Finding[];
  checks: ToolCheck[];
}

/** A `skills: [{path}]` folder: pushed by apply, named (never pushed) by diff. */
export interface LocalSkill {
  /** Folder path relative to the manifest (normalized, as the manifest now names it). */
  path: string;
  /** Absolute folder path. */
  dir: string;
  /** The name the store will file it under: SKILL.md frontmatter `name`, else the folder name. */
  name: string;
}

export interface LoadedManifest {
  /** Absolute path of the manifest file. */
  file: string;
  /** Its folder: every reference resolves against it. */
  baseDir: string;
  /** The manifest, with every file reference normalized to its bundle key. */
  manifest: AgentManifest;
  /** Referenced files keyed by normalized relative path. */
  files: Record<string, string>;
  skills: LocalSkill[];
}

// ---------------------------------------------------------------------------
// Schema-driven key sets (vendored from the server's JSON Schema)
// ---------------------------------------------------------------------------

interface SchemaNode {
  $ref?: string;
  anyOf?: SchemaNode[];
  items?: SchemaNode;
  properties?: Record<string, SchemaNode>;
  required?: string[];
  $defs?: Record<string, SchemaNode>;
}

const schema = AGENT_MANIFEST_SCHEMA as unknown as SchemaNode;

function findRef(node: SchemaNode | undefined): string | undefined {
  if (!node) return undefined;
  if (node.$ref) return node.$ref;
  for (const child of [...(node.anyOf ?? []), node.items]) {
    const ref = findRef(child);
    if (ref) return ref;
  }
  return undefined;
}

/** Keys of the model a manifest property points at (through `anyOf`, `items`, `$ref`). */
function modelKeys(property: string): ReadonlySet<string> {
  const ref = findRef(schema.properties?.[property]);
  const model = ref ? schema.$defs?.[ref.replace("#/$defs/", "")] : undefined;
  return new Set(Object.keys(model?.properties ?? {}));
}

export const MANIFEST_KEYS: ReadonlySet<string> = new Set(Object.keys(schema.properties ?? {}));
export const TOOLS_KEYS = modelKeys("tools");
export const SKILL_REF_KEYS = modelKeys("skills");
const REQUIRED_KEYS = schema.required ?? [];

// ---------------------------------------------------------------------------
// Parse & validate (client-side; the server re-validates with `extra: forbid`)
// ---------------------------------------------------------------------------

export class ManifestError extends Error {}

function isMapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** YAML text → manifest mapping. */
export function parseManifestYaml(raw: string, source: string): AgentManifest {
  let parsed: unknown;
  try {
    parsed = parse(raw);
  } catch {
    throw new ManifestError(`Invalid YAML in ${source}.`);
  }
  if (!isMapping(parsed)) {
    throw new ManifestError(`Manifest ${source} must be a YAML mapping.`);
  }
  return parsed as AgentManifest;
}

function unknownKeys(value: Record<string, unknown>, known: ReadonlySet<string>): string[] {
  return Object.keys(value).filter((key) => !known.has(key));
}

/**
 * The structural checks the CLI needs before it touches the store: known keys,
 * required fields, and the shapes of the references it resolves. Everything
 * else (profiles, tool definitions, slot rules) is the server's to judge.
 */
export function validateManifest(spec: AgentManifest): void {
  const unknown = unknownKeys(spec, MANIFEST_KEYS);
  if (unknown.length > 0) {
    throw new ManifestError(
      `Unknown field(s) in manifest: ${unknown.join(", ")}. Valid keys: ${[...MANIFEST_KEYS].join(", ")}.`,
    );
  }
  const missing = REQUIRED_KEYS.filter((key) => spec[key] === undefined || spec[key] === null || spec[key] === "");
  if (missing.length > 0) {
    throw new ManifestError(`Missing required field(s) in manifest: ${missing.join(", ")}.`);
  }
  if (spec.apiVersion !== undefined && spec.apiVersion !== API_VERSION) {
    throw new ManifestError(
      `Unsupported apiVersion '${spec.apiVersion}'. Only '${API_VERSION}' is supported.`,
    );
  }
  if (spec.kind !== "Agent") {
    throw new ManifestError(`Unsupported kind '${spec.kind}'. Only 'Agent' is supported.`);
  }
  if (spec.instructions !== undefined && typeof spec.instructions !== "string") {
    const ref = spec.instructions as unknown;
    if (!isMapping(ref) || typeof ref.file !== "string" || Object.keys(ref).length !== 1) {
      throw new ManifestError("`instructions` must be a string or {file: <path>}.");
    }
  }
  if (spec.tools !== undefined) {
    if (!isMapping(spec.tools)) {
      throw new ManifestError("`tools` must be a mapping.");
    }
    const bad = unknownKeys(spec.tools, TOOLS_KEYS);
    if (bad.length > 0) {
      throw new ManifestError(
        `Unknown field(s) in tools: ${bad.join(", ")}. Valid keys: ${[...TOOLS_KEYS].join(", ")}.`,
      );
    }
    if (spec.tools.ibmi !== undefined && !isMapping(spec.tools.ibmi)) {
      throw new ManifestError("`tools.ibmi` must be a mapping keyed by tool name.");
    }
    const files = spec.tools.ibmi_files as unknown;
    if (files !== undefined && !(Array.isArray(files) && files.every((f) => typeof f === "string"))) {
      throw new ManifestError("`tools.ibmi_files` must be a list of paths.");
    }
  }
  if (spec.skills !== undefined) {
    if (!Array.isArray(spec.skills)) {
      throw new ManifestError("`skills` must be a list of names or {name, version} / {path}.");
    }
    for (const ref of spec.skills as unknown[]) {
      if (typeof ref === "string") continue;
      if (!isMapping(ref)) {
        throw new ManifestError("Each skills entry must be a name or a mapping.");
      }
      const bad = unknownKeys(ref, SKILL_REF_KEYS);
      if (bad.length > 0) {
        throw new ManifestError(
          `Unknown field(s) in skills entry: ${bad.join(", ")}. Valid keys: ${[...SKILL_REF_KEYS].join(", ")}.`,
        );
      }
      if (Boolean(ref.name) === Boolean(ref.path)) {
        throw new ManifestError("A skills entry needs exactly one of name or path.");
      }
      if (ref.path !== undefined && typeof ref.path !== "string") {
        throw new ManifestError("A skills entry's path must be a string.");
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Load: the manifest plus the files it references
// ---------------------------------------------------------------------------

/** `<file>` as given, or `<dir>/agent.yaml`, as an absolute path. */
export function resolveManifestPath(pathArg: string): string {
  let isDir: boolean;
  try {
    isDir = statSync(pathArg).isDirectory();
  } catch {
    throw new ManifestError(`Manifest not found: ${pathArg}`);
  }
  const file = isDir ? join(pathArg, MANIFEST_FILE) : pathArg;
  if (isDir) {
    try {
      statSync(file);
    } catch {
      throw new ManifestError(`No ${MANIFEST_FILE} in ${pathArg}.`);
    }
  }
  return resolve(file);
}

/**
 * A manifest reference as its bundle key: POSIX, normalized, relative, and
 * inside the manifest's folder. The server resolves references against these
 * keys, so an escape (`..`, an absolute path) is refused here.
 */
export function bundlePath(ref: string, field: string): string {
  const normalized = posix.normalize(ref.replaceAll("\\", "/"));
  if (
    posix.isAbsolute(normalized) ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    throw new ManifestError(`${field} must be a relative path inside the manifest's folder: ${ref}`);
  }
  return normalized;
}

function readText(path: string, what: string): string {
  try {
    if (!statSync(path).isFile()) throw new ManifestError(`${what} is not a file: ${path}`);
    return readFileSync(path, "utf8");
  } catch (err) {
    if (err instanceof ManifestError) throw err;
    throw new ManifestError(`${what} not found: ${path}`);
  }
}

/** SKILL.md frontmatter `name`, else the folder name — the store's own rule. */
function localSkill(baseDir: string, path: string): LocalSkill {
  const dir = join(baseDir, path);
  const text = readText(join(dir, "SKILL.md"), `SKILL.md of skills path ${path}`);
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  let name: unknown;
  try {
    name = frontmatter ? (parse(frontmatter) as Record<string, unknown> | null)?.name : undefined;
  } catch {
    name = undefined;
  }
  return { path, dir, name: typeof name === "string" && name.trim() ? name.trim() : basename(dir) };
}

/**
 * Read, validate and resolve a manifest: every file it references is read
 * into `files` (keyed as the manifest now names it), and every skill folder
 * is checked, so nothing is pushed or sent for a manifest that cannot apply.
 */
export function loadManifest(pathArg: string): LoadedManifest {
  const file = resolveManifestPath(pathArg);
  const baseDir = dirname(file);
  const manifest = parseManifestYaml(readText(file, "Manifest"), pathArg);
  validateManifest(manifest);

  const files: Record<string, string> = {};
  const include = (ref: string, field: string): string => {
    const key = bundlePath(ref, field);
    files[key] = readText(join(baseDir, key), field);
    return key;
  };

  const out: AgentManifest = { ...manifest };
  if (typeof manifest.instructions === "object") {
    out.instructions = { file: include(manifest.instructions.file, "instructions.file") };
  }
  if (manifest.tools?.ibmi_files?.length) {
    out.tools = {
      ...manifest.tools,
      ibmi_files: manifest.tools.ibmi_files.map((ref) => include(ref, "tools.ibmi_files")),
    };
  }
  const skills: LocalSkill[] = [];
  if (manifest.skills?.some((ref) => typeof ref !== "string" && ref.path)) {
    out.skills = manifest.skills.map((ref) => {
      if (typeof ref === "string" || !ref.path) return ref;
      const skill = localSkill(baseDir, bundlePath(ref.path, "skills path"));
      skills.push(skill);
      return { path: skill.path };
    });
  }
  return { file, baseDir, manifest: out, files, skills };
}

/**
 * The manifest `diff` sends: each `{path}` skill becomes `{name}`, so the
 * server compares against the latest version the store already holds.
 */
export function withSkillNames(loaded: LoadedManifest): AgentManifest {
  if (loaded.skills.length === 0) return loaded.manifest;
  const names = new Map(loaded.skills.map((skill) => [skill.path, skill.name]));
  return {
    ...loaded.manifest,
    skills: loaded.manifest.skills?.map((ref) =>
      typeof ref !== "string" && ref.path ? { name: names.get(ref.path) } : ref,
    ),
  };
}

// ---------------------------------------------------------------------------
// Git source
// ---------------------------------------------------------------------------

export interface GitSource {
  source: ManifestSource;
  /** How the CLI names that source: a tag, `branch@commit`, or a bare commit; null outside git. */
  display: string | null;
}

function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * The tag at HEAD (else the branch), the short commit, and whether any of
 * `paths` (relative to `baseDir`) differs from it. Outside a repository every
 * field is empty and `dirty` is false.
 */
export function readGitSource(baseDir: string, paths: string[]): GitSource {
  const commit = git(baseDir, ["rev-parse", "--short", "HEAD"]);
  if (!commit) return { source: { ref: null, commit: null, dirty: false }, display: null };
  const tag = git(baseDir, ["describe", "--tags", "--exact-match"]);
  const branch = tag ? null : git(baseDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const ref = tag || (branch && branch !== "HEAD" ? branch : null);
  const dirty = Boolean(git(baseDir, ["status", "--porcelain", "--", ...paths]));
  const display = tag ? tag : ref ? `${ref}@${commit}` : commit;
  return { source: { ref, commit, dirty }, display };
}

/** Everything the bundle holds, as paths relative to the manifest's folder. */
export function bundlePaths(loaded: LoadedManifest): string[] {
  return [
    basename(loaded.file),
    ...Object.keys(loaded.files),
    ...loaded.skills.map((skill) => skill.path),
  ];
}

// ---------------------------------------------------------------------------
// Server calls
// ---------------------------------------------------------------------------

export function jsonBody(body: unknown): { body: BodyInit; headers: Record<string, string> } {
  // Raw object — the SDK's request() stringifies the body itself (passing a
  // string double-encodes → server 422).
  return {
    body: body as unknown as BodyInit,
    headers: { "Content-Type": "application/json" },
  };
}

/** `POST /manifests:apply` writes a version when the definition changed; `:diff` never writes. */
export async function submitBundle(
  client: AgentOSClient,
  bundle: ManifestBundle,
  mode: "apply" | "diff",
): Promise<ApplyResponse> {
  return client.request<ApplyResponse>("POST", `/manifests:${mode}`, jsonBody(bundle));
}

// ---------------------------------------------------------------------------
// Scaffold
// ---------------------------------------------------------------------------

export const SCHEMA_URL =
  "https://raw.githubusercontent.com/ibmi-agi/ixora/main/docs/schemas/agent-manifest.v2.schema.json";

export function scaffoldManifest(opts: { id?: string; name?: string } = {}): string {
  const name = opts.name ?? "My IBM i Agent";
  const id = opts.id ?? slugify(name);
  return `# yaml-language-server: $schema=${SCHEMA_URL}
apiVersion: ${API_VERSION}
kind: Agent
id: ${id}
name: ${name}
description: What this agent is for.
instructions: |
  You report on IBM i system health. Use the tools; never guess numbers.
# model: anthropic:claude-sonnet-4-6  # a preference, used only if the instance catalog has it
# profiles:                           # slots to bind; none means one slot, "default"
#   inspect:
#     description: Read system status
#     requires:                       # the authority the slot's user profile needs
#       objects: [{ object: MYLIB/MYFILE, type: "*FILE", authority: "*USE" }]
tools:
  ibmi:
    system_status:
      description: Overall system status (CPU, storage, jobs).
      statement: |
        SELECT * FROM QSYS2.SYSTEM_STATUS_INFO
      security: { readOnly: true }
  # ibmi_files: [tools/jobs.yaml]     # tool files next to this manifest
# skills: [ibmi]                      # platform skills: ixora agents skills list
`;
}

/**
 * agno's strict component-id mint (`generate_component_id_from_name`):
 * lowercase, non-alphanumerics fold to one hyphen, edges stripped.
 */
export function slugify(name: string): string {
  let slug = "";
  for (const ch of name.trim()) {
    slug += /[\p{L}\p{N}]/u.test(ch) ? ch.toLowerCase() : "-";
  }
  while (slug.includes("--")) slug = slug.replace("--", "-");
  slug = slug.replace(/^-+|-+$/g, "");
  return slug || "component";
}
