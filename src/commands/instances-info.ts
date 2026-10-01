import type { AgentOSClient } from "@worksofadam/agentos-sdk";
import chalk from "chalk";
import type { Command } from "commander";
import { formatUptime, uptimeSeconds } from "../agentos/health.js";
import type { ModelProvider } from "../agentos/model-providers.js";
import { listServiceAccounts } from "../agentos/service-accounts.js";
import type { Connection } from "../lib/agent-runtime.js";
import { authHeaders, clientForContext, credentialOverride } from "../lib/agentos-client.js";
import type { ResolvedAgentOSContext } from "../lib/agentos-context.js";
import {
  describeError,
  isNotFoundError,
  isTimeoutError,
  type ErrorContext,
} from "../lib/agentos-errors.js";
import {
  getJsonFields,
  getOutputFormat,
  isWideOutput,
  printJson,
  selectFields,
  writeTable,
  type TableSpec,
} from "../lib/agentos-output.js";
import { canPick, needArgument } from "../lib/agentos-pick.js";
import { ResolverError, resolveAgentOSTarget } from "../lib/agentos-resolver.js";
import type { CatalogModel } from "../lib/agentos-set-model.js";
import { CLI_NAME, DEFAULT_UI_PORT, SCRIPT_VERSION } from "../lib/constants.js";
import { resolveStackProfile } from "../lib/profile.js";
import { readSystems, type SystemConfig } from "../lib/systems.js";
import { die } from "../lib/ui.js";
import { chooseInstance } from "./instances.js";
import { urlForSystem } from "./system.js";

// `ixora instances info [id]`: one instance at a glance. The instance and its
// health come first; when it answers, every other section is read in parallel,
// and a section that fails (a 403, a route an older server lacks, a timeout)
// becomes a short note instead of failing the command.

/** Per-request timeout unless `--timeout` says otherwise: a glance should not wait a minute. */
const INFO_TIMEOUT_SECONDS = 15;
/** The Mapepire port, left off a connection's host. */
const DEFAULT_IBMI_PORT = 8076;

type Failed = { error: string };
type Section<T> = T | Failed;

export interface Health {
  ok: boolean;
  reachable: boolean;
  status: string | null;
  latency_ms: number | null;
  uptime_seconds: number | null;
  error?: string;
}

/** `GET /info`. */
export interface ServerInfo {
  os_version: string;
  agno_version: string | null;
  auth_mode: string | null;
  mcp: { enabled: boolean; path: string } | null;
}

/** `GET /auth/me`, the fields shown. */
interface Me {
  user_id: string;
  name: string;
  kind: string;
  role: string;
  default_connection: string | null;
}

type ListedModel = CatalogModel & { default: boolean };

interface ModelsSection {
  default: string | null;
  default_source: string | null;
  catalog: Array<{ model: string; provider_source: string | null; source: string; default: boolean }>;
}

export interface InstanceInfo {
  instance: {
    id: string;
    name: string;
    kind: SystemConfig["kind"];
    url: string | null;
    mcp_url: string | null;
    ui_url: string | null;
  };
  health: Health;
  server: Section<ServerInfo>;
  cli_version: string;
  signed_in_as: Section<Me>;
  models: Section<ModelsSection>;
  providers: Section<Array<{ name: string; kind: string; source: string; active: boolean }>>;
  users: Section<Array<{ name: string; role: string | null; status: string }>>;
  agents: Section<Array<{ id: string; model: string | null }>>;
  teams: Section<Array<{ id: string; model: string | null }>>;
  workflows: Section<Array<{ id: string }>>;
  connections: Section<
    Array<{ name: string; host: string; port: number; user: string; default: boolean }>
  >;
  toolkits: Section<{ count: number; by_scope: Record<string, number> }>;
  schedules: Section<{ count: number }>;
  service_accounts: Section<{ active: number }>;
}

type RemoteSections = Omit<InstanceInfo, "instance" | "health" | "cli_version">;

function failed(value: unknown): value is Failed {
  return typeof value === "object" && value !== null && !Array.isArray(value) && "error" in value;
}

/**
 * Show one instance: its URLs, health and build, who you are on it, its
 * models, providers, users, agents, teams, workflows, your connections, and a
 * few counts. With no ID: `--instance`, else a choice in a terminal.
 */
