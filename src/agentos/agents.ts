import {
  WRITE_SCOPES,
  parseNonNegativeInt,
  parsePositiveInt,
  scopeOption,
} from "../lib/agentos-options.js";
import { AgentStream, APIError } from "@ibm/agentos-sdk";
import type { AgentOSClient } from "@ibm/agentos-sdk";
import { confirm, select } from "../lib/lazy-deps.js";
import chalk from "chalk";
import { Command, InvalidArgumentError, Option } from "commander";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  getClient,
  getRunClient,
  instanceLabel,
  urlContext,
} from "../lib/agentos-client.js";
import {
  continueErrorContext,
  describeSourceRefusal,
  handleError,
  isNotFoundError,
  isTimeoutError,
  sanitizeServerMessage,
} from "../lib/agentos-errors.js";
import { IXORA_DIR_DISPLAY } from "../lib/constants.js";
import {
  MANIFEST_FILE,
  ManifestError,
  SOURCE_TYPES,
  bundlePaths,
  isV3,
  loadCatalogManifest,
  loadManifest,
  readGitSource,
  scaffoldAgent,
  scaffoldAgentV3,
  slugify,
  sourceLabel,
  submitBundle,
  withSkillNames,
  type AgentManifest,
  type ApplyResponse,
  type Lend,
  type LoadedManifest,
  type ManifestBundle,
  type ManifestSource,
  type Scope,
  type SourceType,
} from "../lib/agent-manifest.js";
import {
  APPLY_SOURCES_TABLE,
  applySourceRows,
  callParams,
  collectCallParam,
  collectConnectionMap,
  collectSourceTrust,
  grantsReminders,
  lendLines,
  prebuiltRows,
  prebuiltToolRows,
  resolvePins,
  resolveSecrets,
  remapSources,
  rowCells,
  RUNTIME_SOURCES_TABLE,
  runtimeSourceRows,
  sourceRows,
  type PrebuiltType,
  type SourceView,
} from "../lib/agent-sources.js";
import {
  BindError,
  connectionChoices,
  formatFindings,
  formatManifestReport,
  formatReadiness,
  OVERRIDE_IGNORED,
  parseBindArgs,
  PROFILE_TABLE,
  profileRows,
  runtimeDetail,
  type AgentRuntime,
  type AgentVersion,
  type BindResponse,
  type BindingRow,
  type RollbackResult,
} from "../lib/agent-runtime.js";
import type { ConnectionView } from "../lib/connection-document.js";
import { approvalCell, fetchAgentsWithRuntime, overviewRow, stateText } from "../lib/agent-overview.js";
import {
  inspectDetail,
  SETTINGS_TABLE,
  settingRows,
  type AgentInspect,
} from "../lib/agent-inspect.js";
import { confirmPrompt, formatTimestamp, isPromptCancellation, jsonBody } from "../lib/agentos-admin.js";
import { canPick, needArgument, pickArgument, pickOne, rowChoices } from "../lib/agentos-pick.js";
import {
  deleteSkill,
  getSkill,
  listSkills,
  pushManifestSkillPaths,
  pushSkill,
  type PushSkillResult,
} from "../lib/agent-skills.js";
import { interactiveResume } from "../lib/agentos-interactive.js";
import { isRunStream, sendContinue } from "../lib/agentos-continue.js";
import { emitDryRunPlan, isDryRun } from "../lib/dry-run.js";
import {
  fmt,
  getOutputFormat,
  isWideOutput,
  outputDetail,
  outputList,
  printJson,
  reportMutation,
  writeError,
  writeSuccess,
  writeTable,
  writeWarning,
  type TableSpec,
} from "../lib/agentos-output.js";
import {
  deletePausedRun,
  listPausedRuns,
  readPausedRun,
} from "../lib/agentos-paused-runs.js";
import type { PausedRunState } from "../lib/agentos-paused-runs.js";
import { requestResumeStream, resumeErrorContext } from "../lib/agentos-resume.js";
import {
  componentChoices,
  MODEL_REFUSALS,
  modelRuleLabel,
  resolveModelChoice,
  type ModelWiring,
} from "../lib/agentos-set-model.js";
import {
  displayPausedToolInfo,
  EXIT_CODE_PAUSED,
  extractPendingTools,
  handleNonStreamRun,
  handleStreamRun,
  type StreamRunResult,
} from "../lib/agentos-stream.js";
import {
  buildConfirmPayload,
  buildRejectPayload,
  buildRunForm,
  isFinishedStatus,
  pollBackgroundRun,
  startBackgroundRun,
  type StartBackgroundRunInput,
} from "../lib/agentos-background.js";
import { parseModelId } from "../lib/models.js";
import {
  APPROVAL_MODES,
  approvalRuleLabel,
  BYPASS_HELP,
  isApprovalMode,
  type ApprovalMode,
  type ApprovalView,
  type DefaultApproval,
} from "../lib/approval-mode.js";
import { writeBackgroundRun } from "../lib/agentos-background-runs.js";
import {
  cancelRun,
  emitBackgroundStart,
  emitQueuedContinue,
  pausedSummary,
  reportRunTimeout,
  runsAction,
  watchRun,
} from "../lib/agentos-runs-command.js";

/**
 * A paused run's pending calls read from the server, in the paused-run cache's
 * shape; null (exit 1, error printed) when the run is not paused on one.
 */
async function fetchPausedRun(
  client: AgentOSClient,
  agentId: string,
  runId: string,
  sessionId: string | undefined,
): Promise<PausedRunState | null> {
  const run = await pollBackgroundRun(client, "agent", agentId, runId, sessionId);
  const status = String(run.status ?? "UNKNOWN");
  const tools = extractPendingTools(run);
  if (status.toUpperCase() !== "PAUSED" || tools.length === 0) {
    writeError(`Run ${runId} is not waiting for a tool confirmation (status ${status}).`);
    process.exitCode = 1;
    return null;
  }
  return {
    agent_id: agentId,
    run_id: runId,
    session_id: typeof run.session_id === "string" ? run.session_id : (sessionId ?? null),
    resource_type: "agent",
    paused_at: new Date().toISOString(),
    tools,
  };
}

export const agentsCommand = new Command("agents").description("Manage agents");

agentsCommand
  .command("list")
  .description("List all agents")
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
      const limit = opts.limit as number;
      const page = opts.page as number;
      const start = (page - 1) * limit;
      const pageOf = <T>(all: T[]) => ({
        paged: all.slice(start, start + limit),
        meta: { page, limit, total_pages: Math.ceil(all.length / limit), total_count: all.length },
      });

      if (getOutputFormat(cmd) !== "table") {
        const { paged, meta } = pageOf(await client.agents.list());
        await outputList(cmd, paged as unknown as Record<string, unknown>[], {
          columns: [],
          keys: [],
          meta,
        });
        return;
      }

      // The table says how each agent stands for you: who it runs as, its
      // model, its approval mode, whether it can run. The description is in `-o wide`.
      const { paged } = pageOf(await fetchAgentsWithRuntime(client));
      const rows = paged.map(({ agent, runtime }) => ({
        ...overviewRow(agent, runtime),
        description: agent.description ?? "",
      }));
      if (rows.length === 0) {
        process.stderr.write("No items found.\n");
        return;
      }
      const state = { format: (v: unknown) => stateText(String(v ?? "")) };
      // `-o wide` adds the description, and the table still fits the
      // terminal: the other columns whole, the description wrapped in the
      // room left, or hidden when there is too little.
      const wide = isWideOutput(cmd);
      const spec: TableSpec = wide
        ? {
            columns: ["ID", "RUNS AS", "MODEL", "APPROVALS", "STATE", "DESCRIPTION"],
            keys: ["id", "runs_as", "model", "approval", "state", "description"],
            hints: {
              id: { protected: true },
              runs_as: { protected: true },
              model: { protected: true },
              approval: { protected: true, format: approvalCell },
              state: { protected: true, ...state },
              description: { overflow: "wrap" },
            },
          }
        : {
            columns: ["ID", "RUNS AS", "MODEL", "APPROVALS", "STATE"],
            keys: ["id", "runs_as", "model", "approval", "state"],
            hints: {
              id: { protected: true },
              runs_as: { overflow: "truncate-middle" },
              approval: { format: approvalCell },
              state,
            },
          };
      await writeTable(
        rows as unknown as Record<string, unknown>[],
        spec,
        false,
        wide ? "widen the terminal, or ixora agents get <id>" : undefined,
      );
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

agentsCommand
  .command("get")
  .argument("[agent_id]", "Agent ID; omit it to choose in a terminal")
  .description("Show an agent: version, profile bindings, database sources, resolved model, schedules")
  .action(async (agentId: string | undefined, _options, cmd) => {
    try {
      const client = getClient(cmd);
      agentId ??= await chooseAgent(cmd, client);
      const agent = await client.agents.get(agentId);
      let runtime: AgentRuntime;
      try {
        runtime = await client.request<AgentRuntime>(
          "GET",
          `/agents/${encodeURIComponent(agentId)}/runtime`,
        );
      } catch (err) {
        if (!isNotFoundError(err)) throw err;
        // The agent exists (the detail call succeeded), so the instance has
        // no /runtime route (plain agno, a workspace): show the plain detail.
        outputDetail(
          cmd,
          getOutputFormat(cmd) !== "table"
            ? (agent as Record<string, unknown>)
            : {
                id: agent.id ?? "",
                name: agent.name ?? "",
                description: agent.description ?? "",
                model: agent.model?.model ?? agent.model?.name ?? "N/A",
              },
          {
            labels: ["ID", "Name", "Description", "Model"],
            keys: ["id", "name", "description", "model"],
          },
        );
        return;
      }

      if (getOutputFormat(cmd) !== "table") {
        outputDetail(cmd, { ...(agent as Record<string, unknown>), runtime }, {
          labels: [],
          keys: [],
        });
        return;
      }
      const detail = runtimeDetail(runtime, agent.description ?? null);
      outputDetail(cmd, Object.fromEntries(detail), {
        labels: detail.map(([label]) => label),
        keys: detail.map(([label]) => label),
      });
      if (runtime.profiles.length > 0) {
        process.stdout.write("\n");
        await writeTable(
          profileRows(runtime.profiles, runtime.can_bind),
          PROFILE_TABLE,
          isWideOutput(cmd),
        );
      }
      if (runtime.sources?.length) {
        process.stdout.write("\n");
        await writeTable(runtimeSourceRows(runtime.sources), RUNTIME_SOURCES_TABLE, isWideOutput(cmd));
      }
      const after = [
        ...(runtime.override_ignored ? [OVERRIDE_IGNORED] : []),
        ...formatReadiness(runtime.id, runtime.profiles, runtime.runnable),
      ];
      if (after.length > 0) printLines(["", ...after]);
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, {
        resource: "Agent",
        identifier: agentId,
        listCommand: "ixora agents list",
        ...urlContext(cmd),
      });
    }
  });

