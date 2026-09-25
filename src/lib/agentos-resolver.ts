// Resolve which AgentOS endpoint a runtime command should target.
//
// Instances come in three kinds (see lib/systems.ts):
//   - stack:    an ixora-provisioned docker compose stack on localhost
//   - external: any AgentOS-compatible URL ixora does NOT lifecycle-manage
//   - workspace: a cloned workspace (`ixora workspace`) whose URL + running-state
//               are derived live from the workspace's own compose
//
// Available set = (running stacks) ∪ (all external) ∪ (running workspaces).
//
// Flow:
//   1. --url override → bypass instance resolution entirely (escape hatch)
//   2. Read configured instances from ixora-systems.yaml
//   3. Discover running api-<id> containers via `docker compose ps`; probe each
//      workspace's compose for a running AgentOS container
//   4. Compute the available set; apply --instance, IXORA_DEFAULT_INSTANCE, or
//      implicit single-pick against it. 2+ with no usable default: ask which
//      one when the command can prompt (canPick), else fail "ambiguous"
//   5. Compute baseUrl:
//        - stack:    http://localhost:<IXORA_API_PORT base + indexAmongManaged>
//        - external: sys.url verbatim
//        - workspace: http://localhost:<host port discovered from the compose>
//   6. Read SYSTEM_<ID>_AGENTOS_KEY from .env (works for every kind)

import chalk from "chalk";
import type { Command } from "commander";
import { existsSync } from "node:fs";
import { canPick, pickOne } from "./agentos-pick.js";
import {
  discoverWorkspaceEndpoint,
  parseComposePs,
  runComposeCapture,
  type WorkspaceEndpoint,
} from "./compose.js";
import { CLI_NAME, COMPOSE_FILE } from "./constants.js";
import { envGet, envGetResolved, getApiPortBase } from "./env.js";
import { detectComposeCmd } from "./platform.js";
import { adminTokenKey } from "./stack-keys.js";
import {
  DEFAULT_WORKSPACE_PORT,
  getWorkspaceSystems,
  indexAmongManaged,
  readSystems,
  type SystemConfig,
  type WorkspaceSystemConfig,
} from "./systems.js";
import type { ResolvedAgentOSContext } from "./agentos-context.js";

export interface ResolverFlags {
  /** --instance / -i: explicit target name */
  instance?: string;
  /** --url: bypass instance resolution and talk to this endpoint */
  url?: string;
  /** --key: per-invocation auth override */
  key?: string;
  /** --timeout: per-invocation timeout override (seconds) */
  timeout?: number;
}

export interface ResolverOptions {
  /** Injected for tests; production uses the live docker-compose discovery. */
  discoverRunning?: () => Promise<Set<string>>;
  discoverWorkspace?: (
    workspaceDir: string,
    containerPort: number,
  ) => Promise<WorkspaceEndpoint | null>;
  /**
   * The command being run. When it can prompt (`canPick`), 2+ available
   * instances with no usable default are chosen from a list instead of
   * failing "ambiguous".
   */
  cmd?: Command;
}

const DEFAULT_TIMEOUT_SECONDS = 60;

/** Discriminant for each resolution-failure site. */
export type ResolverFailReason =
  | "no-systems"
  | "unknown-system"
  | "not-running"
  | "workspace-not-running"
  | "none-available"
  | "ambiguous"
  | "internal";

/**
 * Typed resolution failure. Carries enough context for callers that want to
 * recover (e.g. `ixora chat` prompting the user on ambiguity) instead of
 * exiting. Default CLI behavior (print + exit 1) lives in
 * {@link resolveAgentOSTargetOrExit}.
 */
export class ResolverError extends Error {
  /** Which fail site produced this error. */
  readonly reason: ResolverFailReason;
  /** For "ambiguous": the systems the user could pick between. */
  readonly available?: SystemConfig[];
  /**
   * For "ambiguous": the configured IXORA_DEFAULT_SYSTEM, when set. It was
   * not available (otherwise resolution would have picked it), but pickers
   * should honor the same default-first ordering the resolver does.
   */
  readonly defaultSystemId?: string;
  /** For "workspace-not-running": the stopped/missing workspace. */
  readonly workspaceSystem?: WorkspaceSystemConfig;

