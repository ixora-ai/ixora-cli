import { parsePositiveInt } from "../lib/agentos-options.js";
import { Command } from "commander";
import { getBaseUrl, getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { handleError } from "../lib/agentos-errors.js";
import {
  fmt,
  getOutputFormat,
  outputDetail,
  outputList,
  printJson,
  reportMutation,
  writeError,
  writeSuccess,
} from "../lib/agentos-output.js";
import { isPromptCancellation } from "../lib/agentos-admin.js";
import type { AgentOSClient } from "@worksofadam/agentos-sdk";
import { ago, PICK_LIMIT, pageChoices, pickArgument } from "../lib/agentos-pick.js";

export const componentsCommand = new Command("components").description(
  "Manage components",
);

componentsCommand
  .command("list")
  .description("List components")
  .option("--type <type>", "Filter by type (agent, team, workflow)")
  .option(
    "--limit <n>",
    "Results per page",
    parsePositiveInt,
    20,
  )
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .option(
    "--include-deleted",
    "Also list archived components (adds a DELETED_AT column)",
  )
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      const result = await client.components.list({
        componentType: opts.type,
        page: opts.page,
        limit: opts.limit,
        includeDeleted: opts.includeDeleted,
      });

      const r = result as unknown as Record<string, unknown>;
      const data = (r.data as Record<string, unknown>[]) ?? [];
      const meta = r.meta as
        | {
            page: number;
            limit: number;
            total_pages: number;
            total_count: number;
          }
        | undefined;

      const columns = ["ID", "NAME", "TYPE", "VERSION"];
      const keys = ["component_id", "name", "component_type", "current_version"];
      if (opts.includeDeleted) {
        columns.push("DELETED_AT");
        keys.push("deleted_at");
      }
      await outputList(cmd, data, {
        columns,
        keys,
        hints: {
          component_id: { protected: true },
          deleted_at: { format: fmt.relativeTime },
        },
        meta,
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

componentsCommand
  .command("get")
  .argument("[component_id]", "Component ID; omit it to choose in a terminal")
  .description("Get component details")
  .option(
    "--include-deleted",
    "Also return the component if it is archived (adds a Deleted row)",
  )
  .action(async (componentId: string | undefined, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      componentId ??= await chooseComponent(cmd, client, opts.includeDeleted);
      const result = await client.components.get(componentId, {
        includeDeleted: opts.includeDeleted,
      });

      const format = getOutputFormat(cmd);
      if (format === "json") {
        outputDetail(cmd, result as Record<string, unknown>, {
          labels: [],
          keys: [],
        });
        return;
      }

      const c = result as Record<string, unknown>;
      const detail: Record<string, unknown> = {
        id: c.component_id ?? "",
        name: c.name ?? "",
        component_type: c.component_type ?? "",
        description: c.description ?? "",
        created_at: fmt.relativeTime(c.created_at, c, { wide: true }),
      };
      const labels = ["ID", "Name", "Type", "Description", "Created"];
      const keys = ["id", "name", "component_type", "description", "created_at"];
      if (c.deleted_at != null) {
        detail.deleted_at = fmt.relativeTime(c.deleted_at, c, { wide: true });
        labels.push("Deleted");
        keys.push("deleted_at");
      }
      outputDetail(cmd, detail, { labels, keys });
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, { resource: "Component", ...urlContext(cmd) });
    }
  });

componentsCommand
  .command("create")
  .description("Create a component")
  .requiredOption("--name <name>", "Component name (required)")
  .requiredOption(
    "--type <type>",
    "Component type: agent, team, workflow (required)",
  )
  .option("--description <desc>", "Component description")
  .option("--config <json>", "Configuration as JSON")
  .option("--stage <stage>", "Stage (draft, published)")
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);

      let config: Record<string, unknown> | undefined;
      if (opts.config) {
        try {
          config = JSON.parse(opts.config);
        } catch {
          writeError("Invalid JSON for --config");
          process.exitCode = 1;
          return;
        }
      }

      const result = await client.components.create({
        name: opts.name,
        componentType: opts.type,
        description: opts.description,
        config,
        stage: opts.stage,
      });

      const format = getOutputFormat(cmd);
      if (format === "json") {
        printJson(result);
        return;
      }

      const c = result as Record<string, unknown>;
      outputDetail(
        cmd,
        {
          id: c.component_id ?? "",
          name: c.name ?? "",
          component_type: c.component_type ?? "",
        },
        {
          labels: ["ID", "Name", "Type"],
          keys: ["id", "name", "component_type"],
        },
      );
      writeSuccess("Component created.");
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

componentsCommand
  .command("update")
  .argument("<component_id>", "Component ID")
  .description("Update a component")
  .option("--name <name>", "Component name")
  .option("--type <type>", "Component type")
  .option("--description <desc>", "Component description")
  .action(async (componentId: string, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);

      const updateOpts: Record<string, unknown> = {};
      if (opts.name) updateOpts.name = opts.name;
      if (opts.type) updateOpts.componentType = opts.type;
      if (opts.description) updateOpts.description = opts.description;

      const result = await client.components.update(componentId, updateOpts);

      const format = getOutputFormat(cmd);
      if (format === "json") {
        printJson(result);
        return;
      }

      const c = result as Record<string, unknown>;
      outputDetail(
        cmd,
        {
          id: c.component_id ?? "",
          name: c.name ?? "",
          component_type: c.component_type ?? "",
        },
        {
          labels: ["ID", "Name", "Type"],
          keys: ["id", "name", "component_type"],
        },
      );
      writeSuccess("Component updated.");
    } catch (err) {
      handleError(err, { resource: "Component", ...urlContext(cmd) });
    }
  });