agentsCommand
  .command("inspect")
  .argument("[agent_id]", "Agent ID; omit it to choose in a terminal")
  .description(
    "Show the agno settings an agent runs with: value, agno's default, and where each comes from",
  )
  .option("--all", "Every setting, the uncommon ones (section other) included")
  .option("--changed", "Only the settings not at agno's default, from every section")
  .action(async (agentId: string | undefined, options: { all?: boolean; changed?: boolean }, cmd) => {
    try {
      const client = getClient(cmd);
      agentId ??= await chooseAgent(cmd, client);
      const view = await client.request<AgentInspect>(
        "GET",
        `/agents/${encodeURIComponent(agentId)}/inspect`,
      );
      if (getOutputFormat(cmd) !== "table") {
        const settings = options.changed
          ? view.settings.filter((s) => s.source !== "default")
          : view.settings;
        outputDetail(cmd, { ...view, settings } as unknown as Record<string, unknown>, {
          labels: [],
          keys: [],
        });
        return;
      }
      const detail = inspectDetail(view);
      outputDetail(cmd, Object.fromEntries(detail), {
        labels: detail.map(([label]) => label),
        keys: detail.map(([label]) => label),
      });
      process.stdout.write("\n");
      const rows = settingRows(view.settings, options);
      await writeTable(rows, SETTINGS_TABLE, isWideOutput(cmd));
      if (!options.all && !options.changed) {
        const more = view.settings.length - rows.length;
        process.stderr.write(
          chalk.dim(`\n${more} more settings with --all; --changed shows only those not at agno's default\n`),
        );
      }
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, {
        resource: "Agent",
        identifier: agentId,
        listCommand: "ixora agents list",
        ...urlContext(cmd),
      });
    }
  });

agentsCommand
  .command("run")
  .argument("<agent_id>", "Agent ID")
  .argument("<message>", "Message to send to the agent")
  .description("Run an agent with a message")
  .option(
    "--stream",
    "Stream the response via SSE; in a TTY, prompt to approve/reject inline when the run pauses",
  )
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
    "Auto-approve any tool calls that require confirmation (skips the inline prompt)",
  )
  .option(
    "--dry-run",
    "Verify the agent exists and emit the request payload as JSON without running",
  )
  .option(
    "--model <provider:id>",
    "Run with this catalog model (see `ixora models list`); the agent's default is unchanged",
    parseRunModel,
  )
  .action(async (agentId: string, message: string, options, cmd) => {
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
        await client.agents.get(agentId);
        emitDryRunPlan({
          action: options.background ? "agents.run.background" : "agents.run",
          target: agentId,
          payload: {
            message,
            session_id: options.sessionId,
            user_id: options.userId,
            model: options.model,
            stream: options.background ? false : Boolean(options.stream),
            background: Boolean(options.background),
            bypass_confirmations: Boolean(options.bypassConfirmations),
          },
        });
        return;
      }

      const input: StartBackgroundRunInput = {
        message,
        sessionId: options.sessionId,
        userId: options.userId,
        model: options.model,
      };
      if (options.background) {
        const start = await startBackgroundRun(client, "agent", agentId, input);
        writeBackgroundRun({
          run_id: start.run_id,
          resource_type: "agent",
          resource_id: agentId,
          session_id: start.session_id,
          status: start.status,
          prompt: message,
          started_at: new Date().toISOString(),
          bypass_confirmations: Boolean(options.bypassConfirmations),
        });
        emitBackgroundStart(
          "agent",
          start,
          Boolean(options.bypassConfirmations),
        );
        return;
      }

      let result: StreamRunResult | undefined;
      if (options.stream) {
        const stream = await runAgentStream(client, agentId, input);
        result = await handleStreamRun(cmd, stream, "agent", {
          resourceId: agentId,
          prompt: message,
        });
      } else if (options.bypassConfirmations) {
        // Capture the result so a paused non-stream run can be auto-driven.
        runSent = true;
        const runResult = await runAgent(getRunClient(cmd), agentId, input);
        runSent = false;
        await handleNonStreamRun(
          cmd,
          { result: runResult },
          { resourceType: "agent", resourceId: agentId, prompt: message },
        );
        result = pausedSummary(runResult as Record<string, unknown>);
      } else {
        runSent = true;
        const runClient = getRunClient(cmd);
        await handleNonStreamRun(
          cmd,
          () => runAgent(runClient, agentId, input),
          { resourceType: "agent", resourceId: agentId, prompt: message },
        );
        runSent = false;
      }

      if (result?.paused && result.runId && options.bypassConfirmations) {
        // Its continue waits for the run, like the run request itself.
        await watchRun(
          getRunClient(cmd),
          cmd,
          "agent",
          {
            resourceId: agentId,
            runId: result.runId,
            sessionId: result.sessionId ?? undefined,
            prompt: message,
          },
          { bypass: true, intervalMs: 3000 },
        );
      } else if (options.stream && result?.paused && result.runId) {
        await interactiveResume(client, cmd, {
          agentId,
          runId: result.runId,
          sessionId: result.sessionId ?? null,
          pendingTools: result.pendingTools ?? [],
          userId: options.userId,
        });
      }
    } catch (err) {
      if (runSent && isTimeoutError(err)) {
        reportRunTimeout("agent", agentId, options.sessionId);
        return;
      }
      handleError(err, {
        resource: "Agent",
        identifier: agentId,
        listCommand: "ixora agents list",
        ...urlContext(cmd),
      });
    }
  });

agentsCommand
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
  .action(runsAction("agent"));

agentsCommand
  .command("continue")
  // The two positionals were originally <agent_id> <run_id>. We now accept
  // either form so users with only the run_id in their scrollback don't
  // have to dig for the agent_id:
  //   ixora agents continue <agent_id> <run_id> [tool_results]   (legacy)
  //   ixora agents continue <run_id>          [tool_results]    (cache lookup)
  // Both positionals are optional in the schema; the action validates and
  // looks up agent_id from ~/.ixora/agentos-paused-runs/<run_id>.json when
  // omitted.
  .argument(
    "[arg1]",
    "agent_id (legacy 2-positional form) OR run_id (cache form)",
  )
  .argument(
    "[arg2]",
    "run_id (when arg1 is agent_id) OR tool_results JSON (cache form)",
  )
  .argument(
    "[tool_results]",
    "Tool results JSON (3-positional form). Optional with --confirm/--reject.",
  )
  .description("Continue an agent run")
  .option(
    "--stream",
    "Stream the response via SSE; in a TTY, re-prompt to approve/reject inline if the run re-pauses",
  )
  .option(
    "--confirm",
    "Confirm the paused tool call (auto-reconstruct payload from cache)",
  )
  .option("--reject [note]", "Reject the paused tool call with optional note")
  .option("--session-id <id>", "Session ID")
  .option(
    "--user-id <id>",
    "User ID for the run; ignored on a signed-in instance, which always runs as your identity (honoured only without auth, e.g. IXORA_AUTH=none)",
  )
  .action(
    async (
      arg1: string | undefined,
      arg2: string | undefined,
      arg3: string | undefined,
      options,
      cmd,
    ) => {
      // Snapshot of the parsed agent_id so the catch handler can echo it.
      // The actual destructure below keeps the original narrowed types.
      let capturedAgentId: string | undefined;
      let capturedRunId: string | undefined;
      // Set while the continue request waits for the run, so a timeout on it
      // is reported as a run that may still be going.
      let inFlight: { agentId: string; sessionId?: string } | undefined;
      try {
        const client = getClient(cmd);

        const parsed = parseContinuePositionals(arg1, arg2, arg3);
        if (!parsed.runId) {
          writeError(
            "Provide a run_id (and optionally agent_id). See `ixora agents continue --help`.",
          );
          process.exitCode = 1;
          return;
        }
        let { agentId, runId, toolResults } = parsed;
        capturedAgentId = agentId;
        capturedRunId = runId;

        let cached: PausedRunState | null = null;
        if (!agentId || options.confirm || options.reject !== undefined) {
          cached = readPausedRun(runId);
        }
        if (!agentId) {
          if (!cached) {
            writeError(
              `No cached paused state for run ${runId}. Pass agent_id explicitly: ixora agents continue <agent_id> ${runId} --confirm --session-id <session_id>`,
            );
            process.exitCode = 1;
            return;
          }
          agentId = cached.agent_id;
        }

        let tools: string;
        let sessionId = options.sessionId as string | undefined;

        if (!cached && (options.confirm || options.reject !== undefined)) {
          // A run this machine did not see pause (a Company Task's run, or
          // one Ixora Assistant started): read its pending calls from the server.
          // agno reads a run only within its session.
          if (!sessionId) {
            writeError(
              `Run ${runId} did not pause on this machine, so the CLI does not know its session. Pass it: ixora agents continue ${agentId} ${runId} ${options.confirm ? "--confirm" : "--reject"} --session-id <session_id>`,
            );
            process.exitCode = 1;
            return;
          }
          cached = await fetchPausedRun(client, agentId, runId, sessionId);
          if (!cached) return;
        }

        if (options.confirm) {
          if (!cached) {
            writeError(
              `No cached paused state for run ${runId}. The cache may have expired (>24h) or this run was never paused.`,
            );
            process.exitCode = 1;
            return;
          }
          tools = buildConfirmPayload(cached.tools);
          if (!sessionId && cached.session_id) sessionId = cached.session_id;
        } else if (options.reject !== undefined) {
          if (!cached) {
            writeError(
              `No cached paused state for run ${runId}. The cache may have expired (>24h) or this run was never paused.`,
            );
            process.exitCode = 1;
            return;
          }
          const note =
            typeof options.reject === "string" ? options.reject : undefined;
          tools = buildRejectPayload(cached.tools, note);
          if (!sessionId && cached.session_id) sessionId = cached.session_id;
        } else if (toolResults) {
          tools = toolResults;
        } else {
          writeError(
            "Provide tool results JSON, or use --confirm/--reject for a paused tool call.",
          );
          process.exitCode = 1;
          return;
        }

        let rePaused = false;
        let streamResult: StreamRunResult | undefined;
        inFlight = { agentId, sessionId };
        const result = await sendContinue(
          getRunClient(cmd),
          agentId,
          runId,
          { kind: "agent", tools },
          { sessionId, userId: options.userId, stream: Boolean(options.stream) },
        );
        inFlight = undefined;
        if (isRunStream(result)) {
          streamResult = await handleStreamRun(cmd, result, "agent", {
            resourceId: agentId,
            prompt: cached?.prompt,
          });
          rePaused = streamResult.paused;
        } else if (
          !emitQueuedContinue(cmd, "agent", agentId, runId, result, {
            sessionId,
            prompt: cached?.prompt,
            resolved: tools,
          })
        ) {
          const status =
            typeof (result as Record<string, unknown>)?.status === "string"
              ? ((result as Record<string, unknown>).status as string).toLowerCase()
              : "";
          rePaused = status === "paused";
          await handleNonStreamRun(
            cmd,
            { result },
            {
              resourceType: "agent",
              resourceId: agentId,
              prompt: cached?.prompt,
            },
          );
        }

        // Only delete the original cache once we're sure the continue resolved
        // the pause (didn't re-pause). For stream, we play it safe and let the
        // 24h TTL clean up stale entries.
        if ((options.confirm || options.reject !== undefined) && !rePaused) {
          deletePausedRun(runId);
        }

        if (options.stream && rePaused && streamResult?.runId) {
          await interactiveResume(client, cmd, {
            agentId,
            runId: streamResult.runId,
            sessionId: streamResult.sessionId ?? null,
            pendingTools: streamResult.pendingTools ?? [],
            userId: options.userId,
          });
        }
      } catch (err) {
        if (inFlight && isTimeoutError(err)) {
          reportRunTimeout("agent", inFlight.agentId, inFlight.sessionId);
          return;
        }
        handleError(err, {
          ...continueErrorContext(err, "Agent", capturedAgentId, "ixora agents list", capturedRunId),
          ...urlContext(cmd),
        });
      }
    },
  );