  constructor(
    reason: ResolverFailReason,
    message: string,
    extras: {
      available?: SystemConfig[];
      defaultSystemId?: string;
      workspaceSystem?: WorkspaceSystemConfig;
    } = {},
  ) {
    super(message);
    this.name = "ResolverError";
    this.reason = reason;
    this.available = extras.available;
    this.defaultSystemId = extras.defaultSystemId;
    this.workspaceSystem = extras.workspaceSystem;
  }
}

/**
 * Discover which `api-<id>` services are running.
 *
 * Parsing is shared with commands/status.ts via lib/compose.ts, which
 * normalizes both docker compose v2 and podman-compose `ps --format json`
 * dialects. Returns an empty set when the stack hasn't been installed yet
 * or the compose call fails.
 */
export async function discoverRunningSystems(): Promise<Set<string>> {
  if (!existsSync(COMPOSE_FILE)) return new Set();

  let psJson: string;
  try {
    const composeCmd = await detectComposeCmd();
    psJson = await runComposeCapture(composeCmd, ["ps", "--format", "json"]);
  } catch {
    return new Set();
  }

  return runningSystemsFromPsJson(psJson);
}

/** Extract the running `api-<id>` system ids from `compose ps --format json` output. */
export function runningSystemsFromPsJson(psJson: string): Set<string> {
  const running = new Set<string>();
  for (const entry of parseComposePs(psJson)) {
    if (entry.State !== "running" || !entry.Service) continue;
    const m = /^api-(.+)$/.exec(entry.Service);
    if (m) running.add(m[1]);
  }
  return running;
}

/**
 * Whether `sys` is targetable right now. Managed systems must have a running
 * container; external systems are always considered available (the actual
 * HTTP request is what discovers if the URL is reachable).
 */
function isAvailable(sys: SystemConfig, running: Set<string>): boolean {
  return sys.kind === "external" || running.has(sys.id);
}

/**
 * Resolve the AgentOS target for a single CLI invocation.
 *
 * Throws a typed {@link ResolverError} when no valid target can be
 * determined. Returns the resolved context on success. Callers that want the
 * historical print-and-exit behavior use {@link resolveAgentOSTargetOrExit}.
 *
 * `opts.discoverRunning` is injected for testability; production callers
 * omit it and the live docker-compose discovery is used.
 */
