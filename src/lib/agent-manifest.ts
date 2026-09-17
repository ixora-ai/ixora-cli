/**
 * Agent manifest v1 — parse, validate, resolve local files, compile on the
 * server, write through agno's native /components routes.
 *
 * The manifest is an input format: `POST /components:compile` turns it into
 * the exact `ComponentCreate` body agno stores, and every write below goes
 * through agno's own routes (identity, ownership, compare-and-set guards are
 * theirs). Tracking: ibmi-agi/ixora#275.
 */
import { APIError, type AgentOSClient } from "@worksofadam/agentos-sdk";
import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";
import { AGENT_MANIFEST_SCHEMA } from "./agent-manifest-schema.js";

export const API_VERSION = "ixora/v1";
export const STAGES = ["published", "draft"] as const;
export type Stage = (typeof STAGES)[number];

export interface SkillRef {
  name?: string;
  version?: number;
  path?: string;
}

export interface ManifestTools {
  toolsets?: string[];
  ibmi?: Record<string, Record<string, unknown>>;
  ibmi_files?: string[];
}

export interface AgentManifest {
  apiVersion?: string;
  kind?: string;
  id?: string | null;
  name?: string;
  description?: string;
  model?: string;
  instructions?: string | { file: string };
  tools?: ManifestTools;
  skills?: Array<string | SkillRef>;
  knowledge?: string | null;
  learning?: boolean | string;
  db?: string | null;
  stage?: Stage;
  options?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Exactly agno's `ComponentCreate` body, as `POST /components:compile` returns it. */
export interface CompiledComponent {
  component_id: string | null;
  component_type: "agent";
  name: string;
  description: string | null;
  metadata: Record<string, unknown> | null;
  config: Record<string, unknown>;
  stage: string;
}

export interface CompileResponse {
  component: CompiledComponent;
  warnings: string[];
  resolved: {
    model: string | null;
    toolsets: string[];
    ibmi_tools: number;
    skills: Array<{ id: string; name: string; version: number }>;
  };
}

export interface ApplyResult {
  component_id: string;
  stage: string;
  version: number | null;
  action: "created" | "updated" | "unchanged";
  warnings: string[];
  resolved: CompileResponse["resolved"];
}

// ---------------------------------------------------------------------------
// Schema-driven key sets (vendored from the server's JSON Schema)
// ---------------------------------------------------------------------------

type Props = Record<string, unknown>;
const schema = AGENT_MANIFEST_SCHEMA as unknown as {
  properties: Props;
  $defs: Record<string, { properties: Props }>;
};

export const MANIFEST_KEYS: ReadonlySet<string> = new Set(
  Object.keys(schema.properties),
);
export const TOOLS_KEYS: ReadonlySet<string> = new Set(
  Object.keys(schema.$defs.ManifestTools.properties),
);
export const SKILL_REF_KEYS: ReadonlySet<string> = new Set(
  Object.keys(schema.$defs.SkillRef.properties),
);
export const MANIFEST_KEYS_HINT = [...MANIFEST_KEYS].join(", ");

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
  if (parsed === null || parsed === undefined) return {};
  if (!isMapping(parsed)) {
    throw new ManifestError(`Manifest ${source} must be a YAML mapping.`);
  }
  return parsed as AgentManifest;
}

/** Read + parse a manifest file. */
export function readManifestFile(filePath: string): AgentManifest {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    throw new ManifestError(`Cannot read manifest file: ${filePath}`);
  }
  return parseManifestYaml(raw, filePath);
}

/**
 * Structural validation the server would also reject (unknown keys, enums,
 * the `provider:id` model shape, skill reference shapes). Throws
 * `ManifestError` with the same wording the server uses where possible.
 */