/**
 * The cached paused runs, each re-read from the instance. A run that has
 * since finished (approved by `--bypass-confirmations`, from another
 * terminal or over HTTP, or cancelled) leaves the cache and the list. A run
 * the instance does not answer for, such as one from another instance, stays.
 */
async function dropFinishedPausedRuns(
  cmd: Command,
  cached: PausedRunState[],
): Promise<PausedRunState[]> {
  if (cached.length === 0) return cached;
  let client: ReturnType<typeof getClient>;
  try {
    client = getClient(cmd);
  } catch {
    return cached; // no instance to ask: the cache stands
  }
  const finished = new Set<string>();
  await Promise.all(
    cached.map(async (s) => {
      try {
        const run = await pollBackgroundRun(client, "agent", s.agent_id, s.run_id, s.session_id);
        if (typeof run.status === "string" && isFinishedStatus(run.status)) {
          deletePausedRun(s.run_id);
          finished.add(s.run_id);
        }
      } catch {
        // Keep the entry.
      }
    }),
  );
  return cached.filter((s) => !finished.has(s.run_id));
}

agentsCommand
  .command("pending")
  .argument("[run_id]", "Show details for one paused run; omit to list all")
  .description("List runs paused awaiting tool confirmation")
  .action(async (runId: string | undefined, _options, cmd) => {
    try {
      if (runId) {
        const cached = readPausedRun(runId);
        if (!cached) {
          writeError(
            `No cached paused state for run ${runId}. The cache may have expired (>24h) or this run was never paused.`,
          );
          process.exitCode = 1;
          return;
        }
        const format = getOutputFormat(cmd);
        if (format === "json") {
          process.stdout.write(`${JSON.stringify(cached, null, 2)}\n`);
          return;
        }
        displayPausedToolInfo(
          cached.tools as unknown as Array<Record<string, unknown>>,
          cached.agent_id,
          cached.run_id,
        );
        if (cached.prompt) {
          process.stderr.write(
            `\n${chalk.dim("Original prompt:")} ${cached.prompt}\n`,
          );
        }
        return;
      }

      const all = await dropFinishedPausedRuns(cmd, listPausedRuns());
      const rows = all.map((s) => {
        const ageMs = Date.now() - new Date(s.paused_at ?? 0).getTime();
        const ageMin = Math.max(0, Math.round(ageMs / 60_000));
        return {
          run_id: s.run_id,
          agent_id: s.agent_id,
          age: ageMin >= 60 ? `${Math.round(ageMin / 60)}h` : `${ageMin}m`,
          tools: s.tools.length,
          tool_names: s.tools.map((t) => t.tool_name).join(", "),
        };
      });
      await outputList(cmd, rows as unknown as Record<string, unknown>[], {
        columns: ["RUN ID", "AGENT", "AGE", "TOOLS", "TOOL NAMES"],
        keys: ["run_id", "agent_id", "age", "tools", "tool_names"],
        meta: { page: 1, limit: rows.length, total_pages: 1, total_count: rows.length },
      });
      if (rows.length === 0) {
        process.stderr.write(
          `${chalk.dim(`No paused runs. The cache lives at ${IXORA_DIR_DISPLAY}/agentos-paused-runs/ (24h TTL).`)}\n`,
        );
      } else {
        process.stderr.write(
          `\n${chalk.dim("Approve:")} ixora agents continue <RUN ID> --confirm --stream\n`,
        );
        process.stderr.write(
          `${chalk.dim("Reject: ")} ixora agents continue <RUN ID> --reject --stream\n`,
        );
      }
      process.stderr.write(
        `${chalk.dim("Runs a Routine or Task started: ixora company routines runs <id>, ixora company tasks runs <id>")}\n`,
      );
    } catch (err) {
      handleError(err, {
        resource: "Paused run",
        identifier: runId,
        listCommand: "ixora agents pending",
        ...urlContext(cmd),
      });
    }
  });

agentsCommand
  .command("resume")
  .argument("<agent_id>", "Agent ID")
  .argument("<run_id>", "Run ID whose SSE stream you want to reconnect to")
  .description(
    "Resume an SSE stream for an agent run after disconnection (replays missed events)",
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
  .action(async (agentId: string, runId: string, options, cmd) => {
    try {
      const client = getClient(cmd);
      const stream = await requestResumeStream(client, "agent", agentId, runId, {
        lastEventIndex: options.lastEventIndex,
        sessionId: options.sessionId,
      });
      await handleStreamRun(cmd, stream, "agent", { resourceId: agentId });
    } catch (err) {
      handleError(err, {
        ...resumeErrorContext(err, "agent", agentId, runId),
        ...urlContext(cmd),
      });
    }
  });

agentsCommand
  .command("cancel")
  .argument("<agent_id>", "Agent ID")
  .argument("<run_id>", "Run ID to cancel")
  .description("Cancel an in-progress agent run")
  .option(
    "--session-id <id>",
    "Session ID of the run — needed to verify a run not started via this CLI",
  )
  .option(
    "--dry-run",
    "Verify the agent exists and emit the plan as JSON without cancelling",
  )
  .action(
    async (
      agentId: string,
      runId: string,
      options: { sessionId?: string },
      cmd,
    ) => {
      try {
        const client = getClient(cmd);
        if (isDryRun(cmd)) {
          await client.agents.get(agentId);
          emitDryRunPlan({
            action: "agents.cancel",
            target: agentId,
            payload: { run_id: runId },
          });
          return;
        }
        await cancelRun(client, cmd, "agent", agentId, runId, options.sessionId);
      } catch (err) {
        handleError(err, {
          resource: "Agent",
          identifier: agentId,
          listCommand: "ixora agents list",
          ...urlContext(cmd),
        });
      }
    },
  );

// ---------------------------------------------------------------------------
// Definition and wiring — manifest v2 → POST /manifests:apply|diff; profile
// bindings, versions and the model override live on the instance.
// ---------------------------------------------------------------------------

agentsCommand
  .command("init")
  .argument("<dir>", "Folder to create; its name is the agent id (e.g. agents/order-holds)")
  .description(
    "Create a starter agent folder: agent.yaml, instructions.md and a SQL tool (with --source-type, an ixora/v3 agent with its own database source)",
  )
  .option("--name <name>", "Display name (default: the id's words, capitalized)")
  .addOption(
    new Option(
      "--source-type <type>",
      "Write an ixora/v3 starter whose manifest carries one source of this type",
    ).choices(SOURCE_TYPES),
  )
  .action((dir: string, options: { name?: string; sourceType?: SourceType }, cmd) => {
    const id = basename(resolve(dir));
    if (slugify(id) !== id) {
      writeError(`Folder name '${id}' is not an agent id; use '${slugify(id)}'`);
      process.exitCode = 1;
      return;
    }
    const scaffold = options.sourceType
      ? scaffoldAgentV3({ id, name: options.name, type: options.sourceType })
      : scaffoldAgent({ id, name: options.name });
    const files = Object.entries(scaffold).map(
      ([rel, text]) => [join(dir, rel), text] as const,
    );
    const existing = files.find(([path]) => existsSync(path));
    if (existing) {
      writeError(`${existing[0]} already exists; nothing was written.`);
      process.exitCode = 1;
      return;
    }
    try {
      for (const [path, text] of files) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text, { flag: "wx" });
      }
    } catch (err) {
      writeError(`Could not create ${dir}: ${(err as Error).message}`);
      process.exitCode = 1;
      return;
    }
    const paths = files.map(([path]) => path);
    if (getOutputFormat(cmd) !== "table") {
      printJson({ agent_id: id, files: paths });
      return;
    }
    printLines([
      `Created ${paths.join(", ")}`,
      options.sourceType
        ? `Next: edit the source in ${join(dir, "agent.yaml")}, then ixora agents apply ${dir}`
        : `Next: ixora explore -c <conn> tool system_status ${dir}`,
    ]);
  });

type ManifestOptions = {
  expectVersion?: number;
  yes?: boolean;
  trust?: Record<string, string>;
  connection?: Record<string, string>;
  catalog?: string;
};

const CONNECTION_FLAG = "--connection <source=name>";
const CONNECTION_HELP = "v3: run a source on this stored connection instead (repeatable), e.g. --connection shop=my_shop";

agentsCommand
  .command("apply")
  .argument("[manifest]", "Manifest file, or a folder holding agent.yaml (not with --catalog)")
  .description("Apply a manifest: a new agent version when the definition changed")
  .option("--catalog <id>", "Apply the instance's catalog agent <id> instead of a local manifest (admin; ixora agents catalog lists them)")
  .option("--dry-run", "Show what apply would change without writing (same as `agents diff`)")
  .option(
    "--expect-version <n>",
    "Stop if the agent's current version is not N (another apply landed first)",
    parsePositiveInt,
  )
  .option(CONNECTION_FLAG, CONNECTION_HELP, collectConnectionMap)
  .option(
    "--yes",
    "v3: lend your personal connections to the agent's runners, and trust the certificate each new inline IBM i source presents, without a prompt",
  )
  .option(
    "--trust <source=fingerprint>",
    "v3: trust an inline IBM i source's certificate only if its fingerprint is this sha256:… value (repeatable)",
    collectSourceTrust,
  )
  .action(async (manifest: string | undefined, options: ManifestOptions, cmd) => {
    if ((manifest === undefined) === (options.catalog === undefined)) {
      writeError(
        manifest === undefined
          ? "Name a manifest, or a catalog agent with --catalog <id>."
          : "Name a manifest or --catalog <id>, not both.",
      );
      process.exitCode = 1;
      return;
    }
    await manifestAction(cmd, manifest, isDryRun(cmd) ? "diff" : "apply", options);
  });

agentsCommand
  .command("diff")
  .argument("<manifest>", "Manifest file, or a folder holding agent.yaml")
  .description("Show what `agents apply` would change on the instance (writes nothing)")
  .option(CONNECTION_FLAG, CONNECTION_HELP, collectConnectionMap)
  .option("--yes", "Accepted for symmetry with apply; diff lends nothing and checks no certificate")
  .option("--trust <source=fingerprint>", "Accepted for symmetry with apply; diff checks no certificate", collectSourceTrust)
  .action(async (manifest: string, options: ManifestOptions, cmd) => {
    await manifestAction(cmd, manifest, "diff", options);
  });

// ---------------------------------------------------------------------------
// Database sources (ixora/v3) — the sources an agent's manifest carries, a
// direct call of one Toolbox tool, and the prebuilt toolsets per source type.
// ---------------------------------------------------------------------------

const SOURCES_TABLE: TableSpec = {
  columns: ["SOURCE", "TYPE", "CONNECTION", "SCOPE", "ACCESS", "STATE", "TOOLS"],
  keys: ["name", "type", "connection", "scope", "access", "state", "tools"],
  hints: { tools: { format: fmt.list } },
};

const SOURCES_CHECK_TABLE: TableSpec = {
  columns: ["SOURCE", "TYPE", "CONNECTION", "SCOPE", "ACCESS", "STATE", "TOOLS", "OK", "DETAIL"],
  keys: ["name", "type", "connection", "scope", "access", "state", "tools", "ok", "detail"],
  hints: { tools: { format: fmt.list }, detail: { overflow: "wrap" } },
};

/** Print a sources answer: JSON in a pipe, else the table. */
async function writeSources(cmd: Command, sources: SourceView[], spec: TableSpec, agentId: string): Promise<void> {
  if (getOutputFormat(cmd) !== "table") {
    printJson(sources);
    return;
  }
  if (sources.length === 0) {
    process.stderr.write(`Agent '${agentId}' has no database sources (an ixora/v3 manifest declares them).\n`);
    return;
  }
  await writeTable(sourceRows(sources), spec, isWideOutput(cmd));
}

const sourcesCommand = agentsCommand
  .command("sources")
  .argument("<agent_id>", "Agent ID")
  .description("Show an agent's database sources: the connection each runs on, its scope and access, state, tools")
  .action(async (agentId: string, _options, cmd) => {
    try {
      const client = getClient(cmd);
      const sources = await client.request<SourceView[]>("GET", `/agents/${encodeURIComponent(agentId)}/sources`);
      await writeSources(cmd, sources, SOURCES_TABLE, agentId);
    } catch (err) {
      handleManifestError(err, cmd, { resource: "Agent", identifier: agentId, listCommand: "ixora agents list" });
    }
  });

sourcesCommand
  .command("check")
  .argument("<agent_id>", "Agent ID")
  .description("Sign on to each source's connection and report what it answers; exit 1 if any fails")
  .action(async (agentId: string, _options, cmd) => {
    try {
      const client = getClient(cmd);
      const sources = await client.request<SourceView[]>(
        "POST",
        `/agents/${encodeURIComponent(agentId)}/sources:check`,
      );
      await writeSources(cmd, sources, SOURCES_CHECK_TABLE, agentId);
      if (sources.some((s) => s.ok === false)) process.exitCode = 1;
    } catch (err) {
      handleManifestError(err, cmd, { resource: "Agent", identifier: agentId, listCommand: "ixora agents list" });
    }
  });

agentsCommand
  .command("call")
  .argument("<agent_id>", "Agent ID")
  .argument("<tool>", "A Toolbox tool of the agent (ixora agents sources <agent_id> lists them)")
  .description(
    "Call one Toolbox tool of an agent with parameters, without a model (owner or admin). The call runs at once: a tool marked confirm, or one that writes, does not pause for approval",
  )
  .option(
    "-p, --param <key=value>",
    "A parameter (repeatable); a value that reads as JSON (10, true, [1,2]) is sent typed, anything else as a string",
    collectCallParam,
  )
  .option("--params <json>", "Every parameter as one JSON object; -p values override its keys")
  .action(
    async (agentId: string, tool: string, options: { param?: Record<string, string>; params?: string }, cmd) => {
      try {
        const params = callParams(options.params, options.param);
        const client = getClient(cmd);
        const result = await client.request<{ rows: Array<Record<string, unknown>> }>(
          "POST",
          `/agents/${encodeURIComponent(agentId)}/tools/${encodeURIComponent(tool)}:call`,
          jsonBody({ params }),
        );
        const rows = Array.isArray(result?.rows) ? result.rows : [];
        if (getOutputFormat(cmd) !== "table") {
          printJson({ rows });
          return;
        }
        if (rows.length === 0) {
          process.stderr.write("No rows.\n");
          return;
        }
        const cells = rowCells(rows);
        await writeTable(
          cells.rows,
          { columns: cells.keys.map((key) => key.toUpperCase()), keys: cells.keys },
          isWideOutput(cmd),
        );
      } catch (err) {
        handleManifestError(err, cmd, { resource: "Agent", identifier: agentId, listCommand: "ixora agents list" });
      }
    },
  );

agentsCommand
  .command("prebuilt")
  .argument("[type]", "A source type (postgres, mysql, sqlite, …): its toolsets and each tool's description")
  .description("List the prebuilt toolsets each Toolbox source type offers to a manifest's prebuilt entries")
  .action(async (type: string | undefined, _options, cmd) => {
    try {
      const client = getClient(cmd);
      if (type === undefined) {
        const types = await client.request<PrebuiltType[]>("GET", "/toolbox/prebuilt");
        if (getOutputFormat(cmd) !== "table") {
          printJson(types);
          return;
        }
        await writeTable(
          prebuiltRows(types),
          {
            columns: ["TYPE", "DEFAULT", "TOOLSETS"],
            keys: ["type", "default", "toolsets"],
            hints: { toolsets: { format: fmt.list } },
          },
          isWideOutput(cmd),
        );
        return;
      }
      if (type === "ibmi") {
        // An ibmi source's prebuilt entry runs natively, not on Toolbox, and
        // attaches only the toolsets it names: the reserved sql, discovery
        // and cl give the built-in IBM i tools.
        if (getOutputFormat(cmd) !== "table") {
          printJson({ type: "ibmi", engine: "ibmi", see: "ixora agents toolsets list" });
          return;
        }
        printLines([
          "ibmi: a `prebuilt` entry attaches only the toolsets it names, e.g. { source: system, toolsets: [sql, discovery] };",
          "the reserved sql, discovery and cl give the built-in IBM i tools, the others are curated SQL toolsets.",
          "List them: ixora agents toolsets list",
        ]);
        return;
      }
      const entry = await client.request<PrebuiltType>("GET", `/toolbox/prebuilt/${encodeURIComponent(type)}`);
      if (getOutputFormat(cmd) !== "table") {
        printJson(entry);
        return;
      }
      printLines([`${entry.type}: a bare \`prebuilt: [<source>]\` entry attaches the '${entry.default}' toolset`, ""]);
      await writeTable(
        prebuiltToolRows(entry),
        {
          columns: ["TOOLSET", "TOOL", "DESCRIPTION"],
          keys: ["toolset", "tool", "description"],
          hints: { description: { overflow: "wrap" } },
        },
        isWideOutput(cmd),
      );
    } catch (err) {
      handleManifestError(err, cmd, {
        resource: "Source type",
        identifier: type,
        listCommand: "ixora agents prebuilt",
      });
    }
  });

/** One entry of `GET /catalog`; `GET /catalog/{id}` answers `{id, files}`. */
interface CatalogEntry {
  id: string;
  name?: string | null;
  description?: string | null;
  sources?: Array<{ name: string; type?: string | null }>;
  applied?: boolean;
}

interface CatalogAgent {
  id: string;
  files?: Record<string, string>;
}

/** `GET /catalog` entries as table rows; a source reads `system (ibmi)`. */
export function catalogRows(agents: CatalogEntry[]): Array<Record<string, unknown>> {
  return agents.map((agent) => ({
    id: agent.id,
    name: agent.name ?? "",
    sources: (agent.sources ?? []).map((s) => (s.type ? `${s.name} (${s.type})` : s.name)),
    applied: agent.applied ? "yes" : "no",
  }));
}

agentsCommand
  .command("catalog")
  .argument("[id]", "A catalog agent: print its manifest")
  .description(
    "List the instance's catalog agents (the built-in IBM i agents as manifests), or print one's manifest. An admin applies one with: ixora agents apply --catalog <id>",
  )
  .action(async (id: string | undefined, _options, cmd) => {
    try {
      const client = getClient(cmd);
      if (id === undefined) {
        const body = await client.request<{ agents: CatalogEntry[] }>("GET", "/catalog");
        if (getOutputFormat(cmd) !== "table") {
          printJson(body);
          return;
        }
        const agents = body.agents ?? [];
        if (agents.length === 0) {
          process.stderr.write(`No catalog agents on ${instanceLabel(cmd)}.\n`);
          return;
        }
        await writeTable(
          catalogRows(agents),
          {
            columns: ["ID", "NAME", "SOURCES", "APPLIED"],
            keys: ["id", "name", "sources", "applied"],
            hints: { sources: { format: fmt.list } },
          },
          isWideOutput(cmd),
        );
        return;
      }
      const agent = await client.request<CatalogAgent>("GET", `/catalog/${encodeURIComponent(id)}`);
      if (getOutputFormat(cmd) !== "table") {
        printJson(agent);
        return;
      }
      const text = agent.files?.[MANIFEST_FILE] ?? "";
      process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
    } catch (err) {
      handleManifestError(err, cmd, { resource: "Catalog agent", identifier: id, listCommand: "ixora agents catalog" });
    }
  });

agentsCommand
  .command("bind")
  .argument("[agent_id]", "Agent ID; omit it to choose in a terminal")
  .argument(
    "[bindings...]",
    "<slot>=<connection> per profile slot, or one <connection> for a single-slot agent (omit in a terminal to pick per slot)",
  )
  .description(
    "Fill an agent's profile slots with connections, for every user and for schedules (kept across applies)",
  )
  .option(
    "--allow-override",
    "Let each person who runs the agent use their own default connection instead (schedules and service accounts keep the binding)",
  )
  .action(async (agentArg: string | undefined, args: string[], options: { allowOverride?: boolean }, cmd) => {
    let agentId = agentArg ?? "";
    try {
      const client = getClient(cmd);
      let slots: BindingRow[] | undefined;
      if (agentArg === undefined) ({ agentId, slots } = await chooseBindableAgent(cmd, client));
      const chosen =
        args.length > 0
          ? { bindings: parseBindArgs(args), allowOverride: Boolean(options.allowOverride) }
          : await promptBindings(cmd, client, agentId, options.allowOverride, slots);
      if (chosen === null) return;
      const result = await client.request<BindResponse>(
        "PUT",
        `/agents/${encodeURIComponent(agentId)}/bindings`,
        jsonBody({
          bindings: chosen.bindings,
          ...(chosen.allowOverride ? { allow_override: true } : {}),
        }),
      );
      if (getOutputFormat(cmd) !== "table") {
        printJson(result);
        return;
      }
      const runnable = result.bindings.every((row) => row.effective !== null);
      printLines([`Bound ${agentId} on ${instanceLabel(cmd)}`, ""]);
      // Only the agent's owner or an admin gets this far: they manage the binding.
      await writeTable(profileRows(result.bindings, true), PROFILE_TABLE, isWideOutput(cmd));
      const after = [
        ...formatFindings(result.findings, slotConnections(result.bindings)),
        ...result.notes.map((note) => `  note  ${note}`),
        ...formatReadiness(agentId, result.bindings, runnable),
      ];
      if (after.length > 0) printLines(["", ...after]);
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      // The server names what is wrong (unknown slot, a connection that is
      // missing or not yours, an agent with no slots): say exactly that.
      if (err instanceof APIError && BIND_REFUSALS.has(err.errorId ?? "")) {
        writeError(sanitizeServerMessage(err.message));
        process.exitCode = 1;
        return;
      }
      handleManifestError(err, cmd, { resource: "Agent", identifier: agentId });
    }
  });

agentsCommand
  .command("versions")
  .argument("<agent_id>", "Agent ID")
  .description(
    "List an agent's versions and the git source of each; CURRENT marks the one that runs (-o wide adds each version's models)",
  )
  .action(async (agentId: string, _options, cmd) => {
    try {
      const client = getClient(cmd);
      const versions = await client.request<AgentVersion[]>(
        "GET",
        `/agents/${encodeURIComponent(agentId)}/versions`,
      );
      const rows =
        getOutputFormat(cmd) === "table"
          ? versions.map((v) => ({
              ...v,
              source: sourceLabel({ ref: v.ref, commit: v.commit, dirty: Boolean(v.dirty) }) ?? "",
              created_at: formatTimestamp(v.created_at),
              current: v.current ? "*" : "",
            }))
          : versions;
      // `-o wide` adds the model preferences the version's manifest named.
      const spec: TableSpec = isWideOutput(cmd)
        ? {
            columns: ["VERSION", "STAGE", "SOURCE", "CREATED", "CURRENT", "MODEL", "REASONING", "FOLLOWUP"],
            keys: [
              "version",
              "stage",
              "source",
              "created_at",
              "current",
              "model",
              "reasoning_model",
              "followup_model",
            ],
          }
        : {
            columns: ["VERSION", "STAGE", "SOURCE", "CREATED", "CURRENT"],
            keys: ["version", "stage", "source", "created_at", "current"],
          };
      await outputList(cmd, rows as unknown as Record<string, unknown>[], spec);
    } catch (err) {
      handleError(err, {
        resource: "Agent",
        identifier: agentId,
        listCommand: "ixora agents list",
        ...urlContext(cmd),
      });
    }
  });