export async function resolveAgentOSTarget(
  flags: ResolverFlags,
  opts: ResolverOptions = {},
): Promise<ResolvedAgentOSContext> {
  const timeout = flags.timeout ?? DEFAULT_TIMEOUT_SECONDS;

  // 1. --url is an explicit endpoint override. Skip every system check.
  if (flags.url) {
    return {
      baseUrl: flags.url,
      securityKey: flags.key && flags.key.length > 0 ? flags.key : undefined,
      timeout,
      instanceId: undefined,
      kind: undefined,
    };
  }

  // 2. Configured systems
  const systems = readSystems();
  if (systems.length === 0) {
    fail(
      "no-systems",
      `No instances configured. Provision a stack with \`${CLI_NAME} stack install\`, or register an external AgentOS with \`ixora instances add\`.`,
    );
  }

  // 3. Running set (managed only; external entries are always available).
  // Template availability is derived live, per-workspace, and cached here so
  // we never probe the same workspace twice in one resolution.
  const discover = opts.discoverRunning ?? discoverRunningSystems;
  const running = await discover();
  const discoverWs = opts.discoverWorkspace ?? discoverWorkspaceEndpoint;
  const wsEndpoints = new Map<string, WorkspaceEndpoint | null>();
  const workspaceEndpoint = async (
    t: WorkspaceSystemConfig,
  ): Promise<WorkspaceEndpoint | null> => {
    if (wsEndpoints.has(t.id)) return wsEndpoints.get(t.id) ?? null;
    // A missing workspace dir is never "running"; the --system path turns this
    // into a distinct "remove the stale entry" error below.
    const ep = existsSync(t.workspace)
      ? await discoverWs(t.workspace, t.port ?? DEFAULT_WORKSPACE_PORT)
      : null;
    wsEndpoints.set(t.id, ep);
    return ep;
  };
  // The base URL of an instance marked available or running below (step 5).
  const urlOf = (sys: SystemConfig): string => {
    if (sys.kind === "external") return sys.url;
    if (sys.kind === "workspace") {
      // The endpoint was discovered (and cached) when this workspace was
      // marked available / running.
      const ep = wsEndpoints.get(sys.id);
      if (!ep) {
        fail(
          "internal",
          `Internal error: workspace instance '${sys.id}' resolved without a live endpoint.`,
        );
      }
      return ep.baseUrl;
    }
    const idx = indexAmongManaged(systems, sys);
    if (idx === -1) {
      fail(
        "internal",
        `Internal error: stack instance '${sys.id}' not found in stack subset.`,
      );
    }
    return `http://localhost:${getApiPortBase() + idx}`;
  };

  // 4. Pick a target
  let target: SystemConfig;
  if (flags.instance) {
    const sys = systems.find((s) => s.id === flags.instance);
    if (!sys) {
      fail(
        "unknown-system",
        `No such instance '${flags.instance}'. Configured: ${describeSystems(systems)}`,
      );
    }
    if (sys.kind === "stack" && !running.has(sys.id)) {
      fail(
        "not-running",
        `Instance '${sys.id}' is not running. Start it with: ${CLI_NAME} stack start ${sys.id}`,
      );
    }
    if (sys.kind === "workspace") {
      if (!existsSync(sys.workspace)) {
        fail(
          "workspace-not-running",
          `Workspace ${sys.workspace} no longer exists. Remove this instance with: ixora instances remove ${sys.id}`,
          { workspaceSystem: sys },
        );
      }
      if (!(await workspaceEndpoint(sys))) {
        fail(
          "workspace-not-running",
          `Instance '${sys.id}' is not running. Start it with: cd ${sys.workspace} && ixora workspace up`,
          { workspaceSystem: sys },
        );
      }
    }
    target = sys;
  } else {
    // Probe workspaces concurrently (one `ps` each), then filter
    // synchronously. Only runs when workspace systems are registered.
    const templates = getWorkspaceSystems(systems);
    if (templates.length > 0) {
      await Promise.all(templates.map((t) => workspaceEndpoint(t)));
    }
    const available = systems.filter((s) =>
      s.kind === "workspace"
        ? wsEndpoints.get(s.id) != null
        : isAvailable(s, running),
    );
    if (available.length === 0) {
      const stopped = templates.filter((t) => wsEndpoints.get(t.id) == null);
      const tplHint =
        stopped.length > 0
          ? `\nStopped workspaces: ${stopped
              .map((t) => `${t.id} (cd ${t.workspace} && ixora workspace up)`)
              .join("; ")}`
          : "";
      fail(
        "none-available",
        `No instances are available. Start a stack with \`${CLI_NAME} stack start <id>\` or register an external one with \`ixora instances add\`.\nConfigured: ${describeSystems(systems)}${tplHint}`,
      );
    } else if (available.length === 1) {
      target = available[0]!;
    } else {
      // 2+ available — fall back to the configured default if it's set and
      // currently available. Otherwise ask which one when the command can
      // prompt, or require the user to disambiguate.
      const defaultId =
        envGet("IXORA_DEFAULT_INSTANCE") || envGet("IXORA_DEFAULT_SYSTEM");
      const def = available.find((s) => s.id === defaultId);
      // Listed by label, in the prompt and in the error alike.
      const sorted = [...available].sort((a, b) => {
        const [x, y] = [labelSystem(a), labelSystem(b)];
        return x < y ? -1 : x > y ? 1 : 0;
      });
      if (defaultId && defaultId.length > 0 && def) {
        target = def;
      } else if (opts.cmd && canPick(opts.cmd)) {
        target = await pickInstance(sorted, urlOf, defaultId, systems);
      } else {
        const list = sorted.map((s) => labelSystem(s)).join(", ");
        const hint =
          defaultId && defaultId.length > 0
            ? `\nDefault instance '${defaultId}' is configured but not currently available.`
            : `\nTip: configure a default with \`ixora instances default <id>\`.`;
        fail(
          "ambiguous",
          `Multiple instances are available. Specify --instance <name>.${hint}\nAvailable: ${list}`,
          {
            available,
            defaultSystemId:
              defaultId && defaultId.length > 0 ? defaultId : undefined,
          },
        );
      }
    }
  }

  // 5. Compute baseUrl
  const baseUrl = urlOf(target);

  // 6. Per-system auth key (empty string → undefined). May be a secret
  // reference (ref+keyring://…) — resolve it; an unresolvable ref is a hard
  // failure since silently sending no key would just yield a confusing 401.
  let envKey: string;
  try {
    envKey = envGetResolved(adminTokenKey(target.id));
  } catch (err) {
    fail(
      "internal",
      `${err instanceof Error ? err.message : String(err)}. Diagnose with: ${CLI_NAME} stack secrets status`,
    );
  }
  const flagKey = flags.key;
  const securityKey =
    flagKey && flagKey.length > 0
      ? flagKey
      : envKey && envKey.length > 0
        ? envKey
        : undefined;

  return {
    baseUrl,
    securityKey,
    timeout,
    instanceId: target.id,
    kind: target.kind,
  };
}