export function validateManifest(
  spec: AgentManifest,
  opts: { requireIdOrName?: boolean } = {},
): void {
  const unknown = Object.keys(spec).filter((k) => !MANIFEST_KEYS.has(k));
  if (unknown.length > 0) {
    throw new ManifestError(
      `Unknown field(s) in manifest: ${unknown.join(", ")}. Valid keys: ${MANIFEST_KEYS_HINT}.`,
    );
  }
  if (spec.apiVersion !== undefined && spec.apiVersion !== API_VERSION) {
    throw new ManifestError(
      `Unsupported apiVersion '${spec.apiVersion}'. Only '${API_VERSION}' is supported.`,
    );
  }
  if (spec.kind !== undefined && spec.kind !== "Agent") {
    throw new ManifestError(`Unsupported kind '${spec.kind}'. Only 'Agent' is supported.`);
  }
  if (spec.stage !== undefined && !STAGES.includes(spec.stage)) {
    throw new ManifestError(`Invalid stage '${spec.stage}'. Use published or draft.`);
  }
  if (spec.model !== undefined) {
    const m = String(spec.model);
    const idx = m.indexOf(":");
    const provider = idx >= 0 ? m.slice(0, idx).trim() : "";
    const id = idx >= 0 ? m.slice(idx + 1).trim() : "";
    if (!provider || !id) {
      throw new ManifestError(
        `Invalid model '${spec.model}'. Use 'provider:id', e.g. anthropic:claude-sonnet-4-6.`,
      );
    }
  }
  if (spec.tools !== undefined) {
    if (!isMapping(spec.tools)) {
      throw new ManifestError("`tools` must be a mapping (toolsets, ibmi, ibmi_files).");
    }
    const bad = Object.keys(spec.tools).filter((k) => !TOOLS_KEYS.has(k));
    if (bad.length > 0) {
      throw new ManifestError(
        `Unknown field(s) in tools: ${bad.join(", ")}. Valid keys: ${[...TOOLS_KEYS].join(", ")}.`,
      );
    }
    if (spec.tools.ibmi !== undefined && !isMapping(spec.tools.ibmi)) {
      throw new ManifestError("`tools.ibmi` must be a mapping keyed by tool name.");
    }
  }
  if (spec.instructions !== undefined && typeof spec.instructions !== "string") {
    if (!isMapping(spec.instructions) || typeof spec.instructions.file !== "string") {
      throw new ManifestError("`instructions` must be a string or {file: <path>}.");
    }
  }
  if (spec.skills !== undefined) {
    if (!Array.isArray(spec.skills)) {
      throw new ManifestError("`skills` must be a list of names or {name, version} / {path}.");
    }
    for (const ref of spec.skills) {
      if (typeof ref === "string") continue;
      if (!isMapping(ref)) {
        throw new ManifestError("Each skills entry must be a name or a mapping.");
      }
      const bad = Object.keys(ref).filter((k) => !SKILL_REF_KEYS.has(k));
      if (bad.length > 0) {
        throw new ManifestError(
          `Unknown field(s) in skills entry: ${bad.join(", ")}. Valid keys: ${[...SKILL_REF_KEYS].join(", ")}.`,
        );
      }
      if (Boolean(ref.name) === Boolean(ref.path)) {
        throw new ManifestError("A skills entry needs exactly one of name or path.");
      }
    }
  }
  if (spec.knowledge !== undefined && spec.knowledge !== null && String(spec.knowledge).trim() === "") {
    throw new ManifestError(
      "Invalid knowledge. Provide a knowledge base name. Run `ixora knowledge bases` to see available names.",
    );
  }
  if (opts.requireIdOrName) {
    const hasId = typeof spec.id === "string" && spec.id.trim() !== "";
    const hasName = typeof spec.name === "string" && spec.name.trim() !== "";
    if (!hasId && !hasName) {
      throw new ManifestError("Provide a manifest via -f <file>, stdin, or flags (--name, --model, ...).");
    }
  }
}

// ---------------------------------------------------------------------------
// Resolve client-side forms: {file}, ibmi_files, skills {path}
// ---------------------------------------------------------------------------

function readTextFile(path: string, what: string): string {
  try {
    if (!statSync(path).isFile()) {
      throw new ManifestError(`${what} path is not a file: ${path}`);
    }
  } catch (err) {
    if (err instanceof ManifestError) throw err;
    throw new ManifestError(`${what} path not found: ${path}`);
  }
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new ManifestError(`Cannot read ${what} file: ${path}`);
  }
}

/** Read one sql-tools-config file and return its `tools:` mapping. */
export function readIbmiToolsFile(path: string): Record<string, Record<string, unknown>> {
  const raw = readTextFile(path, "--ibmi-tools");
  let parsed: unknown;
  try {
    parsed = parse(raw);
  } catch {
    throw new ManifestError(`Invalid YAML in --ibmi-tools file ${path}.`);
  }
  if (!isMapping(parsed)) {
    throw new ManifestError(`--ibmi-tools file ${path} must be a YAML mapping.`);
  }
  // A whole sql-tools-config file carries `tools:` (and maybe `sources:`);
  // a bare mapping of tool definitions is accepted as the tools block itself.
  const tools = "tools" in parsed ? parsed.tools : parsed;
  if (!isMapping(tools)) {
    throw new ManifestError(`--ibmi-tools file ${path}: 'tools' must be a mapping.`);
  }
  return tools as Record<string, Record<string, unknown>>;
}

/**
 * Replace every client-side form with its contents so the manifest can be
 * shipped to `POST /components:compile` verbatim. Paths are relative to
 * `baseDir` (the manifest's folder; cwd for stdin/flags). Returns a new
 * object; the input is not mutated.
 */
