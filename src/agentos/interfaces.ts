import { Command } from "commander";
import {
  formatTimestamp,
  isPromptCancellation,
  jsonBody,
  promptSecret,
  readStdinSecret,
} from "../lib/agentos-admin.js";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { ConfigError, handleError } from "../lib/agentos-errors.js";
import { canPick, confirmAction, needArgument, pickOne } from "../lib/agentos-pick.js";
import {
  getOutputFormat,
  outputList,
  reportMutation,
  writeError,
} from "../lib/agentos-output.js";

// `ixora interfaces` (admin) — chat interface bots (`/interfaces`). A Slack
// bot is one Slack app that answers for one agent or team. Its bot token and
// signing secret go to the instance's vault and are write-only. The instance
// mounts its bots at startup, so a bot added or removed applies at the next
// restart.

type JsonObject = Record<string, unknown>;
type TargetKind = "agent" | "team";

/** A `GET /interfaces` row: metadata only, never the token or signing secret. */
interface InterfaceInfo {
  type: string;
  kind: TargetKind;
  target_id: string;
  default_role: string | null;
  /** It also answers untagged replies in a thread where it was mentioned or has posted. */
  reply_to_thread_after_mention: boolean;
  events_path: string;
  interactions_path: string;
  status: string;
  created_at: string | null;
  updated_at: string | null;
}

const RESTART = "Restart the instance to apply it.";

const botName = (bot: Pick<InterfaceInfo, "kind" | "target_id">): string =>
  `${bot.kind}:${bot.target_id}`;

async function listInterfaces(cmd: Command): Promise<InterfaceInfo[]> {
  return getClient(cmd).request<InterfaceInfo[]>("GET", "/interfaces");
}

/** The one of `--agent` / `--team` that was given. */
function targetOption(opts: { agent?: string; team?: string }): {
  kind: TargetKind;
  id: string;
} {
  if (opts.agent && opts.team) {
    throw new ConfigError("Give --agent or --team, not both.");
  }
  if (opts.agent) return { kind: "agent", id: opts.agent };
  if (opts.team) return { kind: "team", id: opts.team };
  throw new ConfigError(
    "Give the agent or team the bot answers for: --agent <id> or --team <id> (ixora agents list, ixora teams list)",
  );
}

/**
 * The bot token and signing secret: two lines on stdin with
 * `--credentials-stdin`, otherwise two masked prompts in a terminal.
 */
async function readCredentials(
  fromStdin: boolean,
): Promise<{ token: string; signing_secret: string }> {
  if (fromStdin) {
    const lines = (await readStdinSecret("--credentials-stdin")).split(/\r?\n/);
    const [token, signing_secret] = lines.map((line) => line.trim());
    if (lines.length !== 2 || !token || !signing_secret) {
      throw new ConfigError(
        "--credentials-stdin reads two lines: the bot token, then the signing secret.",
      );
    }
    return { token, signing_secret };
  }
  if (!process.stdin.isTTY) {
    throw new ConfigError(
      "No terminal to prompt for the bot token and signing secret. Pipe them with --credentials-stdin.",
    );
  }
  return {
    token: await promptSecret("Bot token (xoxb-…):"),
    signing_secret: await promptSecret("Signing secret:"),
  };
}

export const interfacesCommand = new Command("interfaces").description(
  "Manage chat interface bots, such as a Slack bot for an agent or team (admin)",
);