/** "<id>", "<id> (external)", or "<id> (workspace)" for messages. */
function labelSystem(s: SystemConfig): string {
  if (s.kind === "external") return `${s.id} (external)`;
  if (s.kind === "workspace") return `${s.id} (workspace)`;
  return s.id;
}

function describeSystems(systems: SystemConfig[]): string {
  return systems.map((s) => labelSystem(s)).join(", ");
}

/**
 * Ask which of 2+ available instances to use, then say how to stop being
 * asked. A configured default that is not among them is named in the
 * question. Ctrl-C rejects with the prompt library's cancellation error.
 */
async function pickInstance(
  available: SystemConfig[],
  urlOf: (sys: SystemConfig) => string,
  defaultId: string,
  systems: SystemConfig[],
): Promise<SystemConfig> {
  const why = !defaultId
    ? ""
    : systems.some((s) => s.id === defaultId)
      ? ` (default '${defaultId}' is not running)`
      : ` (default '${defaultId}' is not configured)`;
  const picked = await pickOne(
    `Instance${why}`,
    available.map((s) => ({
      name: `${s.id}  ${chalk.dim(`${s.kind}  ${urlOf(s)}`)}`,
      value: s,
    })),
    { empty: "No instances are available." },
  );
  process.stderr.write(
    `${chalk.dim(`Tip: set a default with: ixora instances default ${picked.id}`)}\n`,
  );
  return picked;
}

function fail(
  reason: ResolverFailReason,
  msg: string,
  extras?: {
    available?: SystemConfig[];
    defaultSystemId?: string;
    workspaceSystem?: WorkspaceSystemConfig;
  },
): never {
  throw new ResolverError(reason, msg, extras);
}

/**
 * Resolve like {@link resolveAgentOSTarget}, preserving the historical CLI
 * failure behavior: write `Error: <message>` to stderr and exit 1. Used by
 * the preAction hook (and any caller that must not recover from failure).
 */
export async function resolveAgentOSTargetOrExit(
  flags: ResolverFlags,
  opts: ResolverOptions = {},
): Promise<ResolvedAgentOSContext> {
  try {
    return await resolveAgentOSTarget(flags, opts);
  } catch (err) {
    if (err instanceof ResolverError) {
      process.stderr.write(`${chalk.red("Error:")} ${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
}
