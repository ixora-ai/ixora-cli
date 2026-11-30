// Resolve which AgentOS endpoint a runtime command should target.
//
// Every instance is a URL plus a credential (see lib/systems.ts). The CLI
// never starts or stops one, so every configured instance is a candidate; the
// HTTP request is what finds out whether it is reachable.
//
// Flow:
//   1. --url override → bypass instance resolution entirely (escape hatch)
//   2. Read configured instances from ixora-systems.yaml
//   3. Apply --instance, then IXORA_DEFAULT_INSTANCE, then the only instance.
//      2+ with no usable default: ask which one when the command can prompt
//      (canPick), else fail "ambiguous"
//   4. Read SYSTEM_<ID>_AGENTOS_KEY from .env

import chalk from "chalk";
import type { Command } from "commander";
import { canPick, pickOne } from "./agentos-pick.js";
import { CLI_NAME } from "./constants.js";
import { envGet, envGetResolved } from "./env.js";
import { adminTokenKey } from "./instance-keys.js";
import {
  instanceLocation,
  legacyEntriesMessage,
  readSystems,
  type SystemConfig,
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
  /**
   * The command being run. When it can prompt (`canPick`), 2+ instances with
   * no usable default are chosen from a list instead of failing "ambiguous".
   */
  cmd?: Command;
}

const DEFAULT_TIMEOUT_SECONDS = 60;

/** Discriminant for each resolution-failure site. */
export type ResolverFailReason =
  | "no-systems"
  | "unknown-system"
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
   * For "ambiguous": the configured IXORA_DEFAULT_INSTANCE (legacy
   * IXORA_DEFAULT_SYSTEM), when set. It was
   * not available (otherwise resolution would have picked it), but pickers
   * should honor the same default-first ordering the resolver does.
   */
  readonly defaultSystemId?: string;

  constructor(
    reason: ResolverFailReason,
    message: string,
    extras: {
      available?: SystemConfig[];
      defaultSystemId?: string;
    } = {},
  ) {
    super(message);
    this.name = "ResolverError";
    this.reason = reason;
    this.available = extras.available;
    this.defaultSystemId = extras.defaultSystemId;
  }
}

/**
 * Resolve the AgentOS target for a single CLI invocation.
 *
 * Throws a typed {@link ResolverError} when no valid target can be
 * determined. Returns the resolved context on success. Callers that want the
 * historical print-and-exit behavior use {@link resolveAgentOSTargetOrExit}.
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
    };
  }

  // 2. Configured instances
  const systems = readSystems();
  if (systems.length === 0) {
    const legacy = legacyEntriesMessage();
    fail(
      "no-systems",
      `No instances configured. Register one with \`${CLI_NAME} instances add\`.${legacy ? `\n${legacy}` : ""}`,
    );
  }

  // 3. Pick a target
  let target: SystemConfig;
  if (flags.instance) {
    const sys = systems.find((s) => s.id === flags.instance);
    if (!sys) {
      fail(
        "unknown-system",
        `No such instance '${flags.instance}'. Configured: ${describeSystems(systems)}`,
      );
    }
    target = sys;
  } else if (systems.length === 1) {
    target = systems[0]!;
  } else {
    // 2+ configured — use the configured default if it is one of them.
    // Otherwise ask which one when the command can prompt, or require the
    // user to disambiguate.
    const defaultId =
      envGet("IXORA_DEFAULT_INSTANCE") || envGet("IXORA_DEFAULT_SYSTEM");
    const def = systems.find((s) => s.id === defaultId);
    const sorted = [...systems].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    );
    if (def) {
      target = def;
    } else if (opts.cmd && canPick(opts.cmd)) {
      target = await pickInstance(sorted, defaultId);
    } else {
      const hint =
        defaultId && defaultId.length > 0
          ? `\nDefault instance '${defaultId}' is not configured.`
          : `\nTip: configure a default with \`${CLI_NAME} instances default <id>\`.`;
      fail(
        "ambiguous",
        `Multiple instances are configured. Specify --instance <name>.${hint}\nConfigured: ${describeSystems(sorted)}`,
        {
          available: systems,
          defaultSystemId:
            defaultId && defaultId.length > 0 ? defaultId : undefined,
        },
      );
    }
  }

  // 4. Per-system auth key (empty string → undefined). May be a secret
  // reference (ref+keyring://…) — resolve it; an unresolvable ref is a hard
  // failure since silently sending no key would just yield a confusing 401.
  let envKey: string;
  try {
    envKey = envGetResolved(adminTokenKey(target.id));
  } catch (err) {
    fail(
      "internal",
      `${err instanceof Error ? err.message : String(err)}. Sign in again with: ${CLI_NAME} login -i ${target.id}`,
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
    baseUrl: target.url,
    securityKey,
    timeout,
    instanceId: target.id,
  };
}

/** "<id> (local)" or "<id> (remote)" for messages. */
function labelSystem(s: SystemConfig): string {
  return `${s.id} (${instanceLocation(s.url)})`;
}

function describeSystems(systems: SystemConfig[]): string {
  return systems.map((s) => labelSystem(s)).join(", ");
}

/**
 * Ask which of 2+ instances to use, then say how to stop being asked. A
 * configured default that is not among them is named in the question. Ctrl-C rejects with the prompt library's cancellation error.
 */
async function pickInstance(
  available: SystemConfig[],
  defaultId: string,
): Promise<SystemConfig> {
  const why = defaultId ? ` (default '${defaultId}' is not configured)` : "";
  const picked = await pickOne(
    `Instance${why}`,
    available.map((s) => ({
      name: `${s.id}  ${chalk.dim(`${instanceLocation(s.url)}  ${s.url}`)}`,
      value: s,
    })),
    { empty: "No instances are configured." },
  );
  process.stderr.write(
    `${chalk.dim(`Tip: set a default with: ${CLI_NAME} instances default ${picked.id}`)}\n`,
  );
  return picked;
}

function fail(
  reason: ResolverFailReason,
  msg: string,
  extras?: {
    available?: SystemConfig[];
    defaultSystemId?: string;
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
