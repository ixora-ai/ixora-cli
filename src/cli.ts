import {
  Argument,
  Command,
  Help,
  type HelpConfiguration,
  Option,
} from "commander";
import chalk from "chalk";
import {
  loginCommand,
  logoutCommand,
  uiCommand,
  whoamiCommand,
} from "./agentos/access.js";
import { agentsCommand } from "./agentos/agents.js";
import { approvalsCommand } from "./agentos/approvals.js";
import { chatCommand } from "./agentos/chat.js";
import { componentsCommand as agnoComponentsCommand } from "./agentos/components.js";
import { connectionsCommand } from "./agentos/connections.js";
import { databasesCommand } from "./agentos/databases.js";
import { docsCommand } from "./agentos/docs.js";
import { evalsCommand } from "./agentos/evals.js";
import { exploreCommand } from "./agentos/explore.js";
import { healthCommand } from "./agentos/health.js";
import { knowledgeCommand } from "./agentos/knowledge.js";
import { learningsCommand } from "./agentos/learnings.js";
import { memoriesCommand } from "./agentos/memories.js";
import { metricsCommand } from "./agentos/metrics.js";
import { modelsCommand as agnoModelsCommand } from "./agentos/models.js";
import { registriesCommand } from "./agentos/registries.js";
import { schedulesCommand } from "./agentos/schedules.js";
import { secretsCommand } from "./agentos/secrets.js";
import { serviceAccountsCommand } from "./agentos/service-accounts.js";
import { sessionsCommand } from "./agentos/sessions.js";
import { statusCommand as agnoStatusCommand } from "./agentos/status.js";
import { teamsCommand } from "./agentos/teams.js";
import { toolkitsCommand } from "./agentos/toolkits.js";
import { tracesCommand } from "./agentos/traces.js";
import { usersCommand } from "./agentos/users.js";
import { workflowsCommand } from "./agentos/workflows.js";
import { instanceLabel } from "./lib/agentos-client.js";
import { setAgentOSContext } from "./lib/agentos-context.js";
import { getOutputFormat } from "./lib/agentos-output.js";
import { identityLine, signedInAs } from "./lib/identity.js";
import {
  type ResolverFlags,
  resolveAgentOSTargetOrExit,
} from "./lib/agentos-resolver.js";
import { SCRIPT_VERSION } from "./lib/constants.js";
import { warnOnServerVersionSkew } from "./lib/version-gate.js";
import { cmdVersion } from "./commands/version.js";
import { cmdStatus } from "./commands/status.js";
import { cmdStart } from "./commands/start.js";
import { cmdStop } from "./commands/stop.js";
import { cmdRestart } from "./commands/restart.js";
import { cmdLogs } from "./commands/logs.js";
import { cmdUpgrade } from "./commands/upgrade.js";
import { cmdUninstall } from "./commands/uninstall.js";
import { cmdInstall } from "./commands/install.js";
import { cmdRegister } from "./commands/register.js";
import {
  cmdConfigShow,
  cmdConfigSet,
  cmdConfigEdit,
} from "./commands/config.js";
import { cmdSecretsStatus } from "./commands/secrets.js";
import { cmdPacksList, cmdPacksSelect } from "./commands/packs.js";
import {
  cmdSystemAdd,
  cmdSystemRemove,
  cmdSystemList,
  cmdSystemStart,
  cmdSystemStop,
  cmdSystemRestart,
} from "./commands/system.js";
import { readSystems, systemIdExists } from "./lib/systems.js";
import {
  cmdInstancesAdd,
  cmdInstancesList,
  cmdInstancesDefault,
} from "./commands/instances.js";
import {
  cmdModelsShow,
  cmdModelsList,
  cmdModelsAdd,
  cmdModelsSet,
} from "./commands/models.js";
import {
  cmdModelsDiscover,
  cmdModelsEndpointAdd,
  cmdModelsEndpointList,
  cmdModelsEndpointRemove,
  cmdModelsEndpointShow,
  cmdModelsMigrate,
} from "./commands/models-endpoints.js";
import { buildWorkspaceCommand } from "./commands/workspace/index.js";
import { skillsCommand } from "./commands/skills.js";
import {
  cmdFeaturesList,
  cmdFeaturesEnable,
  cmdFeaturesDisable,
} from "./commands/features.js";
import { isStackHintName, registerStackHints } from "./lib/stack-hints.js";
import { type FeatureName, isFeatureEnabled } from "./lib/features.js";
import { die } from "./lib/ui.js";

/**
 * Custom help that lists Commands before Options. Mirrors Commander's
 * default formatHelp but swaps the order of the Commands and Options
 * sections, so `ixora --help` surfaces what users can do first and the
 * global flags second.
 */
const commandsFirstHelp: HelpConfiguration = {
  showGlobalOptions: true,
  // Bold every section header (Usage:, the command groups, Options:, Global
  // Options:, Arguments:) so the help reads like the gh CLI's. Commander strips
  // these ANSI codes automatically when the output isn't a color TTY (piped,
  // NO_COLOR, `--no-color`), so JSON and piped output stay plain.
  styleTitle(str) {
    return chalk.bold(str);
  },
  // Hide the deprecated `infra` alias from the `workspace` entry in help
  // listings and from its own `Usage:` line (it still works as an alias).
  // Other aliases (e.g. `show-sys`) render normally.
  subcommandTerm(cmd) {
    const term = Help.prototype.subcommandTerm.call(this as Help, cmd);
    return cmd.name() === "workspace" ? term.replace("|infra", "") : term;
  },
  commandUsage(cmd) {
    const usage = Help.prototype.commandUsage.call(this as Help, cmd);
    return cmd.name() === "workspace"
      ? usage.replace("workspace|infra", "workspace")
      : usage;
  },
  formatHelp(cmd, helper) {
    const termWidth = helper.padWidth(cmd, helper);
    const helpWidth = helper.helpWidth ?? 80;
    const self = this as Help;

    const callFormatItem = (term: string, description: string) =>
      helper.formatItem(term, termWidth, description, helper);

    let output: string[] = [
      `${helper.styleTitle("Usage:")} ${helper.styleUsage(helper.commandUsage(cmd))}`,
      "",
    ];

    const description = helper.commandDescription(cmd);
    if (description.length > 0) {
      output = output.concat([
        helper.boxWrap(
          helper.styleCommandDescription(description),
          helpWidth,
        ),
        "",
      ]);
    }

    const argumentList = helper.visibleArguments(cmd).map((arg) =>
      callFormatItem(
        helper.styleArgumentTerm(helper.argumentTerm(arg)),
        helper.styleArgumentDescription(helper.argumentDescription(arg)),
      ),
    );
    output = output.concat(
      self.formatItemList("Arguments:", argumentList, helper),
    );

    const commandGroups = self.groupItems(
      [...cmd.commands],
      helper.visibleCommands(cmd),
      (sub) => sub.helpGroup() || "Commands:",
    );
    commandGroups.forEach((commands, group) => {
      const commandList = commands.map((sub) =>
        callFormatItem(
          helper.styleSubcommandTerm(helper.subcommandTerm(sub)),
          helper.styleSubcommandDescription(helper.subcommandDescription(sub)),
        ),
      );
      output = output.concat(self.formatItemList(group, commandList, helper));
    });

    const optionGroups = self.groupItems(
      [...cmd.options],
      helper.visibleOptions(cmd),
      (option) => option.helpGroupHeading ?? "Options:",
    );
    optionGroups.forEach((options, group) => {
      const optionList = options.map((option) =>
        callFormatItem(
          helper.styleOptionTerm(helper.optionTerm(option)),
          helper.styleOptionDescription(helper.optionDescription(option)),
        ),
      );
      output = output.concat(self.formatItemList(group, optionList, helper));
    });

    if (helper.showGlobalOptions) {
      const globalOptionList = helper
        .visibleGlobalOptions(cmd)
        .map((option) =>
          callFormatItem(
            helper.styleOptionTerm(helper.optionTerm(option)),
            helper.styleOptionDescription(helper.optionDescription(option)),
          ),
        );
      output = output.concat(
        self.formatItemList("Global Options:", globalOptionList, helper),
      );
    }

    return output.join("\n");
  },
};

/**
 * Machine-readable snapshot of the command tree. Surfaced via `ixora help
 * --json` so agents can introspect the CLI without scraping `--help` text.
 */
interface CommandSchema {
  name: string;
  description: string;
  usage: string;
  args: Array<{
    name: string;
    required: boolean;
    description: string;
    choices?: readonly string[];
  }>;
  options: Array<{
    flags: string;
    description: string;
    default?: unknown;
    required: boolean;
    choices?: readonly string[];
  }>;
  commands: CommandSchema[];
}

function serializeCommand(cmd: Command): CommandSchema {
  const helper = cmd.createHelp();
  return {
    name: cmd.name(),
    description: cmd.description() || "",
    usage: cmd.usage() || "",
    args: helper.visibleArguments(cmd).map((a: Argument) => ({
      name: a.name(),
      required: a.required,
      description: a.description ?? "",
      choices: a.argChoices,
    })),
    options: helper.visibleOptions(cmd).map((o: Option) => ({
      flags: o.flags,
      description: o.description ?? "",
      default: o.defaultValue,
      required: o.mandatory ?? false,
      choices: o.argChoices,
    })),
    commands: helper
      .visibleCommands(cmd)
      .filter((c: Command) => c.name() !== "help")
      .map(serializeCommand),
  };
}

/**
 * Apply Commands-first help, normalized error output, and the help-after-error
 * hint to a command and every descendant. Commander's `configureOutput` and
 * `showHelpAfterError` are per-command (not inherited at lookup time), so
 * children handle their own parser errors with their own defaults unless we
 * walk the tree and set the same config everywhere.
 */
function applyOutputConfig(cmd: Command): void {
  cmd.configureHelp(commandsFirstHelp);
  cmd.configureOutput({
    // Commander's own parser errors arrive as `error: …`; `cmd.error(msg)`
    // hands `msg` over verbatim. Normalize both to the CLI-wide `Error:`
    // prefix so client-side validations match the writeError/handleError
    // contract instead of printing bare text.
    outputError: (str, write) => {
      write(
        /^error:/i.test(str)
          ? str.replace(/^error:/i, chalk.red("Error:"))
          : `${chalk.red("Error:")} ${str}`,
      );
    },
  });
  cmd.showHelpAfterError("(run with --help for usage)");
  for (const sub of cmd.commands) {
    applyOutputConfig(sub);
  }
}