export function resolveManifestFiles(
  spec: AgentManifest,
  baseDir: string,
): AgentManifest {
  const out: AgentManifest = { ...spec };
  if (isMapping(spec.instructions)) {
    out.instructions = readTextFile(
      resolve(baseDir, spec.instructions.file),
      "instructions",
    );
  }
  if (spec.tools && (spec.tools.ibmi_files?.length ?? 0) > 0) {
    const tools: ManifestTools = { ...spec.tools };
    const merged: Record<string, Record<string, unknown>> = { ...(spec.tools.ibmi ?? {}) };
    for (const file of spec.tools.ibmi_files ?? []) {
      const block = readIbmiToolsFile(resolve(baseDir, file));
      for (const [name, def] of Object.entries(block)) {
        if (name in merged) {
          throw new ManifestError(`Tool '${name}' is defined twice (tools.ibmi and ${file}).`);
        }
        merged[name] = def;
      }
    }
    tools.ibmi = merged;
    delete tools.ibmi_files;
    out.tools = tools;
  }
  if (spec.skills?.some((ref) => typeof ref !== "string" && ref.path)) {
    // A {path} entry is pushed to the store right before compiling (see
    // agent-skills.ts); make it absolute here so it survives a cwd change.
    out.skills = spec.skills.map((ref) =>
      typeof ref !== "string" && ref.path ? { ...ref, path: resolve(baseDir, ref.path) } : ref,
    );
  }
  return out;
}

/** The folder a manifest's relative paths resolve against. */
export function manifestBaseDir(filePath: string | undefined): string {
  return filePath && filePath !== "-" ? dirname(resolve(filePath)) : process.cwd();
}

// ---------------------------------------------------------------------------
// Ids
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Server calls
// ---------------------------------------------------------------------------

function jsonBody(body: unknown): { body: BodyInit; headers: Record<string, string> } {
  // Raw object — the SDK's request() stringifies the body itself (passing a
  // string double-encodes → server 422).
  return {
    body: body as unknown as BodyInit,
    headers: { "Content-Type": "application/json" },
  };
}

export async function compileManifest(
  client: AgentOSClient,
  manifest: AgentManifest,
  base?: Record<string, unknown>,
): Promise<CompileResponse> {
  return client.request<CompileResponse>(
    "POST",
    "/components:compile",
    jsonBody(base === undefined ? { manifest } : { manifest, base }),
  );
}

interface CurrentConfig {
  component_id: string;
  version: number;
  stage: string;
  config: Record<string, unknown>;
}

async function getCurrentConfig(
  client: AgentOSClient,
  id: string,
): Promise<CurrentConfig | null> {
  try {
    return await client.request<CurrentConfig>(
      "GET",
      `/components/${encodeURIComponent(id)}/configs/current`,
    );
  } catch (err) {
    if (err instanceof APIError && err.status === 404) return null;
    throw err;
  }
}

async function isArchived(client: AgentOSClient, id: string): Promise<boolean> {
  try {
    const row = await client.request<{ deleted_at?: number | null }>(
      "GET",
      `/components/${encodeURIComponent(id)}?include_deleted=true`,
    );
    return row.deleted_at != null;
  } catch {
    return false;
  }
}

export class ConflictError extends Error {
  constructor(
    readonly componentId: string,
    message: string,
  ) {
    super(message);
  }
}

