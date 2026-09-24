import { resolve } from "node:path";

import { Command } from "commander";

import { die, error } from "../../lib/ui.js";
import { IxoraInfraConfig } from "../../infra/cli-config.js";
import type { InfraConfig } from "../../infra/config.js";
import {
  logActiveInfraNotAvailable,
  logConfigNotAvailableMsg,
  printAvailableInfra,
  printInfo,
  confirmYesNo,
} from "../../infra/console.js";
import { initializeCli } from "../../infra/cli-operator.js";
import { getInfraDirPath } from "../../infra/helpers.js";
import { findWorkspaceSystem } from "../../lib/systems.js";
import { loadEnv } from "../../infra/load-env.js";
import { logger, setLogLevelToDebug } from "../../infra/logging.js";
import {
  createInfraFromTemplate,
  deleteInfra,
  setupInfraConfigFromDir,
  startInfra,
  stopInfra,
  updateInfra,
  type InfraActionTargets,
} from "../../infra/operator.js";
import { parseResourceFilter } from "../../infra/resource-filter.js";
import { findComposeFiles, runDockerComposeDown, runDockerComposeUp } from "./compose-utils.js";

interface LifecycleFlags {
  env?: string;
  infra?: string;
  group?: string;
  name?: string;
  type?: string;
  dryRun?: boolean;
  yes?: boolean;
  force?: boolean;
  pull?: boolean;
  debug?: boolean;
}

function loadConfigOrInit(): IxoraInfraConfig | null {
  const config = IxoraInfraConfig.fromSavedConfig();
  if (config != null) return config;
  return initializeCli();
}

/** Resolve which workspace a lifecycle command targets. Port of infra_cli logic. */
function resolveInfra(config: IxoraInfraConfig): InfraConfig | null {
  const currentPath = resolve(".");
  const atCurrent = config.getInfraConfigByPath(currentPath);
  if (atCurrent != null) {
    if (currentPath !== config.activeInfraDir) {
      config.setActiveInfraDir(currentPath);
    }
    return atCurrent;
  }
  if (getInfraDirPath(currentPath) != null) {
    const setup = setupInfraConfigFromDir(currentPath);
    printInfo("");
    if (setup != null) return setup;
  }
  return config.getActiveInfraConfig();
}

async function deriveTargets(
  infraConfig: InfraConfig,
  resourceFilter: string | undefined,
  flags: LifecycleFlags,
): Promise<InfraActionTargets> {
  let env: string | null = null;
  let infra: string | null = null;
  let group: string | null = null;
  let name: string | null = null;
  let type: string | null = null;

  if (resourceFilter != null) {
    ({ env, infra, group, name, type } = parseResourceFilter(resourceFilter));
  }
  env ??= flags.env ?? null;
  infra ??= flags.infra ?? null;
  group ??= flags.group ?? null;
  name ??= flags.name ?? null;
  type ??= flags.type ?? null;

  const settings = await infraConfig.ensureInfraSettings();
  if (env == null && settings != null) env = settings.defaultEnv ?? null;
  if (infra == null && settings != null) infra = settings.defaultInfra ?? null;

  return {
    targetEnv: env,
    targetInfra: infra,
    targetGroup: group,
    targetName: name,
    targetType: type,
    dryRun: flags.dryRun ?? false,
    autoConfirm: flags.yes ?? false,
    force: flags.force ?? null,
    pull: flags.pull ?? null,
  };
}