interfacesCommand
  .command("list")
  .description("List interface bots (credentials are never shown)")
  .action(async (_options, cmd: Command) => {
    try {
      const bots = await listInterfaces(cmd);
      const rows =
        getOutputFormat(cmd) === "table"
          ? bots.map((bot) => ({
              type: bot.type,
              target: botName(bot),
              role: bot.default_role ?? "",
              follow_ups: bot.reply_to_thread_after_mention ? "✓" : "",
              events: bot.events_path,
              status: bot.status,
              updated: formatTimestamp(bot.updated_at),
            }))
          : (bots as unknown as JsonObject[]);
      await outputList(cmd, rows, {
        columns: ["TYPE", "TARGET", "DEFAULT ROLE", "THREAD FOLLOW-UPS", "EVENTS PATH", "STATUS", "UPDATED"],
        keys: ["type", "target", "role", "follow_ups", "events", "status", "updated"],
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

const addCommand = interfacesCommand
  .command("add")
  .description("Add an interface bot");

addCommand
  .command("slack")
  .description(
    "Store a Slack app's credentials as the bot for an agent or team (prompted, or --credentials-stdin)",
  )
  .option("--agent <id>", "The agent the bot answers for")
  .option("--team <id>", "The team the bot answers for, e.g. superagent (Ixora Assistant)")
  .option(
    "--default-role <role>",
    "Role a Slack member holds on Ixora Assistant (required for it, e.g. member)",
  )
  .option(
    "--thread-follow-ups",
    "Also answer untagged replies in a thread where the bot was mentioned or has posted (off unless given). " +
      "The Slack app then needs the message events and history scopes for those conversations",
  )
  .option(
    "--credentials-stdin",
    "Read the bot token and the signing secret from stdin, one per line",
  )
  .action(async (_options, cmd: Command) => {
    let target: { kind: TargetKind; id: string } | undefined;
    try {
      const opts = cmd.optsWithGlobals();
      target = targetOption(opts);
      const { kind, id } = target;
      const name = `${kind}:${id}`;
      const credentials = await readCredentials(Boolean(opts.credentialsStdin));
      const bot = await getClient(cmd).request<InterfaceInfo>(
        "PUT",
        `/interfaces/slack/${kind}/${encodeURIComponent(id)}`,
        jsonBody({
          ...credentials,
          default_role: opts.defaultRole ?? null,
          reply_to_thread_after_mention: Boolean(opts.threadFollowUps),
        }),
      );
      // An instance without thread follow-ups drops the field and stores the bot.
      if (opts.threadFollowUps && bot.reply_to_thread_after_mention !== true) {
        writeError(
          `${instanceLabel(cmd)} does not support thread follow-ups. It stored the Slack bot for ${name} without the option.`,
        );
        process.exitCode = 1;
        return;
      }
      reportMutation(
        cmd,
        { ...bot, action: "added" },
        `Stored the Slack bot for ${name} on ${instanceLabel(cmd)}. ${RESTART} ` +
          `Then set the Slack app's Event Subscriptions URL to <instance URL>${bot.events_path} ` +
          `and its Interactivity URL to <instance URL>${bot.interactions_path}.`,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, {
        resource: target?.kind === "team" ? "Team" : "Agent",
        identifier: target?.id,
        listCommand: target?.kind === "team" ? "ixora teams list" : "ixora agents list",
        ...urlContext(cmd),
      });
    }
  });

const removeCommand = interfacesCommand
  .command("remove")
  .description("Remove an interface bot");

removeCommand
  .command("slack")
  .description("Remove a Slack bot and its stored credentials")
  .option("--agent <id>", "The agent the bot answers for")
  .option("--team <id>", "The team the bot answers for")
  .action(async (_options, cmd: Command) => {
    let name: string | undefined;
    try {
      const opts = cmd.optsWithGlobals();
      let target: { kind: TargetKind; id: string };
      if (opts.agent || opts.team) {
        target = targetOption(opts);
      } else {
        if (!canPick(cmd)) {
          throw needArgument("--agent <id> or --team <id>", "ixora interfaces list");
        }
        const instance = instanceLabel(cmd);
        const bots = (await listInterfaces(cmd)).filter((bot) => bot.type === "slack");
        target = await pickOne(
          "Slack bot to remove",
          bots.map((bot) => ({
            name: botName(bot),
            value: { kind: bot.kind, id: bot.target_id },
          })),
          { empty: `No Slack bots on ${instance}. Add one first: ixora interfaces add slack` },
        );
        if (!(await confirmAction(`Remove the Slack bot for ${botName({ kind: target.kind, target_id: target.id })} on ${instance}?`))) {
          process.stderr.write("Nothing changed.\n");
          return;
        }
      }
      name = `${target.kind}:${target.id}`;
      await getClient(cmd).request(
        "DELETE",
        `/interfaces/slack/${target.kind}/${encodeURIComponent(target.id)}`,
      );
      reportMutation(
        cmd,
        { type: "slack", kind: target.kind, target_id: target.id, action: "removed" },
        `Removed the Slack bot for ${name} on ${instanceLabel(cmd)}. ${RESTART}`,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, {
        resource: "Slack bot",
        identifier: name,
        listCommand: "ixora interfaces list",
        ...urlContext(cmd),
      });
    }
  });