export function createProgram(opts?: { featureConfigPath?: string }): Command {
  const program = new Command()
    .name("ixora")
    .description("A Multi-Agent Runtime for IBM i")
    .version(SCRIPT_VERSION, "-V, --cli-version", "Show CLI version number")
    .configureHelp(commandsFirstHelp)
    // ── AgentOS-targeting flags (consumed by ported agno commands) ──
    .option(
      "-i, --instance <name>",
      "Target a specific configured instance (omit to use the only running one)",
    )
    .option(
      "--url <url>",
      "Override AgentOS endpoint entirely (skips instance resolution)",
    )
    .option(
      "--key <key>",
      "Credential for this invocation: a service-account token (agno_pat_…) or a sign-in key (ixp_…)",
    )
    .option(
      "--timeout <seconds>",
      "Override request timeout in seconds",
      (v: string) => Number.parseFloat(v),
    )
    .option("--no-color", "Disable color output")
    .option(
      "--json [fields]",
      "Emit JSON; pass a comma list (e.g. --json id,name) to project fields",
    )
    .option(
      "-o, --output <format>",
      "Output format: json, table, wide, or compact (wide: tables with every column, untruncated; compact applies to run, continue, resume and runs of agents, teams and workflows; auto-detects from TTY otherwise)",
    );

  // Disable the built-in help command so we can register our own with
  // `--json` for agent introspection. Output normalization (Error: prefix +
  // help-after-error hint) is applied recursively after all commands are
  // mounted — see applyOutputConfig() at end of createProgram().
  program.addHelpCommand(false);

  // `--help` renders during option parsing, before any command action runs, so
  // the usual `handleNoColorFlag` (called inside actions) is too late to strip
  // color from the now-bolded help headers. Set NO_COLOR the moment `--no-color`
  // is parsed — commander's own help writer re-checks NO_COLOR each render and
  // strips the ANSI codes. `ixora --no-color --help` therefore prints plain.
  program.on("option:no-color", () => {
    process.env.NO_COLOR = "1";
  });

  // Gated commands (workflows/evals/approvals/schedules/workspace) are hidden
  // + disabled by default; each turns on via `ixora features enable <name>` or
  // an IXORA_FEATURE_* env override. `mountGated` mounts the real command when
  // enabled, else a hidden stub that prints an actionable "enable it" error.
  // The stub inherits the real command's aliases so deprecated spellings
  // (e.g. `ixora infra`) also land on the enable hint. `disabledFeatureNames`
  // is read by the preAction hook (skip AgentOS resolution so the disabled
  // error wins) and by the help action (actionable error / disabledFeatures
  // JSON instead of leaking a stub help screen).
  const featureConfigPath = opts?.featureConfigPath;
  const disabledFeatureNames = new Set<string>();
  const mountGated = (name: FeatureName, real: Command): void => {
    if (isFeatureEnabled(name, featureConfigPath)) {
      program.addCommand(real);
    } else {
      registerDisabledFeatureStub(program, name, real.aliases());
      disabledFeatureNames.add(name);
    }
  };

  // The preAction hook fires before any subcommand's action. For commands
  // mounted directly under the root (the ported agno tree), we resolve the
  // AgentOS target from --instance / .env / running-container state and stash
  // it on the process-level context. Stack commands skip this — they have
  // their own targeting (positional system IDs, etc).
  program.hook("preAction", async (thisCmd, actionCmd) => {
    if (isUnderStack(actionCmd)) return;
    // `ixora workspace` manages workspaces via Docker directly; it has no AgentOS
    // target, so skip resolution (like stack).
    if (isUnderWorkspace(actionCmd)) return;
    // `ixora instances` manages the instance registry (list/add/remove/default);
    // it talks to no running AgentOS, so skip resolution (like stack/workspace).
    if (isUnderInstances(actionCmd)) return;
    // `ixora features` toggles client-side command-gating flags; no AgentOS target.
    if (isUnderFeatures(actionCmd)) return;
    // `ixora skills` installs the skill bundle by shelling out to `npx skills`;
    // it talks to no running AgentOS, so skip resolution (like stack/workspace).
    if (isUnderSkills(actionCmd)) return;
    // Disabled-feature stubs (hidden, top-level) emit their own "enable it"
    // error; skip resolution so it isn't pre-empted by a "no system" error.
    if (
      actionCmd.parent === program &&
      disabledFeatureNames.has(actionCmd.name())
    ) {
      return;
    }
    // The hint shims (e.g. `ixora restart` → "use ixora stack restart") are
    // mounted as direct children of the root program. Only short-circuit
    // when the action command IS one of those top-level hints; matching by
    // leaf name alone would also catch e.g. `ixora knowledge config` whose
    // leaf name happens to be `config`.
    if (
      actionCmd.parent === program &&
      isStackHintName(actionCmd.name())
    ) {
      return;
    }
    // `ixora chat` resolves its own target inside its action so it can
    // prompt the user on ambiguity instead of exiting here.
    if (actionCmd.parent === program && actionCmd.name() === "chat") return;
    // `ixora help [command]` only prints help/JSON — it never needs a target
    // (and must not require a configured system for agent introspection).
    if (actionCmd.parent === program && actionCmd.name() === "help") return;

    const opts = thisCmd.opts();
    const flags: ResolverFlags = {
      instance: typeof opts.instance === "string" ? opts.instance : undefined,
      url: typeof opts.url === "string" ? opts.url : undefined,
      key: typeof opts.key === "string" ? opts.key : undefined,
      timeout: typeof opts.timeout === "number" ? opts.timeout : undefined,
    };
    const ctx = await resolveAgentOSTargetOrExit(flags);
    setAgentOSContext(ctx);
    // One `GET /info` for the target: a server of another major gets a
    // one-line warning. A workspace runs its own AgentOS, not Ixora.
    if (ctx.kind !== "workspace") {
      await warnOnServerVersionSkew(ctx.baseUrl, ctx.instanceId ?? ctx.baseUrl);
    }

    // One dim stderr line naming the instance and who you are on it, for a
    // person at a terminal, under the command's output. Written on exit, so a
    // command that fails (a 403, say) still says who ran it, and it reads the
    // token this command just exchanged. Not for JSON or compact output, and not
    // for commands that show it themselves: whoami, login and logout report the
    // identity, and the browse views draw their own header.
    const leaf = actionCmd.name();
    const group = actionCmd.parent?.name();
    if (
      process.stderr.isTTY &&
      !process.env.IXORA_NO_IDENTITY &&
      getOutputFormat(actionCmd) === "table" &&
      !(actionCmd.parent === program && ["whoami", "login", "logout"].includes(leaf)) &&
      !(leaf === "browse" && (group === "sessions" || group === "traces"))
    ) {
      const instance = instanceLabel(actionCmd);
      process.once("exit", () => {
        process.stderr.write(`${identityLine(instance, signedInAs(ctx.securityKey))}\n`);
      });
    }
  });

  // ── `ixora instances` — the unified AgentOS directory ─────────────────────
  // Listed first: it's the cross-kind view (stack / external / workspace) plus
  // external registration and default-target selection. Provisioning stays in
  // `stack` (stack instances) and `workspace` (workspace instances); this
  // command never lifecycles anything.
  const instancesCmd = program
    .command("instances")
    .description(
      "List, register, and target AgentOS instances",
    )
    .configureHelp(commandsFirstHelp);

  instancesCmd
    .command("list", { isDefault: true })
    .description("List every configured instance (stopped workspaces are marked)")
    .action(async (_opts: unknown, command: Command) => {
      await cmdInstancesList(command);
    });

  instancesCmd
    .command("add")
    .description("Register an external AgentOS URL")
    .option("--id <id>", "Pre-fill the instance ID")
    .option("--name <name>", "Pre-fill the display name")
    // `--url`/`--key` are program-level globals (Commander parses them from
    // anywhere in argv), so the registration flags use the `agentos-` prefix.
    .option(
      "--agentos-url <url>",
      "Pre-fill the AgentOS URL (e.g. http://localhost:8080)",
    )
    .option(
      "--agentos-key <key>",
      "Store a credential instead of signing in: a service-account token (agno_pat_…) or a sign-in key (ixp_…)",
    )
    .option("--invite <code>", "Sign in with a one-time invite or reset code (ixc_…)")
    .option("--password-stdin", "Read the new password for --invite from stdin")
    .action(
      async (opts: {
        id?: string;
        name?: string;
        agentosUrl?: string;
        agentosKey?: string;
        invite?: string;
        passwordStdin?: boolean;
      }) => {
        await cmdInstancesAdd({
          id: opts.id,
          name: opts.name,
          url: opts.agentosUrl,
          key: opts.agentosKey,
          invite: opts.invite,
          passwordStdin: opts.passwordStdin,
        });
      },
    );

  instancesCmd
    .command("remove")
    .argument("<id>", "Instance ID to remove (any kind)")
    .description("Remove an instance from the directory (stack, external, or workspace)")
    .action((id: string) => {
      cmdSystemRemove(id);
    });

  instancesCmd
    .command("default")
    .argument(
      "[id]",
      "Instance ID to set as the default; omit to show the current default",
    )
    .option("--clear", "Unset the default instance")
    .description(
      "Set, show, or clear the default instance used when 2+ are available and --instance is omitted",
    )
    .action((id: string | undefined, opts: { clear?: boolean }) => {
      cmdInstancesDefault(id, opts);
    });

  // All stack-management commands live under `ixora stack <cmd>`.
  // The top-level command surface is reserved for AgentOS runtime commands
  // (agents, teams, traces, sessions, ...) ported from agno-cli.
  const stackCmd = program
    .command("stack")
    .description(
      "Manage the local Ixora stack",
    )
    .configureHelp(commandsFirstHelp)
    .option(
      "--profile <name>",
      "Stack shape: full (DB + API + UI) or headless (DB + API, no UI) [default: full]",
    )
    .option("--runtime <name>", "Force container runtime (docker or podman)");

  stackCmd
    .command("install")
    .option(
      "--packs <ids>",
      "Non-interactive pack selection: comma-separated pack ids, or 'all'. Omit for the picker.",
    )
    .option("--image-version <tag>", "Pin image version (e.g., v1.2.0)")
    .option("--no-pull", "Skip pulling images")
    .description("First-time setup (interactive)")
    .action(
      async (opts: { packs?: string; imageVersion?: string; pull?: boolean }) => {
        await cmdInstall({ ...stackCmd.opts(), ...opts });
      },
    );

  stackCmd
    .command("register")
    .option("--with-token", "Read the token from stdin instead of prompting")
    .description(
      "Register the registry token for the private images and log in to ghcr.io",
    )
    .action(async (opts: { withToken?: boolean }) => {
      await cmdRegister({ ...stackCmd.opts(), ...opts });
    });

  // start/stop/restart accept a target that is EITHER a configured instance id
  // (start just that instance's api- service) OR a raw compose service
  // name (legacy) OR omitted (all services). A configured id wins the dispatch;
  // cmdSystem* validates the id is a lifecycle-manageable stack instance.
  stackCmd
    .command("start")
    .argument("[target]", "Instance id or service name (omit for all services)")
    .description("Start an instance by id, a specific service, or all services")
    .action(async (target?: string) => {
      if (target && systemIdExists(target)) await cmdSystemStart(target);
      else await cmdStart(stackCmd.opts(), target);
    });

  stackCmd
    .command("stop")
    .argument("[target]", "Instance id or service name (omit for all services)")
    .description("Stop an instance by id, a specific service, or all services")
    .action(async (target?: string) => {
      if (target && systemIdExists(target)) await cmdSystemStop(target);
      else await cmdStop(stackCmd.opts(), target);
    });

  stackCmd
    .command("restart")
    .argument("[target]", "Instance id or service name (omit for all services)")
    .description("Restart an instance by id, a specific service, or all services")
    .action(async (target?: string) => {
      if (target && systemIdExists(target)) await cmdSystemRestart(target);
      else await cmdRestart(stackCmd.opts(), target);
    });

  stackCmd
    .command("status")
    .description("Show service status and deployed profile")
    .action(async () => {
      await cmdStatus(stackCmd.opts());
    });

  stackCmd
    .command("upgrade")
    .description("Pull latest images and restart")
    .argument("[version]", "Target version (e.g., 1.2.0 or v1.2.0)")
    .option("--image-version <tag>", "Target version (same as the argument)")
    .option("--no-pull", "Skip pulling images")
    .action(
      async (
        version: string | undefined,
        opts: { imageVersion?: string; pull?: boolean },
      ) => {
        await cmdUpgrade({ ...stackCmd.opts(), ...opts, version });
      },
    );

  stackCmd
    .command("uninstall")
    .description("Stop services and remove images")
    .option("--purge", "Also remove volumes, ~/.ixora and its keyring entries")
    .action(async (opts: { purge?: boolean }) => {
      await cmdUninstall({ ...stackCmd.opts(), ...opts });
    });

  stackCmd
    .command("logs")
    .argument("[service]", "Service to show logs for (omit for all)")
    .description("Tail service logs")
    .action(async (service?: string) => {
      await cmdLogs(stackCmd.opts(), service);
    });

  stackCmd
    .command("version")
    .description("Show CLI and image versions")
    .action(async () => {
      await cmdVersion(stackCmd.opts());
    });

  // Config subcommands
  const configCmd = stackCmd
    .command("config")
    .description("View and edit deployment configuration");

  configCmd
    .command("show", { isDefault: true })
    .description("Show current configuration")
    .action(() => {
      cmdConfigShow();
    });

  configCmd
    .command("set")
    .argument("<key>", "Configuration key")
    .argument("<value>", "Configuration value")
    .option(
      "--secret",
      "Store the value in the OS keyring; .env holds only a reference",
    )
    .description("Set a configuration value")
    .action((key: string, value: string, opts: { secret?: boolean }) => {
      cmdConfigSet(key, value, opts);
    });

  configCmd
    .command("edit")
    .description("Open the .env configuration in your editor")
    .action(async () => {
      await cmdConfigEdit();
    });

  // `ixora stack secrets` — OS-keyring secret storage.
  const secretsCmd = stackCmd
    .command("secrets")
    .description("Manage secret storage (OS keyring)");

  secretsCmd
    .command("status", { isDefault: true })
    .description("Show keyring availability and which keys are references")
    .action(() => {
      cmdSecretsStatus();
    });

  // `ixora stack packs` — view and select which packs an instance deploys.
  const packsCmd = stackCmd
    .command("packs")
    .description("View and select which packs are enabled");

  packsCmd
    .command("list", { isDefault: true })
    .argument("[instance]", "Instance ID — mark which packs are enabled on it")
    .option("--refresh", "Re-fetch the manifest from the image (ignore cache)")
    .option("--image <ref>", "Override the image reference used to fetch the manifest")
    .description("List available packs and which are enabled")
    .action(
      async (
        instance: string | undefined,
        opts: { refresh?: boolean; image?: string },
      ) => {
        await cmdPacksList(instance, opts);
      },
    );

  packsCmd
    .command("select")
    .argument("[instance]", "Instance ID — omit to pick interactively")
    .option(
      "--packs <ids>",
      "Non-interactive: comma-separated pack ids, or 'all'. Omit for the picker.",
    )
    .option("--image <ref>", "Override the image reference used to fetch the manifest")
    .description("Choose which packs are enabled on an instance")
    .action(
      async (
        instance: string | undefined,
        opts: { packs?: string; image?: string },
      ) => {
        await cmdPacksSelect(instance, opts);
      },
    );

  // Instance provisioning lives directly under `stack` (a `stack` instance is
  // one ixora-provisioned local compose stack). External/workspace instances
  // are registered via `ixora instances add` / `ixora workspace create`.
  stackCmd
    .command("add")
    .description("Provision a new local stack instance")
    .option("--id <id>", "Pre-fill the instance ID")
    .option("--name <name>", "Pre-fill the display name")
    .action(async (opts: { id?: string; name?: string }) => {
      await cmdSystemAdd({ id: opts.id, name: opts.name });
    });

  stackCmd
    .command("remove")
    .argument("<id>", "Instance ID to remove")
    .description("Remove a local stack instance by ID")
    .action((id: string) => {
      const sys = readSystems().find((s) => s.id === id);
      if (sys && sys.kind !== "stack") {
        die(
          `'${id}' is ${sys.kind === "external" ? "an external" : "a workspace"} instance, not a stack instance. Remove it with: ixora instances remove ${id}`,
        );
      }
      cmdSystemRemove(id);
    });

  stackCmd
    .command("list")
    .description("List local stack instances (see `ixora instances` for all kinds)")
    .action(() => {
      cmdSystemList();
    });

  // Models subcommands — the local model registry
  const modelsCmd = stackCmd
    .command("models")
    .description("Manage the model registry: list, add, and set models");

  modelsCmd
    .command("list", { isDefault: true })
    .description("List configured models")
    .option("--json", "Output as JSON")
    .action(async (options: { json?: boolean }) => {
      await cmdModelsList(options);
    });

  modelsCmd
    .command("show")
    .description("Show current provider configuration")
    .action(() => {
      cmdModelsShow();
    });

  modelsCmd
    .command("add")
    .argument(
      "[model]",
      "Model in provider:model-id form (interactive when omitted)",
    )
    .option("--force", "Skip the runnable-provider check")
    .description("Add a model to the registry")
    .action(async (model: string | undefined, options: { force?: boolean }) => {
      await cmdModelsAdd(model, options);
    });

  modelsCmd
    .command("set")
    .argument(
      "[model]",
      "Model (provider:model-id), endpoint, or provider name (interactive picker when omitted)",
    )
    .option(
      "--team-member",
      "Set the team-member model override instead of the base model",
    )
    .option(
      "--team-leader",
      "Set the team-leader model override instead of the base model",
    )
    .option("--force", "Skip the runnable-provider check")
    .description("Set the base model, or a team-member / team-leader override")
    .action(
      async (
        model: string | undefined,
        options: {
          teamMember?: boolean;
          teamLeader?: boolean;
          force?: boolean;
        },
      ) => {
        await cmdModelsSet(model, options);
      },
    );

  modelsCmd
    .command("discover")
    .argument("[endpoint]", "Endpoint name (implicit when only one exists)")
    .option("--json", "Output as JSON")
    .description("List the models an OpenAI-compatible endpoint serves")
    .action(async (endpoint: string | undefined, options: { json?: boolean }) => {
      await cmdModelsDiscover(endpoint, options);
    });

  modelsCmd
    .command("migrate")
    .option("--name <name>", "Endpoint name for the migrated config", "compat")
    .option("--yes", "Apply without the interactive confirmation")
    .description(
      "Migrate the legacy IXORA_OPENAI_BASE_URL config to a named endpoint",
    )
    .action(async (options: { name?: string; yes?: boolean }) => {
      await cmdModelsMigrate(options);
    });

  // Named OpenAI-compatible endpoints (IXORA_ENDPOINTS)
  const endpointCmd = modelsCmd
    .command("endpoint")
    .description("Manage named OpenAI-compatible endpoints (vLLM, LiteLLM, ...)");

  endpointCmd
    .command("add")
    .argument("[name]", "Endpoint name — becomes the model prefix")
    // --base-url, not --url: the global AgentOS-targeting --url would
    // swallow a same-named subcommand flag.
    .option("--base-url <url>", "Endpoint base URL (include the /v1 path)")
    .option("--api-key <key>", "Bearer token (omit for no-auth endpoints)")
    .option("--discover", "Catalog every model the endpoint serves")
    .description("Add or update a named endpoint")
    .action(
      async (
        name: string | undefined,
        options: { baseUrl?: string; apiKey?: string; discover?: boolean },
      ) => {
        await cmdModelsEndpointAdd(name, { ...options, url: options.baseUrl });
      },
    );

  endpointCmd
    .command("list", { isDefault: true })
    .option("--json", "Output as JSON")
    .description("List named endpoints")
    .action((options: { json?: boolean }) => {
      cmdModelsEndpointList(options);
    });

  endpointCmd
    .command("show")
    .argument("<name>", "Endpoint name")
    .description("Show one endpoint's configuration and referencing models")
    .action((name: string) => {
      cmdModelsEndpointShow(name);
    });

  endpointCmd
    .command("remove")
    .argument("<name>", "Endpoint name")
    .option("--prune", "Also remove catalog entries referencing the endpoint")
    .option(
      "--keep-models",
      "Leave referencing catalog entries in place (they stop resolving)",
    )
    .description("Remove a named endpoint")
    .action(
      async (
        name: string,
        options: { prune?: boolean; keepModels?: boolean },
      ) => {
        await cmdModelsEndpointRemove(name, options);
      },
    );

  // Instance access, listed under Management: who you are on the target
  // instance, signing in and out, the users and service accounts, your IBM i
  // sign-ons, the external MCP servers agents call, and instance secrets. They resolve a target through the
  // preAction hook like every AgentOS command — the help sections group by
  // job, not by whether a running AgentOS is needed.
  program.addCommand(whoamiCommand);
  program.addCommand(loginCommand);
  program.addCommand(logoutCommand);
  program.addCommand(uiCommand);
  program.addCommand(usersCommand);
  program.addCommand(serviceAccountsCommand);
  program.addCommand(connectionsCommand);
  program.addCommand(toolkitsCommand);
  program.addCommand(secretsCommand);

  // `ixora workspace <cmd>` — create/manage AgentOS workspaces (alias:
  // `infra`). Gated off by default. Mounted here (before the agno tree) so
  // the Development help section renders between Management and Runtime —
  // the hidden stub anchors the section position even when disabled.
  mountGated("workspace", buildWorkspaceCommand());

  // Friendly hints for users who type `ixora restart` / `start` / etc. without
  // the `stack` prefix (those commands moved under `ixora stack` in v0.2.0).
  // Registered before the agno tree so shim names don't shadow real commands —
  // none of the hint names collide with top-level agno commands.
  registerStackHints(program);

  // ── Mount the ported agno tree at top level ────────────────────────────
  // `ixora chat` — the interactive front door. Mounted first so it leads the
  // Runtime help section. It resolves its own target inside its action, so
  // the preAction hook skips it.
  program.addCommand(chatCommand);
  program.addCommand(agentsCommand);
  program.addCommand(teamsCommand);
  mountGated("workflows", workflowsCommand);
  program.addCommand(tracesCommand);
  program.addCommand(sessionsCommand);
  program.addCommand(memoriesCommand);
  program.addCommand(learningsCommand);
  program.addCommand(knowledgeCommand);
  mountGated("evals", evalsCommand);
  mountGated("approvals", approvalsCommand);
  mountGated("schedules", schedulesCommand);
  program.addCommand(metricsCommand);
  program.addCommand(databasesCommand);
  program.addCommand(registriesCommand);
  program.addCommand(agnoComponentsCommand);
  program.addCommand(agnoModelsCommand);
  program.addCommand(agnoStatusCommand);
  program.addCommand(healthCommand);
  program.addCommand(docsCommand);

  // ── `ixora skills` — install the skill bundle via `npx skills` ────────────
  // A setup/utility surface (like features/workspace): no AgentOS target (the
  // preAction hook skips it via isUnderSkills). Mounted directly, never gated.
  program.addCommand(skillsCommand);

  // `ixora explore` — read the IBM i as a stored connection while building an
  // agent. Development, not Runtime: it is an authoring tool (it still resolves
  // an instance through the preAction hook, like every AgentOS command).
  program.addCommand(exploreCommand);

  // ── `ixora features` — toggle gated command groups (client-side flags) ────
  // Listed last (right above `help`): it's a meta/management surface, not a
  // runtime command. Never gated itself; manages ~/.ixora/config.yaml and has
  // no AgentOS target (the preAction hook skips it via isUnderFeatures).
  const featuresCmd = program
    .command("features")
    .description("Enable or disable experimental command groups")
    .configureHelp(commandsFirstHelp);

  featuresCmd
    .command("list", { isDefault: true })
    .description("List gated features and whether each is enabled")
    .action(async (_opts: unknown, command: Command) => {
      await cmdFeaturesList(command, featureConfigPath);
    });

  featuresCmd
    .command("enable")
    .argument("[name...]", "Feature(s) to enable")
    .description("Enable one or more gated command groups")
    .action((names: string[]) => {
      cmdFeaturesEnable(names, featureConfigPath);
    });

  featuresCmd
    .command("disable")
    .argument("[name...]", "Feature(s) to disable")
    .description("Disable one or more gated command groups")
    .action((names: string[]) => {
      cmdFeaturesDisable(names, featureConfigPath);
    });

  // Custom `help [command]` that supports `--json` for agent introspection.
  // Registered after every other command so the JSON tree captures them all.
  program
    .command("help [command]")
    .description(
      "Display help for a command (pass --json to emit the full command tree)",
    )
    .action((commandName: string | undefined, _opts, cmd: Command) => {
      if (cmd.optsWithGlobals().json) {
        const tree = {
          ...serializeCommand(program),
          // Disabled features are hidden, so they're absent from `commands`.
          // Surface them here so agents can discover them + how to enable.
          disabledFeatures: [...disabledFeatureNames].map((name) => ({
            name,
            enable: `ixora features enable ${name}`,
          })),
        };
        process.stdout.write(`${JSON.stringify(tree, null, 2)}\n`);
        return;
      }
      // A disabled feature is mounted as a hidden stub; find() would return it
      // and outputHelp() would leak a useless screen. Emit the enable hint.
      if (commandName && disabledFeatureNames.has(commandName)) {
        printFeatureDisabled(commandName);
      }
      const target = commandName
        ? program.commands.find((c) => c.name() === commandName)
        : program;
      if (!target) {
        process.stderr.write(
          `${chalk.red("Error:")} unknown command '${commandName}'. Run \`ixora help\` to see available commands.\n`,
        );
        process.exit(1);
      }
      target.outputHelp();
    });

  // Split the top-level `--help` listing into three sections by job:
  // "Management:" (set up and administer — the local stack, the instance
  // registry, feature flags, and access to the target instance: whoami,
  // sign-in, users, service accounts, IBM i connections, toolkits, secrets),
  // "Development:" (build agents — workspaces, skills bundle, explore), and
  // "Runtime:" (run and watch agents — chat plus
  // the resource commands ported from agno-cli). The grouping is cosmetic:
  // whether a command resolves an AgentOS target is the preAction hook's call. `help` sits in Management rather than ungrouped:
  // the formatter would render an ungrouped command under a stray one-item
  // "Commands:" heading. Done after all mounts so it covers every command;
  // commandsFirstHelp's formatHelp groups by helpGroup(). Section +
  // within-section order follow mount order; hidden hint/stub shims never
  // render, so their group is irrelevant. Any new top-level command defaults
  // to "Runtime:" unless added to a set below.
  const MANAGEMENT_COMMANDS = new Set([
    "instances",
    "stack",
    "whoami",
    "login",
    "logout",
    "ui",
    "users",
    "service-accounts",
    "connections",
    "toolkits",
    "secrets",
    "features",
    "help",
  ]);
  const DEVELOPMENT_COMMANDS = new Set(["workspace", "skills", "explore"]);
  for (const cmd of program.commands) {
    cmd.helpGroup(
      MANAGEMENT_COMMANDS.has(cmd.name())
        ? "Management:"
        : DEVELOPMENT_COMMANDS.has(cmd.name())
          ? "Development:"
          : "Runtime:",
    );
  }

  // Append an Examples section to the top-level `ixora --help` (gh-style). The
  // `after` position scopes it to the root command; commander emits it through
  // the same color-aware writer as the body, so the header is bold on a color
  // TTY and stripped when piped / NO_COLOR. Three canonical entries: an agent
  // run, a resource list, and server status.
  program.addHelpText(
    "after",
    [
      "",
      chalk.bold("Examples:"),
      "  ixora agents run <agent-id> 'What tables are in the SAMPLE library?'",
      "  ixora sessions list",
      "  ixora status",
    ].join("\n"),
  );

  // Propagate help layout + error normalization to every command in the tree.
  // Done last so subcommands added via .addCommand() are covered.
  applyOutputConfig(program);

  return program;
}