export class AlreadyExistsError extends Error {
  constructor(
    readonly componentId: string,
    readonly archived: boolean,
  ) {
    super(
      archived
        ? `Agent '${componentId}' is archived. Restore it with \`ixora components restore ${componentId}\`.`
        : `Agent '${componentId}' already exists. Use \`ixora agents apply\` or \`ixora agents update\`.`,
    );
  }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isMapping(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function summarize(
  compiled: CompileResponse,
  id: string,
  stage: string,
  version: number | null,
  action: ApplyResult["action"],
): ApplyResult {
  return {
    component_id: id,
    stage,
    version,
    action,
    warnings: compiled.warnings,
    resolved: compiled.resolved,
  };
}

/** `create`: `POST /components` with the compiled body; agno mints the id when absent. */
export async function createComponent(
  client: AgentOSClient,
  compiled: CompileResponse,
): Promise<ApplyResult> {
  const { component } = compiled;
  try {
    const row = await client.request<{ component_id: string; current_version: number | null }>(
      "POST",
      "/components",
      jsonBody(component),
    );
    return summarize(compiled, row.component_id, component.stage, row.current_version, "created");
  } catch (err) {
    // agno 3.0 answers a taken id with 400 "not available" (409 for a
    // conflicting archived row); both mean "exists".
    if (
      err instanceof APIError &&
      component.component_id &&
      (err.status === 409 || (err.status === 400 && /not available/i.test(err.message)))
    ) {
      throw new AlreadyExistsError(
        component.component_id,
        await isArchived(client, component.component_id),
      );
    }
    throw err;
  }
}

/**
 * A guarded new config version. `guard.latest_version` is the version the
 * caller read; agno answers 409 when someone else wrote first.
 */
async function writeVersion(
  client: AgentOSClient,
  compiled: CompileResponse,
  id: string,
  current: CurrentConfig,
): Promise<ApplyResult> {
  const { component } = compiled;
  try {
    const row = await client.request<{ version: number }>(
      "POST",
      `/components/${encodeURIComponent(id)}/configs`,
      jsonBody({
        config: component.config,
        stage: component.stage,
        guard: { latest_version: current.version },
      }),
    );
    return summarize(compiled, id, component.stage, row.version, "updated");
  } catch (err) {
    if (err instanceof APIError && err.status === 409) {
      throw new ConflictError(
        id,
        `Agent '${id}' changed while applying (expected latest version ${current.version}). Re-run to apply on top of the newer version.`,
      );
    }
    throw err;
  }
}

/**
 * `apply`: upsert. Absent → create; present → a new version only when the
 * compiled config bytes or the stage differ from the current version.
 */
export async function applyComponent(
  client: AgentOSClient,
  compiled: CompileResponse,
): Promise<ApplyResult> {
  const id = compiled.component.component_id;
  if (!id) throw new ManifestError("apply needs an id; pass `id:` in the manifest or --id.");
  const current = await getCurrentConfig(client, id);
  if (current === null) {
    if (await isArchived(client, id)) throw new AlreadyExistsError(id, true);
    return createComponent(client, compiled);
  }
  if (
    stableJson(current.config) === stableJson(compiled.component.config) &&
    current.stage === compiled.component.stage
  ) {
    return summarize(compiled, id, current.stage, current.version, "unchanged");
  }
  return writeVersion(client, compiled, id, current);
}

/** `update`: sparse merge — compile with `base` = the current config, then a guarded write. */
export async function updateComponent(
  client: AgentOSClient,
  id: string,
  manifest: AgentManifest,
): Promise<ApplyResult> {
  const current = await getCurrentConfig(client, id);
  if (current === null) {
    if (await isArchived(client, id)) throw new AlreadyExistsError(id, true);
    throw new APIError(404, `Agent '${id}' not found`);
  }
  const compiled = await compileManifest(client, { ...manifest, id }, current.config);
  if (
    stableJson(current.config) === stableJson(compiled.component.config) &&
    current.stage === compiled.component.stage
  ) {
    return summarize(compiled, id, current.stage, current.version, "unchanged");
  }
  return writeVersion(client, compiled, id, current);
}

// ---------------------------------------------------------------------------
// Scaffold
// ---------------------------------------------------------------------------

export const SCHEMA_URL =
  "https://raw.githubusercontent.com/ibmi-agi/ixora/main/docs/schemas/agent-manifest.v1.schema.json";

export function scaffoldManifest(opts: { id?: string; name?: string } = {}): string {
  const name = opts.name ?? "My IBM i Agent";
  const id = opts.id ?? slugify(name);
  return `# yaml-language-server: $schema=${SCHEMA_URL}
apiVersion: ${API_VERSION}
kind: Agent
id: ${id}
name: ${name}
description: What this agent is for.
model: anthropic:claude-sonnet-4-6
instructions: |
  You are an IBM i operations assistant. Prefer named SQL tools; validate
  before you execute.
tools:
  toolsets: [daily_health]            # ixora agents toolsets list
  # ibmi:                             # custom Db2-for-i SQL tools (a sql-tools-config tools block)
  #   long_running_sql:
  #     source: default
  #     description: SQL running longer than :seconds seconds
  #     statement: |
  #       SELECT JOB_NAME FROM TABLE(QSYS2.ACTIVE_JOB_INFO()) x
  #       WHERE V_ELAPSED_TIME > :seconds FETCH FIRST :limit ROWS ONLY
  #     parameters:
  #       - { name: seconds, type: integer, default: 5,  min: 1 }
  #       - { name: limit,   type: integer, default: 25, min: 1, max: 200 }
  #     security: { readOnly: true }
  # ibmi_files: [./tools/jobs.yaml]   # merged into ibmi before compiling
# skills: [ibmi]                      # platform skills: ixora agents skills list
# knowledge: "User Documents"         # ixora knowledge bases
# learning: true                      # shared learning machine
stage: published
options:                              # raw agno Agent fields, agno's own names
  num_history_runs: 3
  markdown: true
metadata: {}
`;
}