export async function cmdInstancesInfo(idArg: string | undefined, cmd: Command): Promise<void> {
  const globals = cmd.optsWithGlobals();
  let id = idArg ?? (typeof globals.instance === "string" ? globals.instance : undefined);
  if (!id) {
    if (!canPick(cmd)) die(needArgument("an instance ID", `${CLI_NAME} instances list`).message);
    id = await chooseInstance<string>("Instance");
  }
  const systems = readSystems();
  const sys = systems.find((s) => s.id === id);
  if (!sys) {
    const known = systems.map((s) => s.id).join(", ") || "(none)";
    die(`Instance '${id}' not found. Configured: ${known}`);
  }

  const timeout = typeof globals.timeout === "number" ? globals.timeout : INFO_TIMEOUT_SECONDS;
  let ctx: ResolvedAgentOSContext | null = null;
  let notRunning: string | null = null;
  try {
    ctx = await resolveAgentOSTarget({
      instance: sys.id,
      key: await credentialOverride(globals),
      timeout,
    });
  } catch (err) {
    if (!(err instanceof ResolverError)) throw err;
    if (err.reason !== "not-running" && err.reason !== "workspace-not-running") die(err.message);
    notRunning = err.message;
  }

  const baseUrl = ctx?.baseUrl ?? (sys.kind === "workspace" ? null : urlForSystem(sys, systems));
  const health: Health = ctx
    ? await probeHealth(ctx.baseUrl, timeout)
    : { ok: false, reachable: false, status: null, latency_ms: null, uptime_seconds: null, error: notRunning ?? "not running" };

  const remote: RemoteSections | null =
    ctx && health.reachable ? await readSections(ctx, timeout) : null;
  const server = remote?.server;
  const mcp = server && !failed(server) ? server.mcp : null;
  const root = baseUrl?.replace(/\/$/, "") ?? null;

  const info: InstanceInfo = {
    instance: {
      id: sys.id,
      name: sys.name,
      kind: sys.kind,
      url: baseUrl,
      // An older server does not say; /mcp is AgentOS's default path.
      mcp_url: root && mcp?.enabled !== false ? `${root}${mcp?.path ?? "/mcp"}` : null,
      ui_url:
        sys.kind === "stack" && resolveStackProfile({}) === "full"
          ? `http://localhost:${DEFAULT_UI_PORT}`
          : null,
    },
    health,
    cli_version: SCRIPT_VERSION,
    ...(remote ?? skippedSections()),
  };

  const format = getOutputFormat(cmd);
  if (format === "table") {
    await renderInfo(info, isWideOutput(cmd), mcp?.enabled === false);
  } else {
    const fields = getJsonFields(cmd);
    printJson(fields ? selectFields(info as unknown as Record<string, unknown>, fields) : info);
  }

  if (!health.reachable) process.exit(2);
  if (!health.ok) process.exit(1);
}

/** `GET /health` with its round trip. Unreachable carries the underlying cause. */
export async function probeHealth(baseUrl: string, timeoutSeconds: number): Promise<Health> {
  const started = Date.now();
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/health`, {
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    });
    const latency = Date.now() - started;
    if (!res.ok) {
      const error = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`;
      return { ok: false, reachable: false, status: null, latency_ms: latency, uptime_seconds: null, error };
    }
    const body = (await res.json().catch(() => ({}))) as { status?: unknown; instantiated_at?: unknown };
    const status = typeof body.status === "string" ? body.status : "unknown";
    return {
      ok: status === "ok",
      reachable: true,
      status,
      latency_ms: latency,
      uptime_seconds:
        typeof body.instantiated_at === "string" ? uptimeSeconds(body.instantiated_at) : null,
    };
  } catch (err) {
    return {
      ok: false,
      reachable: false,
      status: null,
      latency_ms: null,
      uptime_seconds: null,
      error: networkCause(err, timeoutSeconds),
    };
  }
}

/** The innermost cause of a failed fetch: `connect ECONNREFUSED …`, a TLS or DNS error. */
function networkCause(err: unknown, timeoutSeconds: number): string {
  if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
    return `no answer within ${timeoutSeconds} s`;
  }
  let cause: unknown = err;
  while (cause instanceof Error && cause.cause instanceof Error) cause = cause.cause;
  if (cause instanceof Error) {
    const code = (cause as NodeJS.ErrnoException).code;
    return code && !cause.message.includes(code) ? `${cause.message} (${code})` : cause.message;
  }
  return String(err);
}