/**
 * Walk a command's parent chain looking for the `stack` group. Used by the
 * preAction hook to skip AgentOS resolution for stack-management commands.
 */
function isUnderStack(cmd: Command): boolean {
  let c: Command | null = cmd;
  while (c) {
    if (c.name() === "stack") return true;
    c = c.parent;
  }
  return false;
}

/**
 * Walk a command's parent chain looking for the `workspace` group. Used by the
 * preAction hook to skip AgentOS resolution for workspace commands. Commander
 * reports the canonical `.name()` ("workspace") even when invoked via the
 * `infra` alias, so this matches both invocation paths.
 */
function isUnderWorkspace(cmd: Command): boolean {
  let c: Command | null = cmd;
  while (c) {
    if (c.name() === "workspace") return true;
    c = c.parent;
  }
  return false;
}

/**
 * Walk a command's parent chain looking for the `instances` group. Used by the
 * preAction hook to skip AgentOS resolution for registry-management commands.
 */
function isUnderInstances(cmd: Command): boolean {
  let c: Command | null = cmd;
  while (c) {
    if (c.name() === "instances") return true;
    c = c.parent;
  }
  return false;
}

/**
 * Walk a command's parent chain looking for the `features` group. Used by the
 * preAction hook to skip AgentOS resolution for the flag-management surface.
 */
