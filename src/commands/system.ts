import { input, confirm } from "../lib/lazy-deps.js";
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
import { envGet, getApiPortBase } from "../lib/env.js";
import { CLI_NAME, DEFAULT_API_PORT } from "../lib/constants.js";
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
import { waitForHealthy, dieUnhealthy } from "../lib/health.js";
import { info, success, die, bold, dim, cyan, warn } from "../lib/ui.js";
import { readUserProfile } from "../lib/profiles.js";

export interface SystemAddOptions {
  /** Pre-fill the system ID. */
  id?: string;
  /** Pre-fill the display name. */
  name?: string;
}

/**
 * `ixora stack add` provisions a new local stack instance. IBM i sign-ons are
 * added to it afterwards with `ixora connections add`. External AgentOS URLs
 * are registered with `ixora instances add`.
 */
export async function cmdSystemAdd(
  opts: SystemAddOptions = {},
): Promise<void> {
  await addManaged(opts);
}

async function addManaged(opts: SystemAddOptions): Promise<void> {
  info("Add a local stack instance");
  console.log();

  const id =
    opts.id ??
    (await input({
      message: "Instance ID (short name, e.g., dev, prod)",
      validate: (value) => {
        const cleaned = value.toLowerCase().replace(/[^a-z0-9-]/g, "");
        if (!cleaned)
          return "Instance ID must contain alphanumeric characters";
        if (systemIdExists(cleaned))
          return `Instance '${cleaned}' already exists`;
        return true;
      },
      transformer: (value) => value.toLowerCase().replace(/[^a-z0-9-]/g, ""),
    }));

  const cleanId = id.toLowerCase().replace(/[^a-z0-9-]/g, "");
  // The inquirer `validate` above only runs on the prompt path; a bad `--id`
  // flag must be rejected here too.
  if (!cleanId) {
    die("Instance ID must contain alphanumeric characters");
  }
  if (systemIdExists(cleanId)) {
    die(
      `Instance '${cleanId}' already exists. Run \`${CLI_NAME} stack list\` to see configured instances.`,
    );
  }

  const name =
    opts.name ??
    (await input({
      message: "Display name",
      default: cleanId,
    }));

  // New instances deploy every pack. Customize afterwards with
  // `ixora stack packs select <id>`. The admin token and vault key file are
  // generated on the instance's first start.
  addSystem({ id: cleanId, name, kind: "stack" });

  console.log();
  success(`Added instance '${cleanId}'`);
  console.log(`  Instances: ${systemCount()}`);
  console.log(
    `  ${dim(`Choose packs: ${CLI_NAME} stack packs select ${cleanId}`)}`,
  );
  console.log();

  const shouldRestart = await confirm({
    message: "Restart services now to apply?",
    default: true,
  });

  if (shouldRestart) {
    const { cmdRestart } = await import("./restart.js");
    await cmdRestart({});
  } else {
    console.log(`  Restart to apply: ${bold(`${CLI_NAME} stack restart`)}`);
    console.log();
  }
  info("Next, add an IBM i connection to it:");
  console.log(
    `  ${bold(`ixora --instance ${cleanId} connections add --host <host> --user <USER>`)}`,
  );
  console.log();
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

  success(`Removed instance '${id}'`);
  console.log(`  Instances: ${systemCount()}`);

  if (removed?.kind === "stack") {
    writeComposeFile();
    warn(
      `Compose file regenerated. Run \`${CLI_NAME} stack restart\` to apply port changes to any running instances.`,
    );
  } else if (removed?.kind === "workspace") {
    console.log(
      `  ${dim(`Workspace files and the workspace record remain. Remove the workspace too with: ${bold("ixora workspace delete")}`)}`,
    );
  }
  // External entries are plain config records — nothing to restart.
}

function validateSystemId(id: string): SystemConfig {
  const sys = readSystems().find((s) => s.id === id);
  if (!sys) die(`Instance '${id}' not found`);
  return sys;
}

/**
 * Exits non-zero unless `sys` is a local stack. Used by per-instance lifecycle
 * commands (start/stop/restart) — ixora doesn't lifecycle-manage external
 * endpoints, and a workspace has no compose service here, so the hint
 * redirects users at the tool that does manage it.
 */
export function assertManaged(sys: SystemConfig): asserts sys is Extract<
  SystemConfig,
  { kind: "stack" }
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
    process.stderr.write(`  ixora --instance ${sys.id} agents list\n`);
    process.exit(1);
  }
  if (sys.kind === "workspace") {
    process.stderr.write(
      `${chalk.red("Error:")} '${sys.id}' is a workspace instance, not a local stack.\n`,
    );
    process.stderr.write(`  Workspace:  ${sys.workspace}\n`);
    process.stderr.write(
      `Start or stop it with ${bold("ixora workspace up|down")} from that directory.\n`,
    );
    process.exit(1);
  }
}

function systemServices(id: string): string[] {
  return [`api-${id}`];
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
  info(`Starting instance '${id}' (${services.join(", ")})...`);
  await runCompose(composeCmd, ["up", "-d", ...services]);
  const healthy = await waitForHealthy(composeCmd, { service: `api-${id}` });
  if (!healthy) dieUnhealthy();
  success(`Instance '${id}' started`);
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
  info(`Stopping instance '${id}' (${services.join(", ")})...`);
  await runCompose(composeCmd, ["stop", ...services]);
  success(`Instance '${id}' stopped`);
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
  info(`Restarting instance '${id}' (${services.join(", ")})...`);
  await runCompose(composeCmd, ["up", "-d", "--force-recreate", ...services]);
  const healthy = await waitForHealthy(composeCmd, { service: `api-${id}` });
  if (!healthy) dieUnhealthy();
  success(`Instance '${id}' restarted`);
}

/** "1 pack" / "3 packs" — shared with the `ixora instances` directory view. */
export function packCount(n: number): string {
  return `${n} pack${n === 1 ? "" : "s"}`;
}

/**
 * Resolve an instance's AgentOS URL. External entries carry it verbatim; stack
 * entries run on incremental localhost ports (base + index-among-managed).
 * Exported for the `ixora instances` directory view.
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
 * List the local stack instances only. The cross-kind directory (external and
 * workspace instances too) lives at `ixora instances`.
 */
export function cmdSystemList(): void {
  const systems = readSystems();
  const managed = getManagedSystems(systems);
  const defaultId = (
    envGet("IXORA_DEFAULT_INSTANCE") || envGet("IXORA_DEFAULT_SYSTEM")
  ).trim();

  console.log();
  console.log(`  ${chalk.bold("Local stacks")}`);
  console.log();

  if (managed.length === 0) {
    console.log(
      `  ${dim(`No local stacks. Run: ${bold(`${CLI_NAME} stack install`)}`)}`,
    );
    console.log();
    console.log(
      `  ${dim(`See all instances (external/workspace too): ${bold("ixora instances")}`)}`,
    );
    console.log();
    return;
  }

  // Header. The ID column grows with the longest id (min 14, +2 gap) —
  // a fixed padEnd(14) is a no-op for ids of 14+ chars, gluing the id to
  // the URL column.
  const idWidth = Math.max(14, ...managed.map((s) => s.id.length + 2));
  console.log(
    `     ${dim("ID".padEnd(idWidth))}${dim("URL".padEnd(40))}${dim("PACKS")}`,
  );

  for (const sys of managed) {
    const url = urlForSystem(sys, systems);
    const isDefault = defaultId.length > 0 && sys.id === defaultId;
    const marker = isDefault ? cyan("*") : cyan(" ");
    const profile = readUserProfile(sys.id);
    const packs = profile ? packCount(profile.packs.length) : "all";
    console.log(
      `  ${marker}  ${sys.id.padEnd(idWidth)}${url.padEnd(40)}${dim(packs)}`,
    );
  }

  console.log();

  if (managed.length > 1) {
    console.log(
      `  ${dim(`Stack instances run on incremental ports (${DEFAULT_API_PORT}, ${DEFAULT_API_PORT + 1}, ...)`)}`,
    );
  }
  console.log(
    `  ${dim(`Add: ${CLI_NAME} stack add  |  Remove: ${CLI_NAME} stack remove <id>`)}`,
  );
  console.log(
    `  ${dim(`See all instances (external/workspace too): ${bold("ixora instances")}`)}`,
  );
  console.log();
}