/** `GET /info`: the server build and whether it serves MCP. It needs a
 * credential outside a dev instance, so it carries the command's bearer. */
export async function readServerInfo(ctx: ResolvedAgentOSContext, timeoutSeconds: number): Promise<ServerInfo> {
  const res = await fetch(`${ctx.baseUrl.replace(/\/$/, "")}/info`, {
    headers: await authHeaders(ctx),
    signal: AbortSignal.timeout(timeoutSeconds * 1000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as Record<string, unknown>;
  const mcp = body.mcp as { enabled?: unknown; path?: unknown } | undefined;
  return {
    os_version: typeof body.os_version === "string" ? body.os_version : "unknown",
    agno_version: typeof body.agno_version === "string" ? body.agno_version : null,
    auth_mode: typeof body.auth_mode === "string" ? body.auth_mode : null,
    mcp: mcp
      ? { enabled: mcp.enabled === true, path: typeof mcp.path === "string" ? mcp.path : "/mcp" }
      : null,
  };
}

/** Every section after health, read in parallel; each settles on its own. */
async function readSections(ctx: ResolvedAgentOSContext, timeoutSeconds: number): Promise<RemoteSections> {
  const client: AgentOSClient = clientForContext(ctx);
  const errorCtx: ErrorContext = { url: ctx.baseUrl, instanceKind: ctx.kind, instanceId: ctx.instanceId };
  const note = (err: unknown, forbidden = "not permitted"): Failed => ({
    error: sectionNote(err, forbidden, timeoutSeconds, errorCtx),
  });
  const section = <T>(load: () => Promise<T>, forbidden?: string): Promise<Section<T>> =>
    load().catch((err: unknown) => note(err, forbidden));
  const modelOf = (m: unknown): string | null =>
    typeof (m as { model?: unknown } | undefined)?.model === "string"
      ? (m as { model: string }).model
      : null;

  const [
    server,
    signedInAs,
    models,
    providers,
    users,
    agents,
    teams,
    workflows,
    connections,
    toolkits,
    schedules,
    serviceAccounts,
  ] = await Promise.all([
    section(() => readServerInfo(ctx, timeoutSeconds)),
    client
      .request<Me>("GET", "/auth/me")
      .then(
        (me): Section<Me> => ({
          user_id: me.user_id,
          name: me.name,
          kind: me.kind,
          role: me.role,
          default_connection: me.default_connection ?? null,
        }),
      )
      // Who you are is the one section whose failure says how to fix it.
      .catch((err: unknown): Failed => ({ error: describeError(err, errorCtx).message })),
    section(() => readModels(client)),
    section(
      async () =>
        (await client.request<ModelProvider[]>("GET", "/model-providers")).map((p) => ({
          name: p.name,
          kind: p.kind,
          source: p.source,
          active: p.active,
        })),
      "admin only",
    ),
    section(
      async () =>
        (
          await client.request<Array<{ name: string; role: string | null; status: string }>>(
            "GET",
            "/auth/users",
          )
        ).map((u) => ({ name: u.name, role: u.role, status: u.status })),
      "admin only",
    ),
    section(async () =>
      (await client.agents.list()).map((a) => ({ id: String(a.id ?? ""), model: modelOf(a.model) })),
    ),
    section(async () =>
      (await client.teams.list()).map((t) => ({ id: String(t.id ?? ""), model: modelOf(t.model) })),
    ),
    section(async () => (await client.workflows.list()).map((w) => ({ id: String(w.id ?? "") }))),
    section(async () =>
      (await client.request<Connection[]>("GET", "/connections")).map((c) => ({
        name: c.name,
        host: c.host,
        port: c.port,
        user: c.user,
        default: c.is_default,
      })),
    ),
    section(async () => {
      const list = await client.request<Array<{ scope?: string }>>("GET", "/toolkits");
      const byScope: Record<string, number> = {};
      for (const t of list) byScope[t.scope ?? "other"] = (byScope[t.scope ?? "other"] ?? 0) + 1;
      return { count: list.length, by_scope: byScope };
    }),
    section(async () => {
      const page = (await client.schedules.list({ limit: 1 })) as unknown as {
        data?: unknown[];
        meta?: { total_count?: number };
      };
      return { count: page.meta?.total_count ?? page.data?.length ?? 0 };
    }),
    section(async () => {
      const now = Date.now() / 1000;
      const accounts = await listServiceAccounts(client, { includeRevoked: false });
      return {
        active: accounts.filter((a) => a.revoked_at === null && (a.expires_at === null || a.expires_at > now))
          .length,
      };
    }),
  ]);

  return {
    server,
    signed_in_as: signedInAs,
    models,
    providers,
    users,
    agents,
    teams,
    workflows,
    connections,
    toolkits,
    schedules,
    service_accounts: serviceAccounts,
  };
}

/** The catalog, and the default with where it comes from (older servers: the catalog's marker). */
async function readModels(client: AgentOSClient): Promise<ModelsSection> {
  const [catalog, current] = await Promise.all([
    client.request<ListedModel[]>("GET", "/models"),
    client
      .request<{ model: string; source: string }>("GET", "/models/default")
      .catch(() => null),
  ]);
  return {
    default: current?.model ?? catalog.find((m) => m.default)?.model ?? null,
    default_source: current?.source ?? null,
    catalog: catalog.map((m) => ({
      model: m.model,
      provider_source: m.provider_source,
      source: m.source,
      default: m.default,
    })),
  };
}

function sectionNote(
  err: unknown,
  forbidden: string,
  timeoutSeconds: number,
  ctx: ErrorContext,
): string {
  const status = (err as { status?: unknown } | null)?.status;
  if (status === 401) return "sign-in required";
  if (status === 403) return forbidden;
  if (isNotFoundError(err)) return "not available on this server";
  if (isTimeoutError(err) || (err instanceof Error && err.name === "TimeoutError")) {
    return `no answer within ${timeoutSeconds} s`;
  }
  return describeError(err, ctx).message.split("\n")[0] ?? "failed";
}

function skippedSections(): RemoteSections {
  const skipped: Failed = { error: "skipped: instance unreachable" };
  return {
    server: skipped,
    signed_in_as: skipped,
    models: skipped,
    providers: skipped,
    users: skipped,
    agents: skipped,
    teams: skipped,
    workflows: skipped,
    connections: skipped,
    toolkits: skipped,
    schedules: skipped,
    service_accounts: skipped,
  };
}

// ── Table output ───────────────────────────────────────────────────────────

function heading(title: string, count?: number): void {
  const suffix = typeof count === "number" ? ` (${count})` : "";
  process.stdout.write(`\n${chalk.bold.cyan(title + suffix)}\n`);
}

/** Aligned `label  value` lines under a heading. */
function pairs(rows: Array<[string, string]>): void {
  const width = Math.max(...rows.map(([label]) => label.length)) + 2;
  for (const [label, value] of rows) {
    process.stdout.write(`  ${chalk.dim(label.padEnd(width))}${value}\n`);
  }
}

function noteLine(text: string): void {
  process.stdout.write(`  ${chalk.dim(text)}\n`);
}

/** A heading with a table under it, a note for a failed section, `(none)` for an empty one. */
async function listSection<T extends object>(
  title: string,
  value: Section<T[]>,
  spec: TableSpec,
  wide: boolean,
  toRow: (item: T) => Record<string, unknown>,
): Promise<void> {
  if (failed(value)) {
    heading(title);
    noteLine(value.error);
    return;
  }
  heading(title, value.length);
  if (value.length === 0) {
    noteLine("(none)");
    return;
  }
  await writeTable(value.map(toRow), spec, wide);
}

async function renderInfo(info: InstanceInfo, wide: boolean, mcpDisabled: boolean): Promise<void> {
  const { instance, health, server } = info;

  heading("INSTANCE");
  const instanceRows: Array<[string, string]> = [
    ["ID", instance.id],
    ["Name", instance.name],
    ["Kind", instance.kind],
    ["API", instance.url ?? chalk.dim("(not running)")],
    [
      "MCP",
      instance.mcp_url
        ? `${instance.mcp_url}  ${chalk.dim("streamable HTTP; clients need a service-account token (agno_pat_…)")}`
        : chalk.dim(mcpDisabled ? "disabled on this instance" : "-"),
    ],
  ];
  if (instance.ui_url) instanceRows.push(["UI", instance.ui_url]);
  pairs(instanceRows);

  heading("HEALTH");
  if (!health.reachable) {
    pairs([["Status", `${chalk.red("unreachable")}${health.error ? `  ${health.error}` : ""}`]]);
    noteLine("Other sections skipped.");
    process.stdout.write("\n");
    return;
  }
  const status = health.ok ? chalk.green(health.status ?? "ok") : chalk.red(health.status ?? "unknown");
  const healthRows: Array<[string, string]> = [
    ["Status", `${status}  ${chalk.dim(`${health.latency_ms} ms`)}`],
  ];
  if (health.uptime_seconds !== null) healthRows.push(["Uptime", formatUptime(health.uptime_seconds)]);
  if (failed(server)) {
    healthRows.push(["Build", chalk.dim(server.error)]);
  } else {
    const agno = server.agno_version ? `agno ${server.agno_version}, ` : "";
    healthRows.push(["Build", `${server.os_version}  ${chalk.dim(`(${agno}CLI ${info.cli_version})`)}`]);
    if (server.auth_mode) healthRows.push(["Auth", server.auth_mode]);
  }
  pairs(healthRows);

  heading("SIGNED IN AS");
  const me = info.signed_in_as;
  if (failed(me)) {
    noteLine(me.error);
  } else {
    pairs([
      [
        "User",
        me.kind === "service_account"
          ? `${me.user_id} ${chalk.dim(`(service account of ${me.name})`)}`
          : `${me.user_id} ${chalk.dim(`(${me.role})`)}`,
      ],
      ["Default connection", me.default_connection ?? chalk.dim("(none)")],
    ]);
  }

  const models = info.models;
  if (failed(models)) {
    heading("MODELS");
    noteLine(models.error);
  } else {
    heading("MODELS", models.catalog.length);
    const source = models.default_source ? chalk.dim(` (${models.default_source})`) : "";
    pairs([["Default", `${models.default ?? chalk.dim("(none)")}${source}`]]);
    if (models.catalog.length > 0) {
      await writeTable(
        models.catalog.map((m) => ({
          model: m.model,
          source: m.source,
          provider: m.provider_source ?? "missing",
          default: m.default ? "*" : "",
        })),
        {
          columns: ["MODEL", "SOURCE", "PROVIDER", "DEFAULT"],
          keys: ["model", "source", "provider", "default"],
          hints: { model: { protected: true } },
        },
        wide,
      );
    }
  }

  await listSection(
    "PROVIDERS",
    info.providers,
    { columns: ["NAME", "KIND", "SOURCE"], keys: ["name", "kind", "source"] },
    wide,
    (p) => ({ name: p.name, kind: p.kind, source: p.source === "api" && !p.active ? "api (shadowed)" : p.source }),
  );
  await listSection(
    "USERS",
    info.users,
    { columns: ["NAME", "ROLE", "STATUS"], keys: ["name", "role", "status"] },
    wide,
    (u) => ({ ...u, role: u.role ?? "-" }),
  );
  const idModel: TableSpec = {
    columns: ["ID", "MODEL"],
    keys: ["id", "model"],
    hints: { id: { protected: true } },
  };
  const withModel = (c: { id: string; model: string | null }) => ({ id: c.id, model: c.model ?? "-" });
  await listSection("AGENTS", info.agents, idModel, wide, withModel);
  await listSection("TEAMS", info.teams, idModel, wide, withModel);
  await listSection(
    "WORKFLOWS",
    info.workflows,
    { columns: ["ID"], keys: ["id"], hints: { id: { protected: true } } },
    wide,
    (w) => w,
  );
  await listSection(
    "CONNECTIONS",
    info.connections,
    {
      columns: ["NAME", "HOST", "USER", "DEFAULT"],
      keys: ["name", "host", "user", "default"],
      hints: { name: { protected: true } },
    },
    wide,
    (c) => ({
      name: c.name,
      host: c.port === DEFAULT_IBMI_PORT ? c.host : `${c.host}:${c.port}`,
      user: c.user,
      default: c.default ? "*" : "",
    }),
  );

  heading("OTHER");
  const count = <T>(value: Section<T>, text: (v: T) => string): string =>
    failed(value) ? chalk.dim(value.error) : text(value);
  pairs([
    [
      "Toolkits",
      count(info.toolkits, (t) => {
        const scopes = Object.entries(t.by_scope).map(([scope, n]) => `${scope} ${n}`);
        return scopes.length > 0 ? `${t.count} ${chalk.dim(`(${scopes.join(", ")})`)}` : String(t.count);
      }),
    ],
    ["Schedules", count(info.schedules, (s) => String(s.count))],
    ["Service accounts", count(info.service_accounts, (s) => `${s.active} active`)],
  ]);
  process.stdout.write("\n");
}
