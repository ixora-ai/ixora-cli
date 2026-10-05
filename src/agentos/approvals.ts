import { parsePositiveInt } from "../lib/agentos-options.js";
import { Command } from "commander";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { handleError } from "../lib/agentos-errors.js";
import { emitDryRunPlan, isDryRun } from "../lib/dry-run.js";
import {
  getOutputFormat,
  outputDetail,
  outputList,
  printJson,
  writeError,
  writeSuccess,
} from "../lib/agentos-output.js";
import { isPromptCancellation } from "../lib/agentos-admin.js";
import type { AgentOSClient } from "@worksofadam/agentos-sdk";
import { ago, PICK_LIMIT, pageChoices, pickArgument } from "../lib/agentos-pick.js";

/** "agent ibmi-agent" — the approval's source kind and the id of the
 *  agent/team/workflow that paused. */
function approvalSource(a: Record<string, unknown>): string {
  const id = a.agent_id ?? a.team_id ?? a.workflow_id;
  return [a.source_type, id].filter((p) => p != null && p !== "").join(" ");
}

export const approvalsCommand = new Command("approvals").description(
  "Manage approvals",
);

approvalsCommand
  .command("list")
  .description("List approvals")
  .option(
    "--status <status>",
    "Filter by status (e.g., pending, approved, rejected)",
  )
  .option("--agent-id <id>", "Filter by agent ID")
  .option(
    "--limit <n>",
    "Results per page",
    parsePositiveInt,
    20,
  )
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      const result = await client.approvals.list({
        status: opts.status,
        agentId: opts.agentId,
        limit: opts.limit,
        page: opts.page,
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

      await outputList(
        cmd,
        data.map((a) => ({
          id: a.id ?? "",
          status: a.status ?? "",
          approval_type: a.approval_type ?? "",
          source: approvalSource(a),
          tool_name: a.tool_name ?? "",
          created_at: a.created_at ?? "",
        })),
        {
          columns: ["ID", "STATUS", "TYPE", "SOURCE", "TOOL", "CREATED_AT"],
          keys: [
            "id",
            "status",
            "approval_type",
            "source",
            "tool_name",
            "created_at",
          ],
          meta,
        },
      );
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

approvalsCommand
  .command("get")
  .argument("[id]", "Approval ID; omit it to choose in a terminal")
  .description("Get approval details")
  .action(async (id: string | undefined, _options, cmd) => {
    try {
      const client = getClient(cmd);
      id ??= await chooseApproval(cmd, client);
      const result = await client.approvals.get(id);

      const format = getOutputFormat(cmd);
      if (format === "json") {
        outputDetail(cmd, result as Record<string, unknown>, {
          labels: [],
          keys: [],
        });
        return;
      }

      const a = result as Record<string, unknown>;
      outputDetail(
        cmd,
        {
          id: a.id ?? "",
          status: a.status ?? "",
          approval_type: a.approval_type ?? "",
          source: approvalSource(a),
          run_id: a.run_id ?? "",
          tool_name: a.tool_name ?? "",
          tool_args: a.tool_args ? JSON.stringify(a.tool_args) : "",
          context: a.context ? JSON.stringify(a.context) : "",
          created_at: a.created_at ?? "",
        },
        {
          labels: [
            "ID",
            "Status",
            "Type",
            "Source",
            "Run ID",
            "Tool",
            "Tool Args",
            "Context",
            "Created",
          ],
          keys: [
            "id",
            "status",
            "approval_type",
            "source",
            "run_id",
            "tool_name",
            "tool_args",
            "context",
            "created_at",
          ],
        },
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, {
        resource: "Approval",
        identifier: id,
        listCommand: "ixora approvals list --status pending",
        ...urlContext(cmd),
      });
    }
  });

approvalsCommand
  .command("resolve")
  .argument("<id>", "Approval ID")
  .description("Resolve an approval")
  .requiredOption(
    "--status <status>",
    "Resolution status, e.g. approved, rejected (required)",
  )
  .option("--resolved-by <user>", "Who resolved the approval")
  .option("--resolution-data <json>", "Additional resolution data as JSON")
  .option(
    "--dry-run",
    "Verify the approval exists and emit the resolve payload as JSON without applying it",
  )
  .action(async (id: string, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);

      let resolutionData: Record<string, unknown> | undefined;
      if (opts.resolutionData) {
        try {
          resolutionData = JSON.parse(opts.resolutionData);
        } catch {
          writeError("Invalid JSON for --resolution-data");
          process.exitCode = 1;
          return;
        }
      }

      if (isDryRun(cmd)) {
        await client.approvals.get(id);
        emitDryRunPlan({
          action: "approvals.resolve",
          target: id,
          payload: {
            status: opts.status,
            resolved_by: opts.resolvedBy,
            resolution_data: resolutionData,
          },
        });
        return;
      }

      const result = await client.approvals.resolve(id, {
        status: opts.status,
        resolvedBy: opts.resolvedBy,
        resolutionData,
      });

      const format = getOutputFormat(cmd);
      if (format === "json") {
        printJson(result);
        return;
      }

      const a = result as Record<string, unknown>;
      outputDetail(
        cmd,
        {
          id: a.id ?? "",
          status: a.status ?? "",
          resolved_by: a.resolved_by ?? "",
          resolved_at: a.resolved_at ?? "",
        },
        {
          labels: ["ID", "Status", "Resolved By", "Resolved At"],
          keys: ["id", "status", "resolved_by", "resolved_at"],
        },
      );
      writeSuccess("Approval resolved.");
    } catch (err) {
      handleError(err, {
        resource: "Approval",
        identifier: id,
        listCommand: "ixora approvals list --status pending",
        ...urlContext(cmd),
      });
    }
  });

/** `get` with no id: choose from the latest approvals. */
function chooseApproval(cmd: Command, client: AgentOSClient): Promise<string> {
  return pickArgument(cmd, {
    what: "an approval ID",
    listCommand: "ixora approvals list",
    message: "Approval",
    empty: `No approvals on ${instanceLabel(cmd)} yet.`,
    load: async () =>
      pageChoices(await client.approvals.list({ limit: PICK_LIMIT }), "id", (a) => ({
        label: a.tool_name,
        details: [a.status, a.approval_type, ago(a.created_at)],
      })),
  });
}