componentsCommand
  .command("delete")
  .argument("<component_id>", "Component ID")
  .description(
    "Archive a component (soft delete; undo with `components restore`)",
  )
  .action(async (componentId: string, _options, cmd) => {
    try {
      const client = getClient(cmd);
      await client.components.delete(componentId);
      reportMutation(
        cmd,
        { component_id: componentId, action: "archived" },
        `Component ${componentId} archived (restore with \`ixora components restore ${componentId}\`).`,
      );
    } catch (err) {
      handleError(err, { resource: "Component", ...urlContext(cmd) });
    }
  });

componentsCommand
  .command("restore")
  .argument("<component_id>", "Component ID")
  .description("Restore an archived component")
  .action(async (componentId: string, _options, cmd) => {
    try {
      const client = getClient(cmd);
      await client.components.restore(componentId);
      reportMutation(
        cmd,
        { component_id: componentId, action: "restored" },
        `Component ${componentId} restored.`,
      );
    } catch (err) {
      handleError(err, { resource: "Component", ...urlContext(cmd) });
    }
  });

const configSubCommand = new Command("config").description(
  "Manage component configurations",
);

configSubCommand
  .command("list")
  .argument("<component_id>", "Component ID")
  .description("List component configurations")
  .action(async (componentId: string, _options, cmd) => {
    try {
      const client = getClient(cmd);
      const result = await client.components.listConfigs(componentId);

      const data = (Array.isArray(result) ? result : []) as Record<
        string,
        unknown
      >[];

      const format = getOutputFormat(cmd);
      if (format === "json") {
        printJson(data);
        return;
      }

      await outputList(
        cmd,
        data,
        {
          columns: ["VERSION", "STAGE", "CREATED_AT"],
          keys: ["version", "stage", "created_at"],
          hints: { created_at: { format: fmt.relativeTime } },
        },
      );
    } catch (err) {
      handleError(err, { resource: "Component", ...urlContext(cmd) });
    }
  });

configSubCommand
  .command("create")
  .argument("<component_id>", "Component ID")
  .description("Create a component configuration")
  .requiredOption("--config <json>", "Configuration as JSON (required)")
  .action(async (componentId: string, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);

      let config: Record<string, unknown>;
      try {
        config = JSON.parse(opts.config);
      } catch {
        writeError("Invalid JSON for --config");
        process.exitCode = 1;
        return;
      }

      const result = await client.components.createConfig(componentId, {
        config,
      });

      const format = getOutputFormat(cmd);
      if (format === "json") {
        printJson(result);
        return;
      }

      const c = result as Record<string, unknown>;
      outputDetail(
        cmd,
        {
          version: c.version ?? "",
          stage: c.stage ?? "",
          created_at: fmt.relativeTime(c.created_at, c, { wide: true }),
        },
        {
          labels: ["Version", "Stage", "Created"],
          keys: ["version", "stage", "created_at"],
        },
      );
      writeSuccess("Configuration created.");
    } catch (err) {
      handleError(err, { resource: "Component", ...urlContext(cmd) });
    }
  });

configSubCommand
  .command("update")
  .argument("<component_id>", "Component ID")
  .argument("<version>", "Configuration version number")
  .description("Update a draft component configuration")
  .requiredOption("--config <json>", "Configuration as JSON (required)")
  .action(async (componentId: string, version: string, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);

      let config: Record<string, unknown>;
      try {
        config = JSON.parse(opts.config);
      } catch {
        writeError("Invalid JSON for --config");
        process.exitCode = 1;
        return;
      }

      const result = await client.components.updateDraftConfig(
        componentId,
        Number.parseInt(version, 10),
        { config },
      );

      const format = getOutputFormat(cmd);
      if (format === "json") {
        printJson(result);
        return;
      }

      const c = result as Record<string, unknown>;
      outputDetail(
        cmd,
        {
          version: c.version ?? "",
          stage: c.stage ?? "",
        },
        {
          labels: ["Version", "Stage"],
          keys: ["version", "stage"],
        },
      );
      writeSuccess("Configuration updated.");
    } catch (err) {
      handleError(err, { resource: "Component", ...urlContext(cmd) });
    }
  });

configSubCommand
  .command("delete")
  .argument("<component_id>", "Component ID")
  .argument("<version>", "Configuration version number")
  .description("Delete a component configuration version")
  .action(async (componentId: string, version: string, _options, cmd) => {
    try {
      const client = getClient(cmd);
      await client.components.deleteConfigVersion(
        componentId,
        Number.parseInt(version, 10),
      );
      reportMutation(
        cmd,
        {
          component_id: componentId,
          version: Number.parseInt(version, 10),
          action: "deleted",
        },
        `Configuration version ${version} deleted.`,
      );
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

componentsCommand.addCommand(configSubCommand);

/** `get` with no component_id: choose from the components. */
function chooseComponent(cmd: Command, client: AgentOSClient, includeDeleted?: boolean): Promise<string> {
  return pickArgument(cmd, {
    what: "a component ID",
    listCommand: "ixora components list",
    message: "Component",
    empty: `No components on ${instanceLabel(cmd)}.`,
    load: async () =>
      pageChoices(await client.components.list({ limit: PICK_LIMIT, includeDeleted }), "component_id", (c) => ({
        label: c.name,
        details: [c.component_type],
      })),
  });
}