agentsCommand
  .command("rollback")
  .argument("<agent_id>", "Agent ID")
  .argument("<version>", "Version to make current (see `ixora agents versions`)", parsePositiveInt)
  .description("Make an earlier version the one that runs")
  .option("--yes", "Lend your personal connections that the version names to the agent's runners, without a prompt")
  .action(async (agentId: string, version: number, options: { yes?: boolean }, cmd) => {
    try {
      const client = getClient(cmd);
      const path = `/agents/${encodeURIComponent(agentId)}/versions/${version}/current`;
      let result: RollbackResult;
      try {
        result = await client.request<RollbackResult>("POST", path);
      } catch (err) {
        if (!isLendRefusal(err)) throw err;
        const lends = await rollbackLends(client, err);
        if (lends.length === 0) throw err;
        if (!(await confirmLends(lends, agentId, options.yes, err))) return;
        result = await client.request<RollbackResult>(
          "POST",
          path,
          jsonBody({ confirm_lend: lends.map((l) => l.connection_id) }),
        );
      }
      const source = sourceLabel(result.source);
      const label = source ? ` (${source})` : "";
      reportMutation(
        cmd,
        result as unknown as Record<string, unknown>,
        `Agent '${agentId}' now runs version ${result.version}${label} on ${instanceLabel(cmd)}.`,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      if (err instanceof APIError && err.errorId === "version_not_found") {
        writeError(
          `Agent '${agentId}' has no version ${version}. Run \`ixora agents versions ${agentId}\` to see them.`,
        );
        process.exitCode = 1;
        return;
      }
      handleError(err, {
        resource: "Agent",
        identifier: agentId,
        listCommand: "ixora agents list",
        ...urlContext(cmd),
      });
    }
  });

/**
 * The lends a rollback refusal names. Rollback has no diff, and the SDK keeps
 * only the refusal's detail, which names the lent connections: each is the
 * caller's own personal connection (PLAN 2.7 rule 4), so its id comes from
 * the caller's connection list.
 */
async function rollbackLends(
  client: AgentOSClient,
  refusal: APIError,
): Promise<Array<Pick<Lend, "connection" | "connection_id">>> {
  const own = await client.request<ConnectionView[]>("GET", "/connections?scope=personal");
  const named = (refusal.message.match(/connections? (.+) usable by /)?.[1] ?? "").split(", ");
  return own
    .filter((conn) => conn.agent === null && named.includes(conn.name))
    .map((conn) => ({ connection: conn.name, connection_id: conn.id }));
}

agentsCommand
  .command("set-model")
  .argument("[agent_id]", "Agent ID; omit it to choose in a terminal")
  .argument(
    "[model]",
    "Model in provider:model-id form; omit it to choose in a terminal",
  )
  .option(
    "--clear",
    "Remove the override: the manifest preference or the instance default applies again",
  )
  .description(
    "Set an agent's default model (kept across applies and restarts; the agent's owner or an admin)",
  )
  .action(
    async (agentArg: string | undefined, model: string | undefined, options: { clear?: boolean }, cmd) => {
      if (options.clear && model !== undefined) {
        writeError("Pass a model or --clear, not both.");
        process.exitCode = 1;
        return;
      }
      let agentId = agentArg ?? "";
      try {
        const client = getClient(cmd);
        agentId = agentArg ?? (await chooseAgent(cmd, client));
        const path = `/agents/${encodeURIComponent(agentId)}/model`;
        let wiring: ModelWiring;
        if (options.clear) {
          wiring = await client.request<ModelWiring>("PUT", path, jsonBody({ model: null }));
        } else {
          const chosen = await resolveModelChoice(cmd, client, model);
          if (chosen === null) return;
          wiring = await client.request<ModelWiring>("PUT", path, jsonBody({ model: chosen }));
        }
        const verb = options.clear ? "override cleared; it runs" : "set to";
        reportMutation(
          cmd,
          { agent_id: agentId, ...wiring },
          `Agent '${agentId}' model ${verb} ${wiring.model ?? "(none)"} (${modelRuleLabel(wiring.rule)}) on ${instanceLabel(cmd)}.`,
        );
      } catch (err) {
        if (isPromptCancellation(err)) throw err;
        if (isNotFoundError(err)) {
          writeError(
            `Agent '${agentId}' not found. Run \`ixora agents list\` to see available IDs.`,
          );
          process.exitCode = 1;
          return;
        }
        // A model outside the catalog or unavailable: the server says which.
        if (err instanceof APIError && MODEL_REFUSALS.has(err.errorId ?? "")) {
          writeError(sanitizeServerMessage(err.message));
          process.exitCode = 1;
          return;
        }
        handleError(err, {
          resource: "Agent",
          identifier: agentId,
          listCommand: "ixora agents list",
          ...urlContext(cmd),
        });
      }
    },
  );

agentsCommand
  .command("set-approval")
  .argument("[agent_id]", "Agent ID (with --default, the mode); omit it to choose in a terminal")
  .argument("[mode]", "confirm or bypass; omit it to choose in a terminal (with --default, to show the default otherwise)")
  .option("--clear", "Remove the setting: the instance default (with --default, confirm) applies again")
  .option("--default", "Set the instance default for agents without their own setting (admin)")
  .description(
    "Set whether an agent's confirmation-required tools pause for approval (the agent's owner or an admin), or the instance default",
  )
  .addHelpText(
    "after",
    `\n${BYPASS_HELP}\n\nAn admin sets any agent and the instance default; the owner of a stored agent\nsets their own. The next run uses the new mode; nothing restarts.\n\nExamples:\n  ixora agents set-approval ibmi-agent bypass\n  ixora agents set-approval --default bypass\n  ixora agents set-approval --default --clear\n`,
  )
  .action(
    async (
      agentArg: string | undefined,
      modeArg: string | undefined,
      options: { clear?: boolean; default?: boolean },
      cmd,
    ) => {
      if (options.default) {
        if (modeArg !== undefined) {
          writeError("With --default, pass only the mode.");
          process.exitCode = 1;
          return;
        }
        await setDefaultApproval(cmd, agentArg, options.clear === true);
        return;
      }
      if (options.clear && modeArg !== undefined) {
        writeError("Pass a mode or --clear, not both.");
        process.exitCode = 1;
        return;
      }
      if (modeArg !== undefined && !isApprovalMode(modeArg)) {
        writeError(`Invalid mode '${modeArg}'. Expected ${APPROVAL_MODES.join(" or ")}.`);
        process.exitCode = 1;
        return;
      }
      let agentId = agentArg ?? "";
      try {
        const client = getClient(cmd);
        agentId = agentArg ?? (await chooseAgent(cmd, client));
        const mode: ApprovalMode | null = options.clear ? null : (modeArg ?? (await chooseApprovalMode(cmd)));
        const view = await client.request<ApprovalView>(
          "PUT",
          `/agents/${encodeURIComponent(agentId)}/approval-mode`,
          jsonBody({ mode }),
        );
        const verb = options.clear ? "setting cleared; it uses" : "set to";
        reportMutation(
          cmd,
          { agent_id: agentId, ...view },
          `Agent '${agentId}' approval mode ${verb} ${view.mode} (${approvalRuleLabel(view.rule)}) on ${instanceLabel(cmd)}.`,
        );
        if (view.mode === "bypass" && getOutputFormat(cmd) === "table") {
          process.stderr.write(
            `${chalk.yellow("!")} Its confirmation-required tools now run without asking. Set by its owner, this covers the owner's runs; set by an admin, everyone's.\n`,
          );
        }
      } catch (err) {
        if (isPromptCancellation(err)) throw err;
        if (isNotFoundError(err)) {
          writeError(
            `Agent '${agentId}' not found. Run \`ixora agents list\` to see available IDs.`,
          );
          process.exitCode = 1;
          return;
        }
        handleError(err, {
          resource: "Agent",
          identifier: agentId,
          listCommand: "ixora agents list",
          ...urlContext(cmd),
        });
      }
    },
  );

/** `PUT /approval-mode`: the new default and the one it replaced. */
interface DefaultApprovalSet extends DefaultApproval {
  previous: ApprovalMode;
}

/** `set-approval --default [mode] | --clear`: the instance default (admin). */
async function setDefaultApproval(cmd: Command, modeArg: string | undefined, clear: boolean): Promise<void> {
  if (clear && modeArg !== undefined) {
    writeError("Pass a mode or --clear, not both.");
    process.exitCode = 1;
    return;
  }
  if (modeArg !== undefined && !isApprovalMode(modeArg)) {
    writeError(`Invalid mode '${modeArg}'. Expected ${APPROVAL_MODES.join(" or ")}.`);
    process.exitCode = 1;
    return;
  }
  try {
    const client = getClient(cmd);
    const instance = instanceLabel(cmd);
    if (clear) {
      await client.request("DELETE", "/approval-mode");
      const current = await client.request<DefaultApproval>("GET", "/approval-mode");
      reportMutation(
        cmd,
        { ...current },
        `Default approval mode on ${instance} cleared; it is ${current.mode}. Agents without their own setting use it on their next run.`,
      );
      return;
    }
    if (modeArg === undefined && !canPick(cmd)) {
      // No mode and nothing to choose with: show the default.
      const current = await client.request<DefaultApproval>("GET", "/approval-mode");
      if (getOutputFormat(cmd) !== "table") {
        printJson(current);
        return;
      }
      process.stdout.write(
        `Default approval mode on ${instance}: ${current.mode} (${current.source === "api" ? "set by an admin" : "nothing set"})\n`,
      );
      return;
    }
    const mode = (modeArg as ApprovalMode | undefined) ?? (await chooseApprovalMode(cmd));
    const result = await client.request<DefaultApprovalSet>("PUT", "/approval-mode", jsonBody({ mode }));
    reportMutation(
      cmd,
      { ...result },
      `Default approval mode on ${instance} is now ${result.mode} (was ${result.previous}). Agents without their own setting use it on their next run.`,
    );
    if (result.mode === "bypass" && getOutputFormat(cmd) === "table") {
      process.stderr.write(
        `${chalk.yellow("!")} Confirmation-required tools of those agents now run without asking, on the caller's IBM i profile.\n`,
      );
    }
  } catch (err) {
    if (isPromptCancellation(err)) throw err;
    handleError(err, urlContext(cmd));
  }
}

agentsCommand
  .command("delete")
  .argument("<agent_id>", "Agent ID to archive")
  .description(
    "Archive an agent (the id stays reserved; undo with `components restore`). An ixora/v3 agent's sources, their secrets and managed connections are removed: after a restore, run `agents apply` with the secrets. A team or workflow is archived with `components delete`",
  )
  .option("--dry-run", "Verify the agent exists and emit the plan as JSON")
  .action(async (agentId: string, _options, cmd) => {
    try {
      const client = getClient(cmd);

      if (isDryRun(cmd)) {
        await client.agents.get(agentId);
        emitDryRunPlan({ action: "agents.delete", target: agentId });
        return;
      }

      await client.agents.get(agentId);
      // An ixora/v3 agent loses its sources with the archive; say so, since a
      // restore alone does not bring them back.
      const sources = await client
        .request<SourceView[]>("GET", `/agents/${encodeURIComponent(agentId)}/sources`)
        .catch(() => [] as SourceView[]);
      // The builder route archives (agno 3.0 component semantics): the id
      // stays reserved and `POST /components/{id}/restore` brings the agent
      // back; the schedules the archive disabled stay disabled until resumed.
      // It archives agents only: a team or workflow id is 404.
      await client.request("DELETE", `/agents/${agentId}`);
      reportMutation(
        cmd,
        { agent_id: agentId, action: "archived" },
        Array.isArray(sources) && sources.length > 0
          ? `Agent ${agentId} archived, and its sources, secrets and managed connections removed (restore with \`ixora components restore ${agentId}\`, then \`ixora agents apply <dir>\` with the secrets).`
          : `Agent ${agentId} archived (restore with \`ixora components restore ${agentId}\`).`,
      );
    } catch (err) {
      if (err instanceof APIError && err.status === 404) {
        writeError(
          `Agent '${agentId}' not found. \`agents delete\` archives agents only: archive a team or workflow with \`ixora components delete ${agentId}\`. Run \`ixora agents list\` to see agent IDs.`,
        );
        process.exitCode = 1;
        return;
      }
      handleError(err, {
        resource: "Agent",
        identifier: agentId,
        listCommand: "ixora agents list",
        ...urlContext(cmd),
      });
    }
  });

// `agents skills ...` — platform skills: SKILL.md bundles uploaded to the
// instance's /skills store and referenced from a manifest's `skills:` list.
// (Top-level `ixora skills` is the coding-agent skill-bundle installer.)
const skillsSubCommand = new Command("skills").description(
  "Manage platform skills (SKILL.md bundles) agents can reference from a manifest",
);

const OWNER_OPTION_TEXT = "A person's personal skill, by user name (implies --scope personal)";

skillsSubCommand
  .command("push")
  .argument("<dir>", "Skill folder: SKILL.md plus optional references/ and scripts/")
  .description("Upload a skill folder as the next version (no-op when unchanged)")
  .addOption(
    scopeOption("personal (yours; the default) or instance (everyone's; admin only)", WRITE_SCOPES),
  )
  .option("--dry-run", "List the files that would be uploaded without contacting the server")
  .action(async (dir: string, options: { scope?: Scope }, cmd) => {
    try {
      const client = getClient(cmd);
      if (isDryRun(cmd)) {
        const { readSkillFolder } = await import("../lib/agent-skills.js");
        const bundle = readSkillFolder(dir);
        emitDryRunPlan({
          action: "agents.skills.push",
          target: bundle.name,
          payload: {
            name: bundle.name,
            ...(options.scope ? { scope: options.scope } : {}),
            files: Object.keys(bundle.files),
          },
        });
        return;
      }
      const result = await pushSkill(client, dir, options.scope);
      reportMutation(cmd, result as unknown as Record<string, unknown>, skillPushLine(result));
      const stale = stalePinsWarning(result);
      if (stale) writeWarning(stale);
    } catch (err) {
      handleManifestError(err, cmd, { resource: "Skill", listCommand: "ixora agents skills list" });
    }
  });

skillsSubCommand
  .command("list")
  .description("List every skill: builtin, instance, and everyone's personal ones (latest version per name)")
  .addOption(scopeOption("Only this scope"))
  .option("--owner <user>", "Only this person's personal skills")
  .action(async (options: { scope?: string; owner?: string }, cmd) => {
    try {
      const client = getClient(cmd);
      const skills = await listSkills(client, options);
      await outputList(
        cmd,
        getOutputFormat(cmd) === "table"
          ? skills.map((s) => ({
              name: s.name,
              version: s.version,
              scope: s.scope,
              owner: s.owner ?? "",
              description: s.description,
              scripts: s.scripts.length,
              references: s.references.length,
            }))
          : (skills as unknown as Record<string, unknown>[]),
        {
          columns: ["NAME", "VERSION", "SCOPE", "OWNER", "DESCRIPTION", "SCRIPTS", "REFERENCES"],
          keys: ["name", "version", "scope", "owner", "description", "scripts", "references"],
        },
      );
    } catch (err) {
      handleError(err, { ...urlContext(cmd) });
    }
  });

skillsSubCommand
  .command("get")
  .argument("[name]", "Skill name (yours first, then instance, then builtin); omit it to choose in a terminal")
  .description("Show a skill (latest version unless --version) and its version list")
  .addOption(scopeOption("Look in this scope only"))
  .option("--owner <user>", OWNER_OPTION_TEXT)
  .option("--version <n>", "A specific version", parsePositiveInt)
  .option("--files", "Include file contents")
  .action(async (name: string | undefined, options, cmd) => {
    try {
      const client = getClient(cmd);
      let scope = options.scope as string | undefined;
      let owner = options.owner as string | undefined;
      if (name === undefined) {
        // The chosen skill's own scope and owner, so a personal and an
        // instance skill of one name stay apart.
        ({ name, scope, owner } = await chooseSkill(cmd, client, { scope, owner }));
      }
      const skill = await getSkill(client, name, {
        scope,
        owner,
        version: options.version as number | undefined,
        files: Boolean(options.files),
      });
      if (getOutputFormat(cmd) === "json" || options.files) {
        printJson(skill);
        return;
      }
      const labels = ["Name", "Version", "Versions", "Scope"];
      const keys = ["name", "version", "versions", "scope"];
      if (skill.owner) {
        labels.push("Owner");
        keys.push("owner");
      }
      outputDetail(
        cmd,
        {
          name: skill.name,
          version: skill.version,
          versions: skill.versions.join(", "),
          scope: skill.scope,
          owner: skill.owner,
          description: skill.description,
          references: skill.references.join(", ") || "(none)",
          scripts: skill.scripts.join(", ") || "(none)",
          content_hash: skill.content_hash,
        },
        {
          labels: [...labels, "Description", "References", "Scripts", "Hash"],
          keys: [...keys, "description", "references", "scripts", "content_hash"],
        },
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, {
        resource: "Skill",
        identifier: name,
        listCommand: "ixora agents skills list",
        ...urlContext(cmd),
      });
    }
  });

skillsSubCommand
  .command("delete")
  .argument("<name>", "Skill name (yours first, then instance, then builtin)")
  .description("Delete every version of a skill (personal: its owner or an admin; instance: an admin)")
  .addOption(scopeOption("Look in this scope only"))
  .option("--owner <user>", OWNER_OPTION_TEXT)
  .option("--dry-run", "Check the skill exists and print the plan without deleting")
  .action(async (name: string, options: { scope?: string; owner?: string }, cmd) => {
    try {
      const client = getClient(cmd);
      const flags = { scope: options.scope, owner: options.owner };
      if (isDryRun(cmd)) {
        const skill = await getSkill(client, name, flags);
        emitDryRunPlan({
          action: "agents.skills.delete",
          target: name,
          payload: { scope: skill.scope, owner: skill.owner },
        });
        return;
      }
      await deleteSkill(client, name, flags);
      reportMutation(cmd, { skill: name, action: "deleted" }, `Skill '${name}' deleted.`);
    } catch (err) {
      if (err instanceof APIError && err.status === 409) {
        writeError(sanitizeServerMessage(err.message));
        process.exitCode = 1;
        return;
      }
      handleError(err, {
        resource: "Skill",
        identifier: name,
        listCommand: "ixora agents skills list",
        ...urlContext(cmd),
      });
    }
  });

agentsCommand.addCommand(skillsSubCommand);

// `agents toolsets ...` — browse the IBM i toolsets an ibmi source's
// `prebuilt` entry names: the reserved sql, discovery and cl (the built-in
// tools) first, then the curated SQL toolsets. Always emits raw JSON.
const toolsetsSubCommand = new Command("toolsets").description(
  "Browse the IBM i toolsets a prebuilt entry names: the reserved sql, discovery and cl, and the curated SQL toolsets (always outputs JSON)",
);

toolsetsSubCommand
  .command("list")
  .description("List the reserved IBM i toolsets (sql, discovery, cl) and the curated ones (always JSON)")
  .action(async (_options, cmd) => {
    try {
      const client = getClient(cmd);
      printJson(await client.request("GET", "/toolsets"));
    } catch (err) {
      handleError(err, { ...urlContext(cmd) });
    }
  });

toolsetsSubCommand
  .command("get")
  .argument("[name]", "Toolset name; omit it to choose in a terminal")
  .description("Show a toolset's tools: descriptions, parameters, and SQL statements (always JSON)")
  .action(async (name: string | undefined, _options, cmd) => {
    try {
      const client = getClient(cmd);
      name ??= await pickArgument(cmd, {
        what: "a toolset name",
        listCommand: "ixora agents toolsets list",
        message: "Toolset",
        empty: `No toolsets on ${instanceLabel(cmd)}.`,
        load: async () => ({
          choices: rowChoices(
            await client.request<Array<Record<string, unknown>>>("GET", "/toolsets"),
            "name",
            (t) => ({ label: t.name, details: [t.title, t.tool_count === undefined ? "" : `${t.tool_count} tools`] }),
          ),
        }),
      });
      printJson(
        await client.request("GET", `/toolsets/${encodeURIComponent(name)}`),
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, {
        resource: "Toolset",
        identifier: name,
        listCommand: "ixora agents toolsets list",
        ...urlContext(cmd),
      });
    }
  });

agentsCommand.addCommand(toolsetsSubCommand);

type AgentRun = Awaited<ReturnType<AgentOSClient["agents"]["run"]>>;

/** `agents run --model`: a provider:model-id; the instance checks it against its catalog. */
function parseRunModel(value: string): string {
  if (!parseModelId(value)) {
    throw new InvalidArgumentError("Expected provider:model-id (e.g. anthropic:claude-sonnet-4-6).");
  }
  return value;
}

// The SDK's run() / runStream() send no `model` field, so a run with a
// per-run model posts the same form itself.

function runAgent(client: AgentOSClient, agentId: string, input: StartBackgroundRunInput): Promise<AgentRun> {
  if (!input.model) return client.agents.run(agentId, input);
  return client.request<AgentRun>("POST", `/agents/${encodeURIComponent(agentId)}/runs`, {
    body: buildRunForm(input, { stream: false }),
  });
}

async function runAgentStream(
  client: AgentOSClient,
  agentId: string,
  input: StartBackgroundRunInput,
): Promise<AgentStream> {
  if (!input.model) return client.agents.runStream(agentId, input);
  const controller = new AbortController();
  const response = await client.requestStream("POST", `/agents/${encodeURIComponent(agentId)}/runs`, {
    body: buildRunForm(input, { stream: true }),
    signal: controller.signal,
  });
  return AgentStream.fromSSEResponse(response, controller);
}

/** `PUT /agents/{id}/bindings` refusals (`error_id`) whose message says what to fix. */
const BIND_REFUSALS: ReadonlySet<string> = new Set([
  "unknown_slot",
  "connection_not_owned",
  "connection_not_found",
  "agent_not_found",
  "not_an_ibmi_agent",
  "override_personal_toolkit",
]);

function printLines(lines: string[]): void {
  process.stdout.write(`${lines.join("\n")}\n`);
}

/** Slot → name of the connection bound to it. */
function slotConnections(rows: BindingRow[]): Map<string, string> {
  return new Map(rows.flatMap((row) => (row.connection ? [[row.slot, row.connection.name] as const] : [])));
}

/**
 * `apply` / `diff`: load the manifest and the files it references, record
 * where it came from in git, push local skill folders (apply only), then let
 * the server compile, classify and (for apply) write a version. An apply that
 * lends a personal connection is refused until the applier confirms the lend
 * (`confirmLends`), and is then sent again with `confirm_lend`.
 */
async function manifestAction(
  cmd: Command,
  pathArg: string | undefined,
  mode: "apply" | "diff",
  options: ManifestOptions = {},
): Promise<void> {
  const expectVersion = options.expectVersion;
  const connections = options.connection ?? {};
  try {
    const client = getClient(cmd);
    let loaded: LoadedManifest;
    let source: ManifestSource;
    if (options.catalog !== undefined) {
      // A catalog agent comes from the instance, not from a git checkout.
      const entry = await client.request<CatalogAgent>(
        "GET",
        `/catalog/${encodeURIComponent(options.catalog)}`,
      );
      loaded = loadCatalogManifest(options.catalog, entry.files ?? {});
      source = { ref: null, commit: null, dirty: false };
    } else {
      loaded = loadManifest(pathArg ?? ".");
      source = readGitSource(loaded.baseDir, bundlePaths(loaded));
    }
    let manifest: AgentManifest;
    // A v3 apply sends each `${NAME}` value and the IBM i pins of its inline
    // sources (a source remapped by --connection has neither); both are
    // settled before a skill is pushed, so a missing value or an untrusted
    // certificate changes nothing. Diff sends neither.
    let sourceFields: { secrets?: Record<string, string>; pins?: Record<string, string> } = {};
    if (mode === "apply" && isV3(loaded.manifest)) {
      const compiled = remapSources(loaded.manifest, connections);
      const secrets = await resolveSecrets(compiled);
      const pins = await resolvePins(client, compiled, secrets, { trust: options.trust, yes: options.yes });
      sourceFields = {
        ...(Object.keys(secrets).length ? { secrets } : {}),
        ...(Object.keys(pins).length ? { pins } : {}),
      };
    } else if (options.trust || options.yes) {
      writeWarning(
        mode === "diff"
          ? "--yes and --trust are ignored: diff and --dry-run lend nothing and check no certificate."
          : "--yes and --trust apply only to an ixora/v3 manifest.",
      );
    }
    if (mode === "apply") {
      manifest = await pushSkillPaths(cmd, client, loaded);
    } else {
      manifest = withSkillNames(loaded);
      if (loaded.skills.length > 0) {
        writeWarning(
          `diff does not push local skills; it compares ${loaded.skills.map((s) => `'${s.name}'`).join(", ")} as last pushed.`,
        );
      }
    }
    const bundle: ManifestBundle = {
      manifest,
      files: loaded.files,
      source,
      ...(expectVersion === undefined ? {} : { expected_version: expectVersion }),
      ...(Object.keys(connections).length ? { connections } : {}),
      ...sourceFields,
    };
    let result: ApplyResponse;
    try {
      result = await submitBundle(client, bundle, mode);
    } catch (err) {
      if (mode !== "apply" || !isLendRefusal(err)) throw err;
      // The refusal's body lists the lends, but the SDK keeps only its
      // detail: a diff of the same bundle lists them with their ids.
      const { secrets: _secrets, pins: _pins, ...diffBundle } = bundle;
      const lends = (await submitBundle(client, diffBundle, "diff")).lends ?? [];
      if (lends.length === 0) throw err;
      if (!(await confirmLends(lends, bundle.manifest.id ?? "", options.yes, err))) return;
      result = await submitBundle(client, { ...bundle, confirm_lend: lends.map((l) => l.connection_id) }, "apply");
    }
    if (getOutputFormat(cmd) !== "table") {
      printJson(result);
      return;
    }
    const slotNames = result.findings.some((f) => f.status !== "ok")
      ? await slotConnectionNames(client, result)
      : new Map<string, string>();
    printLines(formatManifestReport(result, { mode, instance: instanceLabel(cmd), connections: slotNames }));
    const sources = result.sources ?? [];
    if (sources.length > 0) await writeTable(applySourceRows(sources), APPLY_SOURCES_TABLE, isWideOutput(cmd));
    const lent = lendLines(result.lends ?? [], result.agent_id, mode);
    if (lent.length > 0) printLines(lent);
    for (const warning of result.warnings) writeWarning(warning);
    const reminders = mode === "apply" ? grantsReminders(sources) : [];
    if (reminders.length > 0) printLines(reminders);
  } catch (err) {
    if (isPromptCancellation(err)) throw err;
    handleManifestError(err, cmd, { resource: "Agent" });
  }
}

function isLendRefusal(err: unknown): err is APIError {
  return err instanceof APIError && err.errorId === "lend_confirmation_required";
}

/**
 * Show what an apply or rollback lends, one line per lend, and ask "Lend
 * it?". `--yes` confirms without asking. Without a terminal and without
 * `--yes`, the refusal is printed with its hint (pass --yes) and the command
 * exits 1. False when nothing is to be sent again.
 */
async function confirmLends(
  lends: Array<Pick<Lend, "connection"> & Partial<Lend>>,
  agentId: string,
  yes: boolean | undefined,
  refusal: APIError,
): Promise<boolean> {
  for (const lend of lends) {
    const what = lend.source ? ` (source ${lend.source}, ${lend.type})` : "";
    const who = lend.runners ?? "everyone who may run the agent";
    process.stderr.write(`${agentId} would lend your connection ${lend.connection}${what} to ${who}.\n`);
  }
  if (yes) return true;
  if (!process.stdin.isTTY) throw refusal;
  if (await confirmPrompt("Lend it?")) return true;
  process.stderr.write("Nothing changed.\n");
  process.exitCode = 1;
  return false;
}

/**
 * Slot → connection name (bound, else the applier's default for a defaulted
 * slot), so a missing authority names the connection that lacks it.
 * Cosmetic: when the bindings cannot be read the report names the slot.
 */
async function slotConnectionNames(
  client: AgentOSClient,
  result: ApplyResponse,
): Promise<Map<string, string>> {
  let names = new Map<string, string>();
  try {
    const rows = await client.request<BindingRow[]>(
      "GET",
      `/agents/${encodeURIComponent(result.agent_id)}/bindings`,
    );
    names = slotConnections(rows);
  } catch {
    // A diff of a new agent has no bindings to read.
  }
  if (result.default_connection) {
    for (const slot of result.defaulted) names.set(slot, result.default_connection);
  }
  return names;
}

/**
 * `set-model` and `inspect` with no agent_id: choose from the instance's
 * agents in a terminal with table output; otherwise the argument is required.
 */
async function chooseAgent(cmd: Command, client: AgentOSClient): Promise<string> {
  if (!canPick(cmd)) throw needArgument("an agent ID", "ixora agents list");
  return pickOne("Agent", componentChoices(await client.agents.list()), {
    empty: `No agents on ${instanceLabel(cmd)}. Create one first: ixora agents init <dir>, then ixora agents apply <dir>`,
  });
}

/** `set-approval` with no mode: choose in a terminal with table output; otherwise it is required. */
async function chooseApprovalMode(cmd: Command): Promise<ApprovalMode> {
  if (!canPick(cmd)) throw needArgument("a mode: confirm or bypass");
  return pickOne<ApprovalMode>(
    "Approval mode",
    [
      { name: `confirm  ${chalk.dim("each confirmation-required call pauses for approval")}`, value: "confirm" },
      { name: `bypass   ${chalk.dim("those calls run without asking, on the caller's IBM i profile")}`, value: "bypass" },
    ],
    { empty: "No modes" },
  );
}

/**
 * `skills get` with no name: choose from the skills `--scope` / `--owner`
 * list. Returns the chosen skill's name with its own scope and owner.
 */
async function chooseSkill(
  cmd: Command,
  client: AgentOSClient,
  flags: { scope?: string; owner?: string },
): Promise<{ name: string; scope: string; owner: string | undefined }> {
  if (!canPick(cmd)) throw needArgument("a skill name", "ixora agents skills list");
  const skills = await listSkills(client, flags);
  const skill = await pickOne(
    "Skill",
    skills.map((s) => ({
      name: `${s.name}  ${chalk.dim([s.owner ? `${s.scope}: ${s.owner}` : s.scope, `v${s.version}`].join(" · "))}`,
      value: s,
    })),
    { empty: `No skills on ${instanceLabel(cmd)}. Add one first: ixora agents skills push <dir>` },
  );
  return { name: skill.name, scope: skill.scope, owner: skill.owner ?? undefined };
}

/**
 * `bind` with no agent_id: choose from the instance's agents that have a
 * profile slot (each one's `GET /agents/{id}/bindings`) in a terminal with
 * table output; otherwise the argument is required. Returns the chosen
 * agent's slots with its id.
 */
async function chooseBindableAgent(
  cmd: Command,
  client: AgentOSClient,
): Promise<{ agentId: string; slots: BindingRow[] }> {
  if (!canPick(cmd)) throw needArgument("an agent ID", "ixora agents list");
  const choices = componentChoices(await client.agents.list());
  const slotted = new Map<string, BindingRow[]>();
  await Promise.all(
    choices.map(async ({ value: id }) => {
      try {
        const slots = await client.request<BindingRow[]>("GET", `/agents/${encodeURIComponent(id)}/bindings`);
        if (slots.length > 0) slotted.set(id, slots);
      } catch (err) {
        // An agent the instance does not wire, or an instance with no /bindings.
        if (!isNotFoundError(err)) throw err;
      }
    }),
  );
  const agentId = await pickOne(
    "Agent",
    choices.filter((choice) => slotted.has(choice.value)),
    {
      empty: `No agents on ${instanceLabel(cmd)} have profile slots to bind; only agents with IBM i tools have them. Create one: ixora agents init <dir>, then ixora agents apply <dir>`,
    },
  );
  return { agentId, slots: slotted.get(agentId) ?? [] };
}

/**
 * `bind` with no bindings: one prompt per slot over the caller's
 * connections (system, user, special authorities), defaulting to the
 * current binding, then whether to allow override (unless `--allow-override`
 * was passed). `known` holds the agent's slots when the picker read them.
 * Throws `needArgument` when it cannot ask: no terminal, or -o json /
 * -o compact. Returns null (error written, exit 1) when there is nothing to
 * bind.
 */
async function promptBindings(
  cmd: Command,
  client: AgentOSClient,
  agentId: string,
  allowOverride: boolean | undefined,
  known?: BindingRow[],
): Promise<{ bindings: Record<string, string>; allowOverride: boolean } | null> {
  if (!canPick(cmd)) {
    throw needArgument(`[<slot>=]<connection>... bindings for '${agentId}'`, `ixora agents get ${agentId}`);
  }
  const slots =
    known ??
    (await client.request<BindingRow[]>("GET", `/agents/${encodeURIComponent(agentId)}/bindings`));
  if (slots.length === 0) {
    writeError(`Agent '${agentId}' has no profile slots to bind.`);
    process.exitCode = 1;
    return null;
  }
  // A binding takes a personal IBM i connection that no agent owns.
  const connections = (await client.request<ConnectionView[]>("GET", "/connections")).filter(
    (c) => c.type === "ibmi" && c.scope === "personal" && c.agent === null,
  );
  if (connections.length === 0) {
    writeError("No connections to bind. Add one: ixora connections add <name> --type ibmi --host <host> --user <USER>");
    process.exitCode = 1;
    return null;
  }
  // A personal connection's name is unique for its owner, so bind by name.
  const choices = connectionChoices(connections).map((choice, i) => ({ ...choice, value: connections[i]?.name ?? choice.value }));
  const bindings: Record<string, string> = {};
  for (const slot of slots) {
    bindings[slot.slot] = await select<string>(
      {
        message: slot.description ? `${slot.slot} — ${slot.description}` : slot.slot,
        choices,
        default: slot.connection?.name,
      },
      { output: process.stderr },
    );
  }
  return {
    bindings,
    allowOverride:
      allowOverride ||
      (await confirm(
        {
          message: "Allow override (people with a default connection run on it instead of this binding)?",
          default: slots.some((slot) => slot.allow_override),
        },
        { output: process.stderr },
      )),
  };
}

function skillPushLine(result: PushSkillResult): string {
  const verb = result.action === "created" ? "Pushed" : "Unchanged";
  return `${verb} skill '${result.name}' version ${result.version} (${result.scope})`;
}

/**
 * A pushed skill never moves the agents that pin an older version — their
 * config keeps the old row's id until the manifest is re-applied. Name them so
 * the user knows what to re-apply; `exclude` is the agent being applied right
 * now, which is about to re-pin anyway.
 */
function stalePinsWarning(result: PushSkillResult, exclude?: string): string | undefined {
  const stale = (result.referenced_by ?? []).filter(
    (ref) => ref.version !== result.version && ref.component_id !== exclude,
  );
  if (stale.length === 0) return undefined;
  return [
    `${stale.length} agent(s) still pin an older version of '${result.name}':`,
    ...stale.map((ref) => `- ${ref.component_id} (v${ref.version})`),
    `Re-apply their manifests to move them to version ${result.version}.`,
  ].join("\n");
}

/**
 * Push every `skills: [{path}]` folder and rewrite the entry to
 * `{name, version}` before applying. Pushes are reported on stderr so JSON
 * stdout stays clean.
 */
async function pushSkillPaths(
  cmd: Command,
  client: AgentOSClient,
  loaded: LoadedManifest,
): Promise<AgentManifest> {
  const { spec, pushed } = await pushManifestSkillPaths(client, loaded.manifest, loaded.baseDir);
  for (const result of pushed) {
    if (getOutputFormat(cmd) === "table") writeSuccess(skillPushLine(result));
    const stale = stalePinsWarning(result, loaded.manifest.id);
    if (stale) writeWarning(stale);
  }
  return spec;
}

/**
 * Definition-flow error mapping: manifest and argument errors, a manifest the
 * server refuses (`manifest_invalid`), and 409s (an apply that landed first,
 * an id another component holds) are user errors worded by whoever raised
 * them; everything else goes to the shared handler.
 */
function handleManifestError(
  err: unknown,
  cmd: Command,
  ctx: { resource: string; identifier?: string; listCommand?: string },
): void {
  const refusal = describeSourceRefusal(err, ctx.resource === "Agent" ? ctx.identifier : undefined);
  if (refusal) {
    writeError(refusal.message);
    process.exitCode = refusal.exitCode;
    return;
  }
  if (
    err instanceof ManifestError ||
    err instanceof BindError ||
    (err instanceof APIError && (err.status === 409 || err.errorId === "manifest_invalid"))
  ) {
    writeError(err instanceof APIError ? sanitizeServerMessage(err.message) : err.message);
    process.exitCode = 1;
    return;
  }
  handleError(err, { ...ctx, ...urlContext(cmd) });
}

/**
 * Disambiguate the variadic positional shape on `agents continue`. Returns
 * `{ agentId?, runId, toolResults? }`. The two-positional UUID-then-JSON
 * case is the only one that needs sniffing — everything else is unambiguous
 * by arity.
 */
export function parseContinuePositionals(
  a: string | undefined,
  b: string | undefined,
  c: string | undefined,
): {
  agentId?: string;
  runId?: string;
  toolResults?: string;
} {
  const args = [a, b, c].filter((x): x is string => typeof x === "string");
  if (args.length === 0) return {};
  if (args.length === 1) {
    return { runId: args[0] };
  }
  if (args.length === 2) {
    const second = args[1] ?? "";
    const looksLikeJson =
      second.startsWith("{") || second.startsWith("[") || second.startsWith('"');
    if (looksLikeJson) {
      return { runId: args[0], toolResults: second };
    }
    return { agentId: args[0], runId: second };
  }
  return { agentId: args[0], runId: args[1], toolResults: args[2] };
}