/** Compose-file handling shared by `up`/`down`. Returns true if it handled the run. */
async function handleComposeFiles(
  config: IxoraInfraConfig,
  kind: "up" | "down",
  infra: InfraConfig | null,
  flags: LifecycleFlags,
): Promise<boolean> {
  const currentDir = resolve(".");
  let composeFiles = findComposeFiles(currentDir);
  if (composeFiles.length === 0 && config.activeInfraDir) {
    composeFiles = findComposeFiles(config.activeInfraDir);
  }
  if (infra == null && composeFiles.length === 0) return true; // nothing to do
  if (composeFiles.length === 0) return false; // fall through to resource groups

  logger.info(`Found Docker Compose files: ${composeFiles.map((f) => f).join(", ")}`);
  let failureCode = 0;
  for (const composeFile of composeFiles) {
    if (flags.dryRun) {
      printInfo(
        kind === "up"
          ? `Would run: docker compose -f ${composeFile} up -d --build`
          : `Would run: docker compose -f ${composeFile} down`,
      );
      continue;
    }
    if (!flags.yes) {
      const ok = await confirmYesNo(`Run docker compose ${kind} for ${composeFile}?`);
      if (!ok) continue;
    }
    const code =
      kind === "up"
        ? await runDockerComposeUp(composeFile, { build: true, detached: true })
        : await runDockerComposeDown(composeFile, { removeVolumes: false });
    if (code !== 0) failureCode = code;
  }
  // Never report success on an errored op: surface the failure and exit non-zero.
  if (failureCode !== 0) {
    error(`docker compose ${kind} failed (exit code ${failureCode})`);
    process.exitCode = failureCode;
  }
  return true;
}

async function runLifecycle(
  kind: "up" | "down" | "patch",
  resourceFilter: string | undefined,
  flags: LifecycleFlags,
): Promise<void> {
  if (flags.debug) setLogLevelToDebug();

  const config = loadConfigOrInit();
  if (config == null) {
    logConfigNotAvailableMsg();
    return;
  }

  const infra = resolveInfra(config);
  if (infra == null && kind === "patch") {
    logActiveInfraNotAvailable();
    if (config.availableInfra.length > 0) {
      printAvailableInfra(config.availableInfra.map((c) => c.infraRootPath));
    }
    return;
  }
  if (infra == null) {
    logActiveInfraNotAvailable();
    if (config.availableInfra.length > 0) {
      printAvailableInfra(config.availableInfra.map((c) => c.infraRootPath));
    }
  }

  if (kind === "up" || kind === "down") {
    const handled = await handleComposeFiles(config, kind, infra, flags);
    if (handled) return;
  }

  if (infra == null) return;
  const targets = await deriveTargets(infra, resourceFilter, flags);
  const ok =
    kind === "up"
      ? await startInfra(infra, targets)
      : kind === "down"
        ? await stopInfra(infra, targets)
        : await updateInfra(infra, targets);
  // Some resources failed to create/delete/update — exit non-zero.
  if (!ok) {
    error(`workspace ${kind} did not complete: some resources failed (see logs)`);
    process.exitCode = 1;
  }
}

function addLifecycleOptions(cmd: Command): Command {
  return cmd
    .argument("[resource_filter]", "Resource filter. Format: ENV:INFRA:GROUP:NAME:TYPE")
    .option("-e, --env <env>", "Filter the environment")
    // No -i short flag: the program-global -i (--instance) would take it.
    .option("--infra <infra>", "Filter the infra type (docker, aws)")
    .option("-g, --group <group>", "Filter resources by group name")
    .option("-n, --name <name>", "Filter resources by name")
    .option("-t, --type <type>", "Filter resources by type")
    .option("--dry-run", "Print resources and exit")
    .option("-y, --yes", "Skip confirmation prompts")
    .option("-f, --force", "Force the operation where applicable")
    .option("-d, --debug", "Print debug logs");
}

export function buildWorkspaceCommand(): Command {
  // `infra` kept as a deprecated alias so existing `ixora infra …` invocations
  // (and scripts) keep working after the rename to `workspace`. The alias is
  // hidden from `--help` (see the subcommandTerm override in cli.ts) so the
  // top-level listing reads just `workspace`.
  const workspace = new Command("workspace")
    .alias("infra")
    .description(
      "Create and manage AgentOS workspaces",
    );

  workspace
    .command("create")
    .description("Create a new AgentOS codebase from a starter template")
    .option("-n, --name <name>", "Name of the new codebase directory")
    .option("-t, --template <template>", "Starter template (ibmi-agentos-docker, ibmi-agentos-openshift)")
    .option("-u, --url <url>", "URL of a starter template to clone")
    .option(
      "--port <port>",
      "Container port your AgentOS listens on, used for `ixora instances` URL discovery [default: 8000]",
    )
    .option("-d, --debug", "Print debug logs")
    .action(
      async (
        opts: {
          name?: string;
          template?: string;
          url?: string;
          port?: string;
          debug?: boolean;
        },
        cmd: Command,
      ) => {
        if (opts.debug) setLogLevelToDebug();
        // `--url` collides with the program-global `--url` (AgentOS targeting),
        // which Commander parses first — so a `--url` value lands in globals,
        // not in `opts`. `workspace` skips AgentOS resolution, so reusing it as
        // the clone URL is safe. (`-u` has no global equivalent and stays local.)
        const url =
          opts.url ?? (cmd.optsWithGlobals().url as string | undefined);
        let port: number | null = null;
        if (opts.port != null) {
          port = Number(opts.port);
          if (!Number.isInteger(port) || port < 1 || port > 65535) {
            die(`Invalid --port '${opts.port}'. Must be an integer 1-65535.`);
          }
        }
        try {
          await createInfraFromTemplate({
            name: opts.name ?? null,
            template: opts.template ?? null,
            url: url ?? null,
            port,
          });
        } catch (e) {
          die((e as Error).message);
        }
      },
    );

  addLifecycleOptions(
    workspace.command("up").description("Start (create) resources for the active AgentOS codebase"),
  )
    .option("-p, --pull", "Pull images where applicable")
    .action(async (resourceFilter: string | undefined, opts: LifecycleFlags) => {
      await runLifecycle("up", resourceFilter, opts);
    });

  addLifecycleOptions(
    workspace.command("down").description("Delete resources for the active AgentOS codebase"),
  ).action(async (resourceFilter: string | undefined, opts: LifecycleFlags) => {
    await runLifecycle("down", resourceFilter, opts);
  });

  addLifecycleOptions(
    workspace.command("patch").description("Update resources for the active AgentOS codebase"),
  )
    .option("-p, --pull", "Pull images where applicable")
    .action(async (resourceFilter: string | undefined, opts: LifecycleFlags) => {
      await runLifecycle("patch", resourceFilter, opts);
    });

  addLifecycleOptions(
    workspace
      .command("restart")
      .description("Restart resources: runs `down` then `up`"),
  )
    .option("-p, --pull", "Pull images where applicable")
    .action(async (resourceFilter: string | undefined, opts: LifecycleFlags) => {
      await runLifecycle("down", resourceFilter, opts);
      printInfo("Sleeping for 2 seconds..");
      await new Promise((r) => setTimeout(r, 2000));
      await runLifecycle("up", resourceFilter, opts);
    });

  workspace
    .command("config")
    .description("Print the active AgentOS codebase config")
    .option("-d, --debug", "Print debug logs")
    .action(async (opts: { debug?: boolean }) => {
      if (opts.debug) setLogLevelToDebug();
      const config = loadConfigOrInit();
      if (config == null) {
        logConfigNotAvailableMsg();
        return;
      }
      const active = config.getActiveInfraConfig();
      if (active == null) {
        logActiveInfraNotAvailable();
        if (config.availableInfra.length > 0) {
          printAvailableInfra(config.availableInfra.map((c) => c.infraRootPath));
        }
        return;
      }
      loadEnv(undefined, active.infraRootPath);
      const settings = await active.ensureInfraSettings();
      const sys = findWorkspaceSystem(active.infraRootPath);
      printInfo(
        JSON.stringify(
          {
            workspace_name: settings?.infraName ?? null,
            workspace_root_path: active.infraRootPath,
            instance_id: sys?.id ?? null,
          },
          null,
          2,
        ),
      );
    });

  workspace
    .command("delete")
    .description("Delete an AgentOS codebase record (does not delete files)")
    .option("--name <name>", "Name of the AgentOS codebase to delete")
    .option("-d, --debug", "Print debug logs")
    .action(async (opts: { name?: string; debug?: boolean }) => {
      if (opts.debug) setLogLevelToDebug();
      const config = loadConfigOrInit();
      if (config == null) {
        logConfigNotAvailableMsg();
        return;
      }
      const toDelete: string[] = [];
      if (opts.name != null) {
        const found = config.getInfraConfigByDirName(opts.name);
        if (found == null) {
          logger.error(`AgentOS codebase ${opts.name} not found`);
          return;
        }
        toDelete.push(found.infraRootPath);
      } else if (config.activeInfraDir != null) {
        toDelete.push(config.activeInfraDir);
      }
      deleteInfra(config, toDelete);
    });

  return workspace;
}
