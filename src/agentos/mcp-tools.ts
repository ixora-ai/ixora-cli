import { Argument, Command } from "commander";
import { formatMinute, isPromptCancellation, jsonBody } from "../lib/agentos-admin.js";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { ConfigError, handleError } from "../lib/agentos-errors.js";
import { getOutputFormat, outputList, reportMutation } from "../lib/agentos-output.js";
import { canPick, confirmAction, needArgument, pickOne } from "../lib/agentos-pick.js";
import { CLI_NAME } from "../lib/constants.js";

// `ixora mcp tools`: the agents and teams that the instance's `/mcp` endpoint
// serves as named tools (`/mcp-tools`), and the switch for its built-in ones.
// Every change applies to a client's next request, without a restart.

type Kind = "agent" | "team";

interface PublishedTool {
  name: string;
  kind: Kind;
  component_id: string;
  description: string;
  /** False: the description is the agent's or team's own. */
  description_set: boolean;
  added_by: string | null;
  created_at: string;
  updated_at: string;
}

interface McpTools {
  builtin_enabled: boolean;
  builtin: { name: string; served: boolean }[];
  tools: PublishedTool[];
}

const LIST = `${CLI_NAME} mcp tools list`;

const toolPath = (name: string): string => `/mcp-tools/${encodeURIComponent(name)}`;

/** What a 404 on a tool's own route says is missing. */
const toolContext = (name: string | undefined) => ({ resource: "MCP tool", identifier: name, listCommand: LIST });

async function fetchTools(cmd: Command): Promise<McpTools> {
  return getClient(cmd).request<McpTools>("GET", "/mcp-tools");
}

/** The one of `--agent` / `--team` that was given. */
function target(opts: { agent?: string; team?: string }): { kind: Kind; id: string } {
  if (opts.agent && opts.team) throw new ConfigError("Give --agent or --team, not both.");
  if (opts.agent) return { kind: "agent", id: opts.agent };
  if (opts.team) return { kind: "team", id: opts.team };
  throw new ConfigError(
    `Give the agent or team to publish: --agent <id> or --team <id> (${CLI_NAME} agents list, ${CLI_NAME} teams list).`,
  );
}

export const mcpToolsCommand = new Command("tools").description(
  "Publish agents and teams as named tools on this instance's /mcp endpoint",
);

mcpToolsCommand
  .command("add")
  .description("Publish an agent or team as a tool; its owner or an admin may")
  .option("--agent <id>", "The agent to publish")
  .option("--team <id>", "The team to publish")
  .option("--as <tool>", "The tool's name (default: the agent's or team's id)")
  .option("--description <text>", "What MCP clients read to choose the tool (default: the agent's or team's own)")
  .action(async (_options, cmd: Command) => {
    let what: { kind: Kind; id: string } | undefined;
    try {
      const opts = cmd.opts<{ agent?: string; team?: string; as?: string; description?: string }>();
      what = target(opts);
      const tool = await getClient(cmd).request<PublishedTool>(
        "POST",
        "/mcp-tools",
        jsonBody({
          kind: what.kind,
          component_id: what.id,
          ...(opts.as !== undefined && { name: opts.as }),
          ...(opts.description !== undefined && { description: opts.description }),
        }),
      );
      reportMutation(
        cmd,
        { ...tool, action: "added" },
        `Published ${tool.kind} ${tool.component_id} as the MCP tool ${tool.name} on ${instanceLabel(cmd)}. ` +
          `A client sees it when its role can run the ${tool.kind}.`,
      );
    } catch (err) {
      handleError(err, {
        ...urlContext(cmd),
        ...(what && {
          resource: what.kind === "agent" ? "Published agent" : "Published team",
          identifier: what.id,
          listCommand: `${CLI_NAME} ${what.kind}s list`,
        }),
      });
    }
  });

