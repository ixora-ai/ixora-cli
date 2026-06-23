import { cpSync, existsSync, rmSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

import { input, select } from "@inquirer/prompts";
import { execa } from "execa";

import { IxoraInfraConfig } from "./cli-config.js";
import { InfraConfig } from "./config.js";
import {
  logConfigNotAvailableMsg,
  printHeading,
  printInfo,
  printSubheading,
} from "./console.js";
import { initializeCli } from "./cli-operator.js";
import {
  InfraStarterTemplate,
  INFRA_STARTER_TEMPLATES,
  isInfraStarterTemplate,
} from "./enums.js";
import { getInfraDirPath, isDockerOnlyProject } from "./helpers.js";
import { logger, logWarning } from "./logging.js";
import {
  addSystem,
  findTemplateByWorkspace,
  removeSystem,
  systemIdExists,
} from "../lib/systems.js";
import type { InfraResources } from "./base/resources.js";

const TEMPLATE_TO_NAME_MAP: Record<InfraStarterTemplate, string> = {
  [InfraStarterTemplate.agentos_docker]: "agentos-docker",
  [InfraStarterTemplate.agentos_aws]: "agentos-aws",
  [InfraStarterTemplate.agentos_railway]: "agentos-railway",
};

const TEMPLATE_TO_REPO_MAP: Record<InfraStarterTemplate, string> = {
  [InfraStarterTemplate.agentos_docker]: "https://github.com/agno-agi/agentos-docker-template",
  [InfraStarterTemplate.agentos_aws]: "https://github.com/agno-agi/agentos-aws-template",
  [InfraStarterTemplate.agentos_railway]: "https://github.com/agno-agi/agentos-railway-template",
};

export interface CreateInfraOptions {
  name?: string | null;
  template?: string | null;
  url?: string | null;
  /** Container port the AgentOS listens on (for endpoint discovery). */
  port?: number | null;
}

/**
 * Register a cloned workspace as a `template` system so runtime commands can
 * target it (`ixora --system <id> agents list`). Idempotent: if a template
 * entry already points at this workspace, returns its id without duplicating.
 * `port` is the container port the workspace's AgentOS listens on (default
 * 8000), used to discover the published host URL. Best-effort — never throws
 * (a registry hiccup must not strand a clone). Returns the system id, or null
 * if registration was skipped/failed.
 */
export function registerTemplateSystem(
  infraRootPath: string,
  port?: number,
): string | null {
  try {
    const existing = findTemplateByWorkspace(infraRootPath);
    if (existing != null) return existing.id;
    // YAML single-quoted scalars can't safely carry a quote; such paths are
    // exceedingly rare for dev workspaces — skip rather than corrupt the file.
    if (infraRootPath.includes("'")) {
      logWarning(
        "Workspace path contains a quote; skipping system registration.",
      );
      return null;
    }
    const name = basename(infraRootPath);
    const base = name.toLowerCase().replace(/[^a-z0-9-]/g, "") || "agentos";
    let id = base;
    let n = 2;
    while (systemIdExists(id)) id = `${base}-${n++}`;
    addSystem({ id, name, kind: "template", workspace: infraRootPath, port });
    return id;
  } catch (e) {
    logWarning(`Could not register workspace as a system: ${String(e)}`);
    return null;
  }
}

/** Clone a starter template into the current directory and register it. */
export async function createInfraFromTemplate(
  opts: CreateInfraOptions = {},
): Promise<InfraConfig | null> {
  const currentDir = resolve(".");

  let config = IxoraInfraConfig.fromSavedConfig();
  if (config == null) {
    config = initializeCli();
    if (config == null) {
      logConfigNotAvailableMsg();
      return null;
    }
  }

  let infraDirName = opts.name ?? null;
  let repoToClone = opts.url ?? null;
  let template: InfraStarterTemplate = InfraStarterTemplate.agentos_docker;

  printSubheading("Creating a new AgentOS codebase...\n");

  if (repoToClone == null) {
    if (opts.template == null) {
      template = (await select({
        message: "Select starter template",
        default: InfraStarterTemplate.agentos_docker,
        choices: INFRA_STARTER_TEMPLATES.map((t) => ({ name: t, value: t })),
      })) as InfraStarterTemplate;
    } else if (isInfraStarterTemplate(opts.template.toLowerCase())) {
      template = opts.template.toLowerCase() as InfraStarterTemplate;
    } else {
      throw new Error(
        `${opts.template} is not a supported template, please choose from: ${INFRA_STARTER_TEMPLATES.join(", ")}`,
      );
    }
    logger.debug(`Selected template: ${template}`);
    repoToClone = TEMPLATE_TO_REPO_MAP[template];
  }

  if (infraDirName == null) {
    let defaultName = "ixora-workspace-project";
    if (opts.url != null) defaultName = basename(opts.url).split(".")[0];
    else defaultName = TEMPLATE_TO_NAME_MAP[template] ?? "agentos-docker";
    infraDirName = await input({ message: "Workspace Project Directory", default: defaultName });
  }

  if (repoToClone == null) {
    logger.error("URL or Template is required");
    return null;
  }

  const infraRootPath = join(currentDir, infraDirName);
  if (existsSync(infraRootPath)) {
    logger.error(
      `Directory ${infraRootPath} exists, please delete it or choose another name.`,
    );
    return null;
  }

  printInfo("\nCreating your new AgentOS codebase...");
  logger.debug(`Cloning: ${repoToClone}`);
  try {
    await execa("git", ["clone", "--depth", "1", repoToClone, infraRootPath], {
      stdio: "inherit",
    });
  } catch (e) {
    logger.error(e);
    return null;
  }

  // Remove the cloned .git folder.
  const dotGit = join(infraRootPath, ".git");
  if (existsSync(dotGit)) {
    try {
      rmSync(dotGit, { recursive: true, force: true });
    } catch (e) {
      logWarning(`Failed to delete ${dotGit}: ${String(e)}`);
      logWarning("Please delete the .git folder manually");
    }
  }

  config.addNewInfraToConfig(infraRootPath);

  if (isDockerOnlyProject(infraRootPath)) {
    logger.debug("Docker only project detected - skipping secrets setup");
  } else {
    try {
      const infraDirPath = getInfraDirPath(infraRootPath);
      if (infraDirPath != null) {
        const secretsDir = join(infraDirPath, "secrets");
        const exampleSecretsDir = join(infraDirPath, "example_secrets");
        if (existsSync(exampleSecretsDir)) {
          printInfo(`Creating ${secretsDir}`);
          cpSync(exampleSecretsDir, secretsDir, { recursive: true });
        }
      } else {
        logWarning("Could not find infra directory - skipping secrets setup");
      }
    } catch (e) {
      logWarning(`Could not create infra/secrets: ${String(e)}`);
      logWarning("Please manually copy infra/example_secrets to infra/secrets");
    }
  }

  const infraConfig = config.createOrUpdateInfraConfig(infraRootPath, true);
  if (infraConfig != null) {
    const systemId = registerTemplateSystem(
      infraRootPath,
      opts.port ?? undefined,
    );
    const rel = relative(currentDir, infraRootPath);
    printInfo("\n--------------------------------");
    printInfo(`Done! Your new AgentOS codebase is available at: ./${rel}\n`);
    printInfo(`Please run \`cd ./${rel}\` and:\n`);
    printInfo("1. Start your AgentOS -> `ixora workspace up`");
    printInfo("2. Stop your AgentOS  -> `ixora workspace down`");
    if (systemId != null) {
      printInfo(
        `\nRegistered as system '${systemId}'. Once started, target it with:`,
      );
      printInfo(`   ixora --system ${systemId} agents list`);
    }
    printInfo("--------------------------------");
    return infraConfig;
  }
  printInfo("AgentOS codebase setup unsuccessful. Please try again.");
  return null;
}

export function setupInfraConfigFromDir(infraRootPath: string): InfraConfig | null {
  let config = IxoraInfraConfig.fromSavedConfig();
  if (config == null) {
    config = initializeCli();
    if (config == null) {
      logConfigNotAvailableMsg();
      return null;
    }
  }
  const infraDirPath = getInfraDirPath(infraRootPath);
  if (infraDirPath != null) {
    logger.debug(`Found the \`infra\` configuration at: ${infraDirPath}`);
  } else {
    logger.debug("No infra directory found, but continuing setup");
  }
  const infraConfig = config.createOrUpdateInfraConfig(infraRootPath, true);
  if (infraConfig == null) {
    logger.error(`Failed to create InfraConfig for ${infraRootPath}`);
    return null;
  }
  return infraConfig;
}

export interface InfraActionTargets {
  targetEnv?: string | null;
  targetInfra?: string | null;
  targetGroup?: string | null;
  targetName?: string | null;
  targetType?: string | null;
  dryRun?: boolean;
  autoConfirm?: boolean;
  force?: boolean | null;
  pull?: boolean | null;
}

/** Returns true if every targeted resource was created (or there was nothing to do / dry-run). */
export async function startInfra(
  infraConfig: InfraConfig,
  t: InfraActionTargets = {},
): Promise<boolean> {
  printHeading(`Starting AgentOS workspace: ${basename(infraConfig.infraRootPath)}`);
  await infraConfig.setLocalEnv();

  const groups: InfraResources[] = await infraConfig.getResources(
    t.targetEnv,
    t.targetInfra,
    "create",
  );
  let numRgsCreated = 0;
  let numResourcesCreated = 0;
  let numResourcesToCreate = 0;
  if (groups.length === 0) {
    printInfo("No resources to create");
    return true;
  }
  for (const rg of groups) {
    const [created, total] = await rg.createResources({
      groupFilter: t.targetGroup,
      nameFilter: t.targetName,
      typeFilter: t.targetType,
      dryRun: t.dryRun,
      autoConfirm: t.autoConfirm,
      force: t.force,
      pull: t.pull,
    });
    if (created > 0) numRgsCreated += 1;
    numResourcesCreated += created;
    numResourcesToCreate += total;
  }
  if (t.dryRun) return true;
  const success = numResourcesCreated === numResourcesToCreate;
  if (numResourcesCreated > 0) {
    printHeading(`\n--**-- ResourceGroups deployed: ${numRgsCreated}/${groups.length}\n`);
  }
  if (!success) logger.error("Some resources failed to create, please check logs");
  return success;
}

/** Returns true if every targeted resource was deleted (or there was nothing to do / dry-run). */
export async function stopInfra(
  infraConfig: InfraConfig,
  t: InfraActionTargets = {},
): Promise<boolean> {
  printHeading(`Stopping workspace: ${basename(infraConfig.infraRootPath)}`);
  await infraConfig.setLocalEnv();

  const groups = await infraConfig.getResources(t.targetEnv, t.targetInfra, "delete");
  let numRgsDeleted = 0;
  let numResourcesDeleted = 0;
  let numResourcesToDelete = 0;
  if (groups.length === 0) {
    printInfo("No resources to delete");
    return true;
  }
  for (const rg of groups) {
    const [deleted, total] = await rg.deleteResources({
      groupFilter: t.targetGroup,
      nameFilter: t.targetName,
      typeFilter: t.targetType,
      dryRun: t.dryRun,
      autoConfirm: t.autoConfirm,
      force: t.force,
    });
    if (deleted > 0) numRgsDeleted += 1;
    numResourcesDeleted += deleted;
    numResourcesToDelete += total;
  }
  if (t.dryRun) return true;
  const success = numResourcesDeleted === numResourcesToDelete;
  if (numResourcesDeleted > 0) {
    printHeading(`\n--**-- ResourceGroups deleted: ${numRgsDeleted}/${groups.length}\n`);
  }
  if (!success) logger.error("Some resources failed to delete, please check logs");
  return success;
}

/** Returns true if every targeted resource was updated (or there was nothing to do / dry-run). */
export async function updateInfra(
  infraConfig: InfraConfig,
  t: InfraActionTargets = {},
): Promise<boolean> {
  printHeading(`Updating workspace: ${basename(infraConfig.infraRootPath)}`);
  await infraConfig.setLocalEnv();

  const groups = await infraConfig.getResources(t.targetEnv, t.targetInfra, "create");
  let numRgsUpdated = 0;
  let numResourcesUpdated = 0;
  let numResourcesToUpdate = 0;
  if (groups.length === 0) {
    printInfo("No resources to update");
    return true;
  }
  for (const rg of groups) {
    const [updated, total] = await rg.updateResources({
      groupFilter: t.targetGroup,
      nameFilter: t.targetName,
      typeFilter: t.targetType,
      dryRun: t.dryRun,
      autoConfirm: t.autoConfirm,
      force: t.force,
      pull: t.pull,
    });
    if (updated > 0) numRgsUpdated += 1;
    numResourcesUpdated += updated;
    numResourcesToUpdate += total;
  }
  if (t.dryRun) return true;
  const success = numResourcesUpdated === numResourcesToUpdate;
  if (numResourcesUpdated > 0) {
    printHeading(`\n--**-- ResourceGroups updated: ${numRgsUpdated}/${groups.length}\n`);
  }
  if (!success) logger.error("Some resources failed to update, please check logs");
  return success;
}

export function deleteInfra(
  config: IxoraInfraConfig,
  infraToDelete: string[] | null,
): void {
  if (infraToDelete == null || infraToDelete.length === 0) {
    printHeading("No workspace to delete");
    return;
  }
  for (const infraRoot of infraToDelete) {
    // Drop the matching template system first (scan by workspace path —
    // collision/rename-proof). Best-effort: a registry hiccup must not block
    // deleting the workspace record.
    try {
      const sys = findTemplateByWorkspace(infraRoot);
      if (sys != null) {
        removeSystem(sys.id);
        printInfo(`Removed system '${sys.id}'`);
      }
    } catch (e) {
      logWarning(`Could not remove system for ${infraRoot}: ${String(e)}`);
    }
    config.deleteInfra(infraRoot);
  }
}