function isUnderFeatures(cmd: Command): boolean {
  let c: Command | null = cmd;
  while (c) {
    if (c.name() === "features") return true;
    c = c.parent;
  }
  return false;
}

/**
 * Walk a command's parent chain looking for the TOP-LEVEL `skills` group.
 * Used by the preAction hook to skip AgentOS resolution for `ixora skills`
 * (it shells out to `npx skills` and has no AgentOS target). The nested
 * `ixora agents skills …` group (platform skills on a running stack) shares
 * the name and must keep resolving an instance, so only a `skills` command
 * whose parent is the root program counts.
 */
function isUnderSkills(cmd: Command): boolean {
  let c: Command | null = cmd;
  while (c) {
    if (c.name() === "skills" && c.parent !== null && c.parent.parent === null) {
      return true;
    }
    c = c.parent;
  }
  return false;
}

/**
 * Actionable error for a disabled gated command — capitalized "Error:" to
 * stderr + the exact enable command, exit 1. Mirrors `printStackHint`.
 */
function printFeatureDisabled(name: string): never {
  console.error(`${chalk.red("Error:")} The '${name}' command is disabled.`);
  console.error(
    `  Enable it with: ${chalk.bold(`ixora features enable ${name}`)}`,
  );
  console.error(
    `  See all gated features: ${chalk.bold("ixora features list")}`,
  );
  process.exit(1);
}

/**
 * Mount a hidden stub for a disabled gated feature. `helpOption(false)` is
 * REQUIRED: commander runs help before the action, so without it `--help`/`-h`
 * would print an empty stub help and exit 0 instead of the disabled error.
 * `allowUnknownOption` + variadic `[args...]` swallow any subcommand/flag so
 * every invocation form lands on the action. `aliases` mirrors the real
 * command's aliases so those spellings hit the stub too.
 */
function registerDisabledFeatureStub(
  program: Command,
  name: string,
  aliases: string[] = [],
): void {
  const stub = program
    .command(name, { hidden: true })
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .argument("[args...]", "any args (ignored — feature disabled)")
    .action(() => printFeatureDisabled(name));
  for (const alias of aliases) stub.alias(alias);
}