mcpToolsCommand
  .command("list")
  .description("List the published tools you can run")
  .option("--all", "Include the built-in tools")
  .action(async (_options, cmd: Command) => {
    try {
      const { builtin_enabled, builtin, tools } = await fetchTools(cmd);
      const table = getOutputFormat(cmd) === "table";
      const rows: Record<string, unknown>[] = tools.map((tool) =>
        table
          ? {
              name: tool.name,
              runs: `${tool.kind}:${tool.component_id}`,
              description: tool.description,
              added_by: tool.added_by ?? "",
              created: formatMinute(tool.created_at),
            }
          : { ...tool },
      );
      if (cmd.opts<{ all?: boolean }>().all) {
        for (const { name, served } of builtin) {
          rows.push(
            table
              ? { name, runs: "built-in", description: served ? "" : "off", added_by: "", created: "" }
              : { name, kind: "builtin", served },
          );
        }
      }
      await outputList(cmd, rows, {
        columns: ["TOOL", "RUNS", "DESCRIPTION", "ADDED BY", "CREATED"],
        keys: ["name", "runs", "description", "added_by", "created"],
      });
      if (table) {
        const served = builtin.filter((tool) => tool.served).map((tool) => tool.name);
        process.stderr.write(
          builtin_enabled
            ? `Built-in tools: on (${served.length}).\n`
            : `Built-in tools: off, except ${served.join(", ")} for the runs of published tools.\n`,
        );
      }
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

mcpToolsCommand
  .command("update")
  .argument("<tool>", "The tool's name")
  .description("Rename a published tool or change its description")
  .option("--as <tool>", "The new name")
  .option("--description <text>", "The new description; '' shows the agent's or team's own again")
  .action(async (name: string, _options, cmd: Command) => {
    try {
      const opts = cmd.opts<{ as?: string; description?: string }>();
      if (opts.as === undefined && opts.description === undefined) {
        throw new ConfigError("Nothing to change. Give --as <tool> or --description <text>.");
      }
      const tool = await getClient(cmd).request<PublishedTool>(
        "PATCH",
        toolPath(name),
        jsonBody({
          ...(opts.as !== undefined && { name: opts.as }),
          ...(opts.description !== undefined && { description: opts.description || null }),
        }),
      );
      reportMutation(
        cmd,
        { ...tool, action: "updated" },
        `Updated the MCP tool ${name}${tool.name === name ? "" : `, now ${tool.name},`} on ${instanceLabel(cmd)}.`,
      );
    } catch (err) {
      handleError(err, { ...urlContext(cmd), ...toolContext(name) });
    }
  });

mcpToolsCommand
  .command("remove")
  .argument("[tool]", "The tool's name; omit it to choose in a terminal")
  .description("Withdraw a published tool; its agent or team stays")
  .action(async (given: string | undefined, _options, cmd: Command) => {
    let name = given;
    try {
      if (name === undefined) {
        if (!canPick(cmd)) throw needArgument("<tool>", LIST);
        const { tools } = await fetchTools(cmd);
        name = await pickOne(
          "Tool to withdraw",
          tools.map((tool) => ({ name: `${tool.name} (${tool.kind} ${tool.component_id})`, value: tool.name })),
          { empty: `No published tools on ${instanceLabel(cmd)}.` },
        );
        if (!(await confirmAction(`Withdraw the MCP tool ${name} on ${instanceLabel(cmd)}?`))) {
          process.stderr.write("Nothing changed.\n");
          return;
        }
      }
      await getClient(cmd).request("DELETE", toolPath(name));
      reportMutation(
        cmd,
        { name, action: "removed" },
        `Withdrew the MCP tool ${name} on ${instanceLabel(cmd)}. Its agent or team is unchanged.`,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, { ...urlContext(cmd), ...toolContext(name) });
    }
  });

mcpToolsCommand
  .command("builtin")
  .addArgument(new Argument("<state>", "Whether /mcp serves its built-in tools").choices(["on", "off"]))
  .description("Turn the built-in tools, such as run_agent, on or off for every client (admin)")
  .action(async (state: "on" | "off", _options, cmd: Command) => {
    try {
      const enabled = state === "on";
      await getClient(cmd).request("PUT", "/mcp-tools:builtin", jsonBody({ enabled }));
      reportMutation(
        cmd,
        { builtin_enabled: enabled, action: "updated" },
        enabled
          ? `${instanceLabel(cmd)} serves its built-in MCP tools and the published ones.`
          : `${instanceLabel(cmd)} serves only the published MCP tools, and get_run, continue_run and cancel_run for their runs.`,
      );
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });
