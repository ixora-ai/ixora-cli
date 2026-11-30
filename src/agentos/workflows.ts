import { parseNonNegativeInt, parsePositiveInt } from "../lib/agentos-options.js";
import type { AgentOSClient } from "@worksofadam/agentos-sdk";
import { Command } from "commander";
import { getClient, getRunClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { continueErrorContext, handleError, isTimeoutError } from "../lib/agentos-errors.js";
import { emitDryRunPlan, isDryRun } from "../lib/dry-run.js";
import {
  getOutputFormat,
  outputDetail,
  outputList,
  writeError,
} from "../lib/agentos-output.js";
import { requestResumeStream, resumeErrorContext } from "../lib/agentos-resume.js";
import {
  handleNonStreamRun,
  handleStreamRun,
  type StreamRunResult,
} from "../lib/agentos-stream.js";
import { startBackgroundRun } from "../lib/agentos-background.js";
import { writeBackgroundRun } from "../lib/agentos-background-runs.js";
import { isJsonArray, isRunStream, sendContinue } from "../lib/agentos-continue.js";
import {
  cancelRun,
  emitBackgroundStart,
  emitQueuedContinue,
  pausedSummary,
  reportRunTimeout,
  runsAction,
  watchRun,
} from "../lib/agentos-runs-command.js";
import { isPromptCancellation } from "../lib/agentos-admin.js";
import { pickArgument } from "../lib/agentos-pick.js";
import { componentChoices } from "../lib/agentos-set-model.js";

export const workflowsCommand = new Command("workflows").description(
  "Manage workflows",
);

workflowsCommand
  .command("list")
  .description("List all workflows")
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
      const workflows = await client.workflows.list();

      const limit = opts.limit as number;
      const page = opts.page as number;
      const start = (page - 1) * limit;
      const paged = workflows.slice(start, start + limit);
      const meta = {
        page,
        limit,
        total_pages: Math.ceil(workflows.length / limit),
        total_count: workflows.length,
      };

      await outputList(cmd, paged as unknown as Record<string, unknown>[], {
        columns: ["ID", "NAME", "DESCRIPTION"],
        keys: ["id", "name", "description"],
        meta,
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

workflowsCommand
  .command("get")
  .argument("[workflow_id]", "Workflow ID; omit it to choose in a terminal")
  .description("Get workflow details")
  .action(async (workflowId: string | undefined, _options, cmd) => {
    try {
      const client = getClient(cmd);
      workflowId ??= await chooseWorkflow(cmd, client);
      const workflow = await client.workflows.get(workflowId);

      const format = getOutputFormat(cmd);
      if (format === "json") {
        outputDetail(cmd, workflow as Record<string, unknown>, {
          labels: [],
          keys: [],
        });
        return;
      }

      outputDetail(
        cmd,
        {
          id: workflow.id ?? "",
          name: workflow.name ?? "",
          description: workflow.description ?? "",
          steps: Array.isArray(workflow.steps) ? workflow.steps.length : 0,
          workflow_agent: workflow.workflow_agent ? "Yes" : "No",
        },
        {
          labels: ["ID", "Name", "Description", "Steps", "Workflow Agent"],
          keys: ["id", "name", "description", "steps", "workflow_agent"],
        },
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, {
        resource: "Workflow",
        identifier: workflowId,
        listCommand: "ixora workflows list",
        ...urlContext(cmd),
      });
    }
  });

workflowsCommand
  .command("run")
  .argument("<workflow_id>", "Workflow ID")
  .argument("<message>", "Message to send to the workflow")
  .description("Run a workflow with a message")
  .option("--stream", "Stream the response via SSE")
  .option("--session-id <id>", "Session ID for conversation context")
  .option(
    "--user-id <id>",
    "User ID for the run; ignored on a signed-in instance, which always runs as your identity (honoured only without auth, e.g. IXORA_AUTH=none)",
  )
  .option(
    "--background",
    "Dispatch the run server-side and return immediately (requires a database)",
  )
  .option(
    "--bypass-confirmations",
    "Auto-approve any tool calls that require confirmation",
  )
  .option(
    "--dry-run",
    "Verify the workflow exists and emit the request payload as JSON without running",
  )
  .action(async (workflowId: string, message: string, options, cmd) => {
    // Set once a run request that waits for the run to finish is sent, so a
    // timeout on it is reported as a run that may still be going.
    let runSent = false;
    try {
      if (options.background && options.stream) {
        writeError(
          "--background and --stream are mutually exclusive — background runs are fire-and-forget.",
        );
        process.exitCode = 1;
        return;
      }
      const client = getClient(cmd);
      if (isDryRun(cmd)) {
        await client.workflows.get(workflowId);
        emitDryRunPlan({
          action: options.background
            ? "workflows.run.background"
            : "workflows.run",
          target: workflowId,
          payload: {
            message,
            session_id: options.sessionId,
            user_id: options.userId,
            stream: options.background ? false : Boolean(options.stream),
            background: Boolean(options.background),
            bypass_confirmations: Boolean(options.bypassConfirmations),
          },
        });
        return;
      }

      if (options.background) {
        const start = await startBackgroundRun(client, "workflow", workflowId, {
          message,
          sessionId: options.sessionId,
          userId: options.userId,
        });
        writeBackgroundRun({
          run_id: start.run_id,
          resource_type: "workflow",
          resource_id: workflowId,
          session_id: start.session_id,
          status: start.status,
          prompt: message,
          started_at: new Date().toISOString(),
          bypass_confirmations: Boolean(options.bypassConfirmations),
        });
        emitBackgroundStart(
          "workflow",
          start,
          Boolean(options.bypassConfirmations),
        );
        return;
      }

      let result: StreamRunResult | undefined;
      if (options.stream) {
        const stream = await client.workflows.runStream(workflowId, {
          message,
          sessionId: options.sessionId,
          userId: options.userId,
        });
        result = await handleStreamRun(cmd, stream, "workflow", {
          resourceId: workflowId,
        });
      } else if (options.bypassConfirmations) {
        runSent = true;
        const runResult = await getRunClient(cmd).workflows.run(workflowId, {
          message,
          sessionId: options.sessionId,
          userId: options.userId,
        });
        runSent = false;
        await handleNonStreamRun(
          cmd,
          { result: runResult },
          { resourceType: "workflow", resourceId: workflowId },
        );
        result = pausedSummary(runResult as Record<string, unknown>);
      } else {
        runSent = true;
        const runClient = getRunClient(cmd);
        await handleNonStreamRun(
          cmd,
          () =>
            runClient.workflows.run(workflowId, {
              message,
              sessionId: options.sessionId,
              userId: options.userId,
            }),
          { resourceType: "workflow", resourceId: workflowId },
        );
        runSent = false;
      }

      if (result?.paused && result.runId && options.bypassConfirmations) {
        // Its continue waits for the run, like the run request itself.
        await watchRun(
          getRunClient(cmd),
          cmd,
          "workflow",
          {
            resourceId: workflowId,
            runId: result.runId,
            sessionId: result.sessionId ?? undefined,
          },
          { bypass: true, intervalMs: 3000 },
        );
      }
    } catch (err) {
      if (runSent && isTimeoutError(err)) {
        reportRunTimeout("workflow", workflowId, options.sessionId);
        return;
      }
      handleError(err, {
        resource: "Workflow",
        identifier: workflowId,
        listCommand: "ixora workflows list",
        ...urlContext(cmd),
      });
    }
  });

workflowsCommand
  .command("runs")
  .argument(
    "[run_id]",
    "Poll one background run; omit to list cached background runs",
  )
  .description("List background runs, or poll/watch one")
  .option("--watch", "Poll until the run reaches a terminal status")
  .option("--status <status>", "Filter the list by status")
  .option(
    "--interval <seconds>",
    "Poll interval for --watch",
    parsePositiveInt,
    3,
  )
  .option(
    "--session-id <id>",
    "Session ID override (when the cached run has none)",
  )
  .action(runsAction("workflow"));

workflowsCommand
  .command("continue")
  .argument("<workflow_id>", "Workflow ID")
  .argument("<run_id>", "Run ID to continue")
  .argument(
    "<step_requirements>",
    "JSON: the paused run's whole step_requirements[] with the last entry resolved (confirmed / user_input / selected_choices)",
  )
  .description("Continue a paused workflow run with its resolved step requirements")
  .option("--stream", "Stream the response via SSE")
  .option("--session-id <id>", "Session ID")
  .option(
    "--user-id <id>",
    "User ID for the run; ignored on a signed-in instance, which always runs as your identity (honoured only without auth, e.g. IXORA_AUTH=none)",
  )
  .action(
    async (
      workflowId: string,
      runId: string,
      stepRequirements: string,
      options,
      cmd,
    ) => {
      // Set while the continue request waits for the run.
      let continueSent = false;
      try {
        if (!isJsonArray(stepRequirements)) {
          writeError(
            "step_requirements must be a JSON array: the paused run's step_requirements[] with the last entry resolved.",
          );
          process.exitCode = 1;
          return;
        }
        const payload = { kind: "workflow", stepRequirements } as const;
        continueSent = true;
        const result = await sendContinue(getRunClient(cmd), workflowId, runId, payload, {
          sessionId: options.sessionId,
          userId: options.userId,
          stream: Boolean(options.stream),
        });
        continueSent = false;
        if (isRunStream(result)) {
          await handleStreamRun(cmd, result, "workflow", {
            resourceId: workflowId,
          });
        } else if (
          !emitQueuedContinue(cmd, "workflow", workflowId, runId, result, {
            sessionId: options.sessionId,
          })
        ) {
          await handleNonStreamRun(
            cmd,
            { result },
            { resourceType: "workflow", resourceId: workflowId },
          );
        }
      } catch (err) {
        if (continueSent && isTimeoutError(err)) {
          reportRunTimeout("workflow", workflowId, options.sessionId);
          return;
        }
        handleError(err, {
          ...continueErrorContext(err, "Workflow", workflowId, "ixora workflows list", runId),
          ...urlContext(cmd),
        });
      }
    },
  );

workflowsCommand
  .command("resume")
  .argument("<workflow_id>", "Workflow ID")
  .argument("<run_id>", "Run ID whose SSE stream you want to reconnect to")
  .description(
    "Resume an SSE stream for a workflow run after disconnection (replays missed events)",
  )
  .option(
    "--last-event-index <n>",
    "Index of the last SSE event you received (0-based). Omit to replay from start.",
    parseNonNegativeInt,
  )
  .option(
    "--session-id <id>",
    "Session ID — required for database fallback when the run is no longer buffered",
  )
  .action(async (workflowId: string, runId: string, options, cmd) => {
    try {
      const client = getClient(cmd);
      const stream = await requestResumeStream(
        client,
        "workflow",
        workflowId,
        runId,
        {
          lastEventIndex: options.lastEventIndex,
          sessionId: options.sessionId,
        },
      );
      await handleStreamRun(cmd, stream, "workflow", {
        resourceId: workflowId,
      });
    } catch (err) {
      handleError(err, {
        ...resumeErrorContext(err, "workflow", workflowId, runId),
        ...urlContext(cmd),
      });
    }
  });

workflowsCommand
  .command("cancel")
  .argument("<workflow_id>", "Workflow ID")
  .argument("<run_id>", "Run ID to cancel")
  .description("Cancel an in-progress workflow run")
  .option(
    "--session-id <id>",
    "Session ID of the run — needed to verify a run not started via this CLI",
  )
  .option(
    "--dry-run",
    "Verify the workflow exists and emit the plan as JSON without cancelling",
  )
  .action(
    async (
      workflowId: string,
      runId: string,
      options: { sessionId?: string },
      cmd,
    ) => {
      try {
        const client = getClient(cmd);
        if (isDryRun(cmd)) {
          await client.workflows.get(workflowId);
          emitDryRunPlan({
            action: "workflows.cancel",
            target: workflowId,
            payload: { run_id: runId },
          });
          return;
        }
        await cancelRun(
          client,
          cmd,
          "workflow",
          workflowId,
          runId,
          options.sessionId,
        );
      } catch (err) {
        handleError(err, {
          resource: "Workflow",
          identifier: workflowId,
          listCommand: "ixora workflows list",
          ...urlContext(cmd),
        });
      }
    },
  );

/** `get` with no workflow_id: choose from the instance's workflows. */
function chooseWorkflow(cmd: Command, client: AgentOSClient): Promise<string> {
  return pickArgument(cmd, {
    what: "a workflow ID",
    listCommand: "ixora workflows list",
    message: "Workflow",
    empty: `No workflows on ${instanceLabel(cmd)}.`,
    load: async () => ({ choices: componentChoices(await client.workflows.list()) }),
  });
}
