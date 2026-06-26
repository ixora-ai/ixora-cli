import { input, password, select, confirm } from "@inquirer/prompts";
import chalk from "chalk";
import {
  readSystems,
  systemCount,
  systemIdExists,
  addSystem,
  removeSystem,
  getManagedSystems,
  indexAmongManaged,
  type SystemConfig,
} from "../lib/systems.js";
import { envGet, getApiPortBase, updateEnvKey } from "../lib/env.js";
import {
  requireInstalled,
  writeComposeFile,
  runCompose,
} from "../lib/compose.js";
import {
  detectComposeCmd,
  verifyRuntimeRunning,
  detectPlatform,
} from "../lib/platform.js";
import { waitForHealthy } from "../lib/health.js";
import {
  AUTH_MODES,
  ENV_FILE,
  type AuthMode,
  type DeploymentMode,
} from "../lib/constants.js";
import { info, success, die, bold, dim, cyan, warn } from "../lib/ui.js";
import { ensureManifest } from "../lib/manifest.js";
import { promptComponentPicker } from "../lib/picker.js";
import { profileFromManifest, writeUserProfile } from "../lib/profiles.js";

export interface SystemAddOptions {
  /** Pre-fill the system ID. */
  id?: string;
  /** Pre-fill the display name. */
  name?: string;
  /** "static" (default) or "ibmi" (per-user auth; no creds at provision time). */
  auth?: string;
}

function resolveAuthMode(flag?: string): AuthMode {
  if (flag === undefined) return "static";
  if (flag === "static" || flag === "ibmi") return flag;
  die(`Invalid --auth: ${flag} (choose: ${AUTH_MODES.join(", ")})`);
  return "static"; // unreachable — die() exits
}

/**
 * `ixora stack system add` provisions a new managed (local) ixora stack.
 * External AgentOS URLs are registered with `ixora agentos add`.
 */
export async function cmdSystemAdd(
  opts: SystemAddOptions = {},
): Promise<void> {
  await addManaged(opts);
}

async function addManaged(opts: SystemAddOptions): Promise<void> {
  info("Add an IBM i system");
  console.log();

  const authMode = resolveAuthMode(opts.auth);

  const id =
    opts.id ??
    (await input({
      message: "System ID (short name, e.g., dev, prod)",
      validate: (value) => {
        const cleaned = value.toLowerCase().replace(/[^a-z0-9-]/g, "");
        if (!cleaned) return "System ID must contain alphanumeric characters";
        if (systemIdExists(cleaned)) return `System '${cleaned}' already exists`;
        return true;
      },
      transformer: (value) => value.toLowerCase().replace(/[^a-z0-9-]/g, ""),
    }));

  const cleanId = id.toLowerCase().replace(/[^a-z0-9-]/g, "");
  // The inquirer `validate` above only runs on the prompt path; a bad `--id`
  // flag must be rejected here too.
  if (!cleanId) {
    die("System ID must contain alphanumeric characters");
  }
  if (systemIdExists(cleanId)) {
    die(
      `System '${cleanId}' already exists. Run \`ixora stack system list\` to see configured systems.`,
    );
  }

  const name =
    opts.name ??
    (await input({
      message: "Display name",
      default: cleanId,
    }));

  // In ibmi auth mode no IBM i credentials are collected at provision time —
  // named connection profiles are added later via `ixora connections add`, and
  // the AgentOS key is minted automatically by addSystem().
  let host = "";
  let user = "";
  let pass = "";
  let port = "8076";
  let agentosKey = "";
  if (authMode === "static") {
    host = (
      await input({
        message: "IBM i hostname:",
        validate: (value) =>
          value.trim() ? true : "IBM i hostname is required",
      })
    ).trim();

    user = (
      await input({
        message: "IBM i username:",
        validate: (value) =>
          value.trim() ? true : "IBM i username is required",
      })
    ).trim();

    pass = await password({
      message: "IBM i password:",
      validate: (value) => (value ? true : "Password is required"),
    });

    port = (
      await input({
        message: "IBM i port:",
        default: "8076",
        validate: (value) => {
          const n = parseInt(value.trim(), 10);
          if (isNaN(n) || n < 1 || n > 65535) return "Enter a valid port number";
          return true;
        },
      })
    ).trim();

    // Optional AgentOS API key. Empty/blank means the system runs
    // unauthenticated (the default for local containers). Stored as
    // SYSTEM_<ID>_AGENTOS_KEY so the runtime resolver can pick it up.
    agentosKey = await password({
      message: "AgentOS API key (leave blank for local/unauthenticated):",
      mask: "*",
    });
  }

  let mode = await select<DeploymentMode>({
    message: "How should this system be deployed?",
    choices: [
      {
        name: `Full           ${dim("Every component the image declares")}`,
        value: "full",
      },
      {
        name: `Custom         ${dim("Pick which components to enable")}`,
        value: "custom",
      },
    ],
    default: "full",
  });

  if (mode === "custom") {
    const version = envGet("IXORA_VERSION") || "latest";
    info("Fetching component manifest from image...");
    const manifest = await ensureManifest(
      `ghcr.io/ibmi-agi/ixora-api:${version}`,
    );
    const picker = await promptComponentPicker(
      manifest,
      profileFromManifest(manifest),
    );
    if (!picker.selected) {
      warn("No components selected — falling back to Full mode.");
      mode = "full";
    } else {
      writeUserProfile(cleanId, picker.profile);
      success(`Wrote ~/.ixora/profiles/${cleanId}.yaml`);
    }
  }

  addSystem({
    id: cleanId,
    name,
    kind: "managed",
    mode,
    authMode,
    ...(authMode === "static" ? { host, port, user, pass } : {}),
  });

  if (authMode === "static") {
    const trimmedAgentosKey = agentosKey.trim();
    if (trimmedAgentosKey.length > 0) {
      const idUpper = cleanId.toUpperCase().replace(/-/g, "_");
      updateEnvKey(`SYSTEM_${idUpper}_AGENTOS_KEY`, trimmedAgentosKey);
    }
  }

  console.log();
  success(
    authMode === "ibmi"
      ? `Added system '${cleanId}' (ibmi auth)`
      : `Added system '${cleanId}' (${host})`,
  );
  console.log(`  Credentials stored in ${dim(ENV_FILE)}`);
  console.log(`  Systems: ${systemCount()}`);
  if (authMode === "ibmi") {
    console.log();
    console.log(
      `  Add IBM i connections once running: ${bold(
        `ixora -s ${cleanId} connections add <name> --host <h> --user <u>`,
      )}`,
    );
  }
  console.log();

  const shouldRestart = await confirm({
    message: "Restart services now to apply?",
    default: true,
  });

  if (shouldRestart) {
    const { cmdRestart } = await import("./restart.js");
    await cmdRestart({});
  } else {
    console.log(`  Restart to apply: ${bold("ixora stack restart")}`);
    console.log();
  }
}

export function cmdSystemRemove(id: string): void {
  // Capture the entry's kind BEFORE removal — we need it to decide whether
  // to regenerate the compose file. Managed entries claim a port slot in the
  // compose file (port = base + indexAmongManaged), so removing one in the
  // middle of the ordering shifts the indices of every later managed entry.
  // Without regenerating the compose file, the resolver would compute new
  // indices for runtime commands while the bound containers stay on the old
  // ports — ECONNREFUSED until the next `ixora stack restart`.
  const removed = readSystems().find((s) => s.id === id);

  try {
    removeSystem(id);
  } catch (e: unknown) {
    die((e as Error).message);
  }

  success(`Removed system '${id}'`);
  console.log(`  Systems: ${systemCount()}`);

  if (removed?.kind === "managed") {
    writeComposeFile();
    warn(
      "Compose file regenerated. Run `ixora stack restart` to apply port changes to any running systems.",
    );
  } else if (removed?.kind === "workspace") {
    console.log(
      `  ${dim(`Workspace files and the workspace record remain. Remove the workspace too with: ${bold("ixora workspace delete")}`)}`,
    );
  } else {
    console.log(`  Restart to apply: ${bold("ixora stack restart")}`);
  }
}

function validateSystemId(id: string): SystemConfig {
  const sys = readSystems().find((s) => s.id === id);
  if (!sys) die(`System '${id}' not found`);
  return sys;
}

/**
 * Exits non-zero when `sys` is external. Used by per-system lifecycle
 * commands (start/stop/restart) — ixora doesn't lifecycle-manage external
 * endpoints, so the hint redirects users at the runtime tree.
 */
export function assertManaged(sys: SystemConfig): asserts sys is Extract<
  SystemConfig,
  { kind: "managed" }
> {
  if (sys.kind === "external") {
    process.stderr.write(
      `${chalk.red("Error:")} '${sys.id}' is an external AgentOS endpoint.\n`,
    );
    process.stderr.write(`  URL:  ${sys.url}\n`);
    process.stderr.write(
      `ixora does not lifecycle-manage external entries.\n`,
    );
    process.stderr.write(`Start it via its own tooling, then:\n`);
    process.stderr.write(`  ixora --system ${sys.id} agents list\n`);
    process.exit(1);
  }
}

function systemServices(id: string): string[] {
  return [`mcp-${id}`, `api-${id}`];
}

export async function cmdSystemStart(id: string): Promise<void> {
  try {
    requireInstalled();
  } catch (e: unknown) {
    die((e as Error).message);
  }
  const sys = validateSystemId(id);
  assertManaged(sys);

  let composeCmd;
  try {
    composeCmd = await detectComposeCmd();
    await verifyRuntimeRunning(composeCmd);
  } catch (e: unknown) {
    die((e as Error).message);
  }
  detectPlatform();

  writeComposeFile();

  const services = systemServices(id);
  info(`Starting system '${id}' (${services.join(", ")})...`);
  await runCompose(composeCmd, ["up", "-d", ...services]);
  await waitForHealthy(composeCmd, { service: `api-${id}` });
  success(`System '${id}' started`);
}

export async function cmdSystemStop(id: string): Promise<void> {
  try {
    requireInstalled();
  } catch (e: unknown) {
    die((e as Error).message);
  }
  const sys = validateSystemId(id);
  assertManaged(sys);

  let composeCmd;
  try {
    composeCmd = await detectComposeCmd();
    await verifyRuntimeRunning(composeCmd);
  } catch (e: unknown) {
    die((e as Error).message);
  }
  detectPlatform();

  writeComposeFile();

  const services = systemServices(id);
  info(`Stopping system '${id}' (${services.join(", ")})...`);
  await runCompose(composeCmd, ["stop", ...services]);
  success(`System '${id}' stopped`);
}

export async function cmdSystemRestart(id: string): Promise<void> {
  try {
    requireInstalled();
  } catch (e: unknown) {
    die((e as Error).message);
  }
  const sys = validateSystemId(id);
  assertManaged(sys);

  let composeCmd;
  try {
    composeCmd = await detectComposeCmd();
    await verifyRuntimeRunning(composeCmd);
  } catch (e: unknown) {
    die((e as Error).message);
  }
  detectPlatform();

  writeComposeFile();

  const services = systemServices(id);
  info(`Restarting system '${id}' (${services.join(", ")})...`);
  await runCompose(composeCmd, ["up", "-d", "--force-recreate", ...services]);
  await waitForHealthy(composeCmd, { service: `api-${id}` });
  success(`System '${id}' restarted`);
}

/**
 * Resolve a system's AgentOS URL. External entries carry it verbatim; managed
 * entries run on incremental localhost ports (base + index-among-managed).
 * Exported for the `ixora agentos` directory view.
 */
export function urlForSystem(
  sys: SystemConfig,
  systems: SystemConfig[],
): string {
  if (sys.kind === "external") return sys.url;
  const idx = indexAmongManaged(systems, sys);
  return `http://localhost:${getApiPortBase() + idx}`;
}

/**
 * List the managed (local) stacks only. The cross-kind directory (external and
 * workspace targets too) lives at `ixora agentos`.
 */
export function cmdSystemList(): void {
  const systems = readSystems();
  const managed = getManagedSystems(systems);
  const defaultId = (envGet("IXORA_DEFAULT_SYSTEM") ?? "").trim();

  console.log();
  console.log(`  ${chalk.bold("Managed stacks")}`);
  console.log();

  if (managed.length === 0) {
    console.log(
      `  ${dim(`No managed stacks. Run: ${bold("ixora stack install")}`)}`,
    );
    console.log();
    console.log(
      `  ${dim(`See all AgentOS targets (external/workspace too): ${bold("ixora agentos")}`)}`,
    );
    console.log();
    return;
  }

  // Header
  console.log(
    `     ${dim("ID".padEnd(14))}${dim("URL".padEnd(40))}${dim("MODE")}`,
  );

  for (const sys of managed) {
    const url = urlForSystem(sys, systems);
    const isDefault =
      defaultId.length > 0 ? sys.id === defaultId : sys.id === "default";
    const marker = isDefault ? cyan("*") : cyan(" ");
    console.log(
      `  ${marker}  ${sys.id.padEnd(14)}${url.padEnd(40)}${dim(sys.mode)}`,
    );
  }

  console.log();

  if (managed.length > 1) {
    console.log(
      `  ${dim("Managed systems run on incremental ports (18000, 18001, ...)")}`,
    );
  }
  console.log(
    `  ${dim("Add: ixora stack system add  |  Remove: ixora stack system remove <id>")}`,
  );
  console.log(
    `  ${dim(`See all AgentOS targets (external/workspace too): ${bold("ixora agentos")}`)}`,
  );
  console.log();
}
