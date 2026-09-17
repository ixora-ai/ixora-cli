import { parseNonNegativeInt, parsePositiveInt } from "../lib/agentos-options.js";
import { APIError } from "@worksofadam/agentos-sdk";
import type { AgentStream } from "@worksofadam/agentos-sdk";
import chalk from "chalk";
import { Command, Option } from "commander";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  getClient,
  urlContext,
} from "../lib/agentos-client.js";
import { handleError } from "../lib/agentos-errors.js";
import {
  AlreadyExistsError,
  ConflictError,
  ManifestError,
  applyComponent,
  compileManifest,
  createComponent,
  manifestBaseDir,
  parseManifestYaml,
  readIbmiToolsFile,
  readManifestFile,
  resolveManifestFiles,
  scaffoldManifest,
  slugify,
  updateComponent,
  validateManifest,
  type AgentManifest,
  type ApplyResult,
  type CompileResponse,
} from "../lib/agent-manifest.js";
import {
  deleteSkill,
  getSkill,
  listSkills,
  pushManifestSkillPaths,
  pushSkill,
  type PushSkillResult,
} from "../lib/agent-skills.js";
import { interactiveResume } from "../lib/agentos-interactive.js";
import { emitDryRunPlan, isDryRun } from "../lib/dry-run.js";
import {
  getOutputFormat,
  outputDetail,
  outputList,
  printJson,
  reportMutation,
  writeError,
  writeSuccess,
  writeWarning,
} from "../lib/agentos-output.js";
import {
  deletePausedRun,
  listPausedRuns,
  readPausedRun,
} from "../lib/agentos-paused-runs.js";
import type { PausedRunState } from "../lib/agentos-paused-runs.js";
import { requestResumeStream } from "../lib/agentos-resume.js";
import {
  resolveModelChoice,
  type SetModelResponse,
} from "../lib/agentos-set-model.js";
import {
  displayPausedToolInfo,
  EXIT_CODE_PAUSED,
  handleNonStreamRun,
  handleStreamRun,
  type StreamRunResult,
} from "../lib/agentos-stream.js";
import {
  buildConfirmPayload,
  buildRejectPayload,
  startBackgroundRun,
} from "../lib/agentos-background.js";
import { writeBackgroundRun } from "../lib/agentos-background-runs.js";
import {
  cancelRun,
  emitBackgroundStart,
  pausedSummary,
  runsAction,
  watchRun,
} from "../lib/agentos-runs-command.js";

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
      const agents = await client.agents.list();

      const limit = opts.limit as number;
      const page = opts.page as number;
      const start = (page - 1) * limit;
      const paged = agents.slice(start, start + limit);
      const meta = {
        page,
        limit,
        total_pages: Math.ceil(agents.length / limit),
        total_count: agents.length,
      };

      outputList(cmd, paged as unknown as Record<string, unknown>[], {
        columns: ["ID", "NAME", "DESCRIPTION"],
        keys: ["id", "name", "description"],
        meta,
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

agentsCommand
  .command("get")
  .argument("<agent_id>", "Agent ID")
  .description("Get agent details")
  .action(async (agentId: string, _options, cmd) => {
    try {
      const client = getClient(cmd);
      const agent = await client.agents.get(agentId);

      const format = getOutputFormat(cmd);
      if (format === "json") {
        outputDetail(cmd, agent as Record<string, unknown>, {
          labels: [],
          keys: [],
        });
        return;
      }

      const modelDisplay = agent.model?.model ?? agent.model?.name ?? "N/A";
      outputDetail(
        cmd,
        {
          id: agent.id ?? "",
          name: agent.name ?? "",
          description: agent.description ?? "",
          model: modelDisplay,
        },
        {
          labels: ["ID", "Name", "Description", "Model"],
          keys: ["id", "name", "description", "model"],
        },
      );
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
  .command("run")
  .argument("<agent_id>", "Agent ID")
  .argument("<message>", "Message to send to the agent")
  .description("Run an agent with a message")
  .option(
    "--stream",
    "Stream the response via SSE; in a TTY, prompt to approve/reject inline when the run pauses",
  )
  .option("--session-id <id>", "Session ID for conversation context")
  .option("--user-id <id>", "User ID for personalization")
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
  .action(async (agentId: string, message: string, options, cmd) => {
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
            stream: options.background ? false : Boolean(options.stream),
            background: Boolean(options.background),
            bypass_confirmations: Boolean(options.bypassConfirmations),
          },
        });
        return;
      }

      if (options.background) {
        const start = await startBackgroundRun(client, "agent", agentId, {
          message,
          sessionId: options.sessionId,
          userId: options.userId,
        });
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
        const stream = await client.agents.runStream(agentId, {
          message,
          sessionId: options.sessionId,
          userId: options.userId,
        });
        result = await handleStreamRun(cmd, stream, "agent", {
          resourceId: agentId,
          prompt: message,
        });
      } else if (options.bypassConfirmations) {
        // Capture the result so a paused non-stream run can be auto-driven.
        const runResult = await client.agents.run(agentId, {
          message,
          sessionId: options.sessionId,
          userId: options.userId,
        });
        await handleNonStreamRun(
          cmd,
          { result: runResult },
          { resourceType: "agent", resourceId: agentId, prompt: message },
        );
        result = pausedSummary(runResult as Record<string, unknown>);
      } else {
        await handleNonStreamRun(
          cmd,
          () =>
            client.agents.run(agentId, {
              message,
              sessionId: options.sessionId,
              userId: options.userId,
            }),
          { resourceType: "agent", resourceId: agentId, prompt: message },
        );
      }

      if (result?.paused && result.runId && options.bypassConfirmations) {
        await watchRun(
          client,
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
  .option("--user-id <id>", "User ID")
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

        let cached: PausedRunState | null = null;
        if (!agentId || options.confirm || options.reject !== undefined) {
          cached = readPausedRun(runId);
        }
        if (!agentId) {
          if (!cached) {
            writeError(
              `No cached paused state for run ${runId}. Pass agent_id explicitly: ixora agents continue <agent_id> ${runId}`,
            );
            process.exitCode = 1;
            return;
          }
          agentId = cached.agent_id;
        }

        let tools: string;
        let sessionId = options.sessionId as string | undefined;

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
        if (options.stream) {
          const stream = await client.agents.continue(agentId, runId, {
            tools,
            sessionId,
            userId: options.userId,
            stream: true,
          });
          streamResult = await handleStreamRun(
            cmd,
            stream as AgentStream,
            "agent",
            { resourceId: agentId, prompt: cached?.prompt },
          );
          rePaused = streamResult.paused;
        } else {
          const result = await client.agents.continue(agentId, runId, {
            tools,
            sessionId,
            userId: options.userId,
            stream: false,
          });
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
        handleError(err, {
          resource: "Agent",
          identifier: capturedAgentId,
          listCommand: "ixora agents list",
          ...urlContext(cmd),
        });
      }
    },
  );

agentsCommand
  .command("pending")
  .argument("[run_id]", "Show details for one paused run; omit to list all")
  .description("List runs paused awaiting tool confirmation")
  .action((runId: string | undefined, _options, cmd) => {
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

      const all = listPausedRuns();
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
      outputList(cmd, rows as unknown as Record<string, unknown>[], {
        columns: ["RUN ID", "AGENT", "AGE", "TOOLS", "TOOL NAMES"],
        keys: ["run_id", "agent_id", "age", "tools", "tool_names"],
        meta: { page: 1, limit: rows.length, total_pages: 1, total_count: rows.length },
      });
      if (rows.length === 0) {
        process.stderr.write(
          `${chalk.dim("No paused runs. The cache lives at ~/.ixora/agentos-paused-runs/ (24h TTL).")}\n`,
        );
      } else {
        process.stderr.write(
          `\n${chalk.dim("Approve:")} ixora agents continue <RUN ID> --confirm --stream\n`,
        );
        process.stderr.write(
          `${chalk.dim("Reject: ")} ixora agents continue <RUN ID> --reject --stream\n`,
        );
      }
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
        resource: "Agent",
        identifier: agentId,
        listCommand: "ixora agents list",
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

const STAGES = ["published", "draft"] as const;

// ---------------------------------------------------------------------------
// create / apply / update / init — manifest v1 → POST /components:compile →
// agno's native /components routes (see src/lib/agent-manifest.ts).
// ---------------------------------------------------------------------------

const MANIFEST_FLAGS = (cmd: Command): Command =>
  cmd
    .option("--name <name>", "Display name")
    .option("--id <id>", "Stable agent id")
    .option("--model <provider:id>", "Model, e.g. anthropic:claude-sonnet-4-6")
    .option("--instructions <text>", "System prompt / mission")
    .option("--description <text>", "Description")
    .option("--toolsets <a,b,c>", "Comma-separated curated toolset names")
    .option(
      "--ibmi-tools <path>",
      "IBM i SQL tools YAML file (repeatable; merged into tools.ibmi)",
      collectPaths,
      [],
    )
    .option("--skills <a,b,c>", "Comma-separated platform skill names")
    .option("--knowledge <name>", "Knowledge base name (display name)")
    .option(
      "--learning <value>",
      "true | false | <machine name> — shared learning machine",
    )
    .option("--db <id>", "Database id")
    .option(
      "--options <json>",
      "Raw agno Agent fields as a JSON object, e.g. '{\"markdown\":true,\"num_history_runs\":5}'",
    )
    .addOption(new Option("--stage <stage>", "Component stage").choices(STAGES));

agentsCommand
  .command("init")
  .description("Print a starter *.agent.yaml manifest (v1) to stdout")
  .option("--name <name>", "Display name", "My IBM i Agent")
  .option("--id <id>", "Stable agent id (defaults to a slug of the name)")
  .action((options) => {
    process.stdout.write(
      scaffoldManifest({ name: String(options.name), id: options.id as string | undefined }),
    );
  });

MANIFEST_FLAGS(
  agentsCommand
    .command("create")
    .description("Create a new agent from a manifest, stdin, or flags")
    .option("-f, --file <file>", "Manifest YAML file (or '-' / stdin if piped)")
    .addOption(new Option("--kind <kind>", "Component kind").choices(["Agent"]))
    .option("--dry-run", "Compile and print the ComponentCreate body without creating"),
).action(async (options, cmd) => {
  try {
    const client = getClient(cmd);
    const resolved = await resolveSpec(cmd, options, { allowFlagsOnly: true });
    if (resolved === null) return;
    const spec = await pushSkillPaths(cmd, client, resolved, options);
    const compiled = await compileManifest(client, spec);
    if (isDryRun(cmd)) {
      emitDryRunPlan({
        action: "agents.create",
        target: compiled.component.component_id ?? spec.name,
        payload: compiled as unknown as Record<string, unknown>,
      });
      return;
    }
    reportApply(cmd, await createComponent(client, compiled));
  } catch (err) {
    handleManifestError(err, cmd, { resource: "Agent", listCommand: "ixora agents list" });
  }
});

MANIFEST_FLAGS(
  agentsCommand
    .command("apply")
    .description(
      "Apply a manifest (upsert). Pass a directory to apply every *.agent.yaml",
    )
    .requiredOption("-f, --file <file|dir>", "Manifest file or directory")
    .option("-R, --recursive", "Recurse into subdirectories (directory input)")
    .option("--dry-run", "Compile and print the ComponentCreate body/bodies without applying"),
).action(async (options, cmd) => {
  try {
    const client = getClient(cmd);
    const filePath = String(options.file);

    let isDir = false;
    try {
      isDir = statSync(filePath).isDirectory();
    } catch {
      writeError(`Manifest path not found: ${filePath}`);
      process.exitCode = 1;
      return;
    }

    if (!isDir) {
      const resolved = await resolveSpec(cmd, options, { allowFlagsOnly: false });
      if (resolved === null) return;
      const spec = await pushSkillPaths(cmd, client, resolved, options);
      const compiled = await compileManifest(client, withApplyId(spec));
      if (isDryRun(cmd)) {
        emitDryRunPlan({
          action: "agents.apply",
          target: compiled.component.component_id ?? spec.name,
          payload: compiled as unknown as Record<string, unknown>,
        });
        return;
      }
      reportApply(cmd, await applyComponent(client, compiled));
      return;
    }

    const files = listAgentManifests(filePath, Boolean(options.recursive));
    if (files.length === 0) {
      writeError(`No *.agent.yaml manifests found under ${filePath}`);
      process.exitCode = 1;
      return;
    }

    // Two-phase: parse, validate and resolve every manifest before any
    // request, so a single bad file can't leave the deployment half-applied.
    const specs: AgentManifest[] = [];
    for (const file of files) {
      const spec = resolveManifestFiles(readManifestFile(file), manifestBaseDir(file));
      validateManifest(spec, { requireIdOrName: true });
      specs.push(withApplyId(spec));
    }

    const compiledAll: CompileResponse[] = [];
    for (const spec of specs) {
      const pushedSpec = await pushSkillPaths(cmd, client, spec, {});
      compiledAll.push(await compileManifest(client, pushedSpec));
    }

    if (isDryRun(cmd)) {
      const plans = compiledAll.map((compiled) => ({
        action: "agents.apply",
        target: compiled.component.component_id,
        payload: compiled as unknown as Record<string, unknown>,
      }));
      printJson({ dry_run: true, action: "agents.apply", plans });
      return;
    }

    const results: ApplyResult[] = [];
    for (const compiled of compiledAll) {
      const result = await applyComponent(client, compiled);
      results.push(result);
      if (getOutputFormat(cmd) !== "json") {
        warnCompile(result);
        writeSuccess(applyLine(result));
      }
    }
    if (getOutputFormat(cmd) === "json") {
      printJson(results);
      return;
    }
    writeSuccess(`Applied ${results.length} manifest(s) from ${filePath}.`);
  } catch (err) {
    handleManifestError(err, cmd, { resource: "Agent", listCommand: "ixora agents list" });
  }
});

MANIFEST_FLAGS(
  agentsCommand
    .command("update")
    .argument("<agent_id>", "Agent ID to update")
    .description("Update an agent with sparse fields (partial edit)")
    .option("-f, --file <file>", "Manifest YAML file (or stdin if piped)")
    .option("--dry-run", "Compile the merged config and print it without updating"),
).action(async (agentId: string, options, cmd) => {
  try {
    const client = getClient(cmd);
    const resolved = await resolveSpec(cmd, options, {
      allowFlagsOnly: true,
      skipIdNameValidation: true,
    });
    if (resolved === null) return;
    const spec = await pushSkillPaths(cmd, client, resolved, options, agentId);
    delete spec.id;

    // Require at least one editable field client-side: an empty update would
    // just re-read and re-report the current version.
    const editable = MANIFEST_KEYS_EDITABLE.filter((k) => spec[k] !== undefined);
    if (editable.length === 0) {
      writeError(
        "Provide at least one field to update (--name, --model, --instructions, --description, --toolsets, --ibmi-tools, --skills, --knowledge, --learning, --db, --stage, --options).",
      );
      process.exitCode = 1;
      return;
    }

    if (isDryRun(cmd)) {
      const compiled = await compileManifest(client, { ...spec, id: agentId });
      emitDryRunPlan({
        action: "agents.update",
        target: agentId,
        payload: compiled as unknown as Record<string, unknown>,
      });
      return;
    }
    try {
      reportApply(cmd, await updateComponent(client, agentId, spec));
    } catch (err) {
      if (err instanceof APIError && err.status === 404) {
        writeError(
          `Agent '${agentId}' not found. Run \`ixora agents list\` to see available IDs.`,
        );
        process.exitCode = 1;
        return;
      }
      throw err;
    }
  } catch (err) {
    handleManifestError(err, cmd, {
      resource: "Agent",
      identifier: agentId,
      listCommand: "ixora agents list",
    });
  }
});

agentsCommand
  .command("set-model")
  .argument("<agent_id>", "Agent ID")
  .argument(
    "[model]",
    "Model in provider:model-id form (interactive picker when omitted)",
  )
  .description("Switch a live agent's model (applies until restart)")
  .action(async (agentId: string, model: string | undefined, _options, cmd) => {
    try {
      const client = getClient(cmd);
      const chosen = await resolveModelChoice(client, model);
      if (chosen === null) return;

      try {
        const response = await client.request<SetModelResponse>(
          "PATCH",
          `/agents/${encodeURIComponent(agentId)}/model`,
          {
            // Raw object — the SDK's request() stringifies the body itself
            // (passing a string double-encodes → server 422; see evals.ts).
            body: { model: chosen } as unknown as BodyInit,
            headers: { "Content-Type": "application/json" },
          },
        );
        reportMutation(
          cmd,
          response as unknown as Record<string, unknown>,
          `Agent '${agentId}' model set to ${chosen} (until restart; persist defaults with \`ixora stack models set\`)`,
        );
      } catch (err) {
        if (err instanceof APIError && err.status === 404) {
          writeError(
            `Agent '${agentId}' not found among code-defined agents. Run \`ixora agents list\` for IDs; for builder-created agents use \`ixora agents update ${agentId} --model <model>\`.`,
          );
          process.exitCode = 1;
          return;
        }
        throw err;
      }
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
  .command("delete")
  .argument("<agent_id>", "Agent ID to archive")
  .description(
    "Archive an agent (the id stays reserved; undo with `components restore`)",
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

      try {
        await client.agents.get(agentId);
      } catch (err) {
        if (err instanceof APIError && err.status === 404) {
          writeError(
            `Agent '${agentId}' not found. Run \`ixora agents list\` to see available IDs.`,
          );
          process.exitCode = 1;
          return;
        }
        throw err;
      }

      // The builder route archives (agno 3.0 component semantics): the id
      // stays reserved and `POST /components/{id}/restore` brings the agent
      // back; the schedules the archive disabled stay disabled until resumed.
      await client.request("DELETE", `/agents/${agentId}`);
      reportMutation(
        cmd,
        { agent_id: agentId, action: "archived" },
        `Agent ${agentId} archived (restore with \`ixora components restore ${agentId}\`).`,
      );
    } catch (err) {
      handleError(err, {
        resource: "Agent",
        identifier: agentId,
        listCommand: "ixora agents list",
        ...urlContext(cmd),
      });
    }
  });

// `agents skills ...` — platform skills: SKILL.md bundles uploaded to the
// stack's /skills store and referenced from a manifest's `skills:` list.
// (Top-level `ixora skills` is the coding-agent skill-bundle installer.)
const skillsSubCommand = new Command("skills").description(
  "Manage platform skills (SKILL.md bundles) agents can reference from a manifest",
);

skillsSubCommand
  .command("push")
  .argument("<dir>", "Skill folder: SKILL.md plus optional references/ and scripts/")
  .description("Upload a skill folder as the next version (no-op when unchanged)")
  .option("--dry-run", "List the files that would be uploaded without contacting the server")
  .action(async (dir: string, _options, cmd) => {
    try {
      const client = getClient(cmd);
      if (isDryRun(cmd)) {
        const { readSkillFolder } = await import("../lib/agent-skills.js");
        const bundle = readSkillFolder(dir);
        emitDryRunPlan({
          action: "agents.skills.push",
          target: bundle.name,
          payload: { name: bundle.name, files: Object.keys(bundle.files) },
        });
        return;
      }
      const result = await pushSkill(client, dir);
      reportMutation(cmd, result as unknown as Record<string, unknown>, skillPushLine(result));
      const stale = stalePinsWarning(result);
      if (stale) writeWarning(stale);
    } catch (err) {
      handleManifestError(err, cmd, { resource: "Skill", listCommand: "ixora agents skills list" });
    }
  });

skillsSubCommand
  .command("list")
  .description("List platform skills visible to you (latest version per name)")
  .action(async (_options, cmd) => {
    try {
      const client = getClient(cmd);
      const skills = await listSkills(client);
      outputList(
        cmd,
        skills.map((s) => ({
          name: s.name,
          version: s.version,
          owner: s.builtin ? "builtin" : (s.user_id ?? "shared"),
          description: s.description,
          scripts: s.scripts.length,
          references: s.references.length,
        })),
        {
          columns: ["NAME", "VERSION", "OWNER", "DESCRIPTION", "SCRIPTS", "REFERENCES"],
          keys: ["name", "version", "owner", "description", "scripts", "references"],
        },
      );
    } catch (err) {
      handleError(err, { ...urlContext(cmd) });
    }
  });

skillsSubCommand
  .command("get")
  .argument("<name>", "Skill name")
  .description("Show a skill (latest version unless --version) and its version list")
  .option("--version <n>", "A specific version", parsePositiveInt)
  .option("--files", "Include file contents")
  .action(async (name: string, options, cmd) => {
    try {
      const client = getClient(cmd);
      const skill = await getSkill(client, name, {
        version: options.version as number | undefined,
        files: Boolean(options.files),
      });
      if (getOutputFormat(cmd) === "json" || options.files) {
        printJson(skill);
        return;
      }
      outputDetail(
        cmd,
        {
          name: skill.name,
          version: skill.version,
          versions: skill.versions.join(", "),
          owner: skill.builtin ? "builtin" : (skill.user_id ?? "shared"),
          description: skill.description,
          references: skill.references.join(", ") || "(none)",
          scripts: skill.scripts.join(", ") || "(none)",
          content_hash: skill.content_hash,
        },
        {
          labels: ["Name", "Version", "Versions", "Owner", "Description", "References", "Scripts", "Hash"],
          keys: ["name", "version", "versions", "owner", "description", "references", "scripts", "content_hash"],
        },
      );
    } catch (err) {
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
  .argument("<name>", "Skill name")
  .description("Delete every version of a skill you own (refused while an agent references it)")
  .option("--dry-run", "Check the skill exists and print the plan without deleting")
  .action(async (name: string, _options, cmd) => {
    try {
      const client = getClient(cmd);
      if (isDryRun(cmd)) {
        await getSkill(client, name);
        emitDryRunPlan({ action: "agents.skills.delete", target: name });
        return;
      }
      await deleteSkill(client, name);
      reportMutation(cmd, { skill: name, action: "deleted" }, `Skill '${name}' deleted.`);
    } catch (err) {
      if (err instanceof APIError && err.status === 409) {
        writeError(err.message);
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

// `agents toolsets ...` — browse the curated IBM i toolset catalog used by
// `--toolsets` / the `toolsets:` manifest key. Always emits raw JSON.
const toolsetsSubCommand = new Command("toolsets").description(
  "Browse the curated IBM i toolset catalog (always outputs JSON)",
);

toolsetsSubCommand
  .command("list")
  .description("List all curated IBM i toolsets (always JSON)")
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
  .argument("<name>", "Toolset name")
  .description("Show a toolset's tools, descriptions, and parameters (always JSON)")
  .action(async (name: string, _options, cmd) => {
    try {
      const client = getClient(cmd);
      printJson(
        await client.request("GET", `/toolsets/${encodeURIComponent(name)}`),
      );
    } catch (err) {
      handleError(err, {
        resource: "Toolset",
        identifier: name,
        listCommand: "ixora agents toolsets list",
        ...urlContext(cmd),
      });
    }
  });

agentsCommand.addCommand(toolsetsSubCommand);

/**
 * Collector for repeatable `--ibmi-tools <path>` flags.
 */
function collectPaths(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/**
 * Read all of stdin to a string. Returns "" when stdin is a TTY (interactive).
 */
async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

const MANIFEST_KEYS_EDITABLE = [
  "name",
  "description",
  "model",
  "instructions",
  "tools",
  "skills",
  "knowledge",
  "learning",
  "db",
  "stage",
  "options",
  "metadata",
] as const;

function skillPushLine(result: PushSkillResult): string {
  const verb = result.action === "created" ? "Pushed" : "Unchanged";
  return `${verb} skill '${result.name}' version ${result.version}`;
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
  const pins = stale.map((ref) => `${ref.component_id} (v${ref.version})`).join(", ");
  return (
    `${stale.length} agent(s) still pin an older version of '${result.name}': ${pins}. ` +
    `Re-apply their manifests to move them to version ${result.version}.`
  );
}

/**
 * Push every `skills: [{path}]` entry (relative to the manifest, or cwd for
 * stdin/flags) and rewrite it to `{name, version}` before compiling. Pushes
 * are reported on stderr so JSON stdout stays clean.
 */
async function pushSkillPaths(
  cmd: Command,
  client: ReturnType<typeof getClient>,
  spec: AgentManifest,
  options: Record<string, unknown>,
  targetId: string = spec.id ?? slugify(String(spec.name ?? "")),
): Promise<AgentManifest> {
  const { spec: pushed, pushed: results } = await pushManifestSkillPaths(
    client,
    spec,
    manifestBaseDir(options.file as string | undefined),
  );
  for (const result of results) {
    if (getOutputFormat(cmd) !== "json") writeSuccess(skillPushLine(result));
    const stale = stalePinsWarning(result, targetId);
    if (stale) writeWarning(stale);
  }
  return pushed;
}

/**
 * `apply` needs a stable id to diff against: when the manifest has none, use
 * agno's own mint (a slug of the name) as an explicit id and say so, so the
 * next apply finds the same component. Pin `id:` in the file to silence it.
 */
function withApplyId(spec: AgentManifest): AgentManifest {
  if (typeof spec.id === "string" && spec.id.trim() !== "") return spec;
  const id = slugify(String(spec.name ?? ""));
  writeWarning(`No id in manifest for '${spec.name}'; using '${id}'. Pin \`id: ${id}\` in the file.`);
  return { ...spec, id };
}

/**
 * Resolve an AgentManifest from `-f`/stdin/flags, then overlay flag overrides
 * (flags win), resolve local file references, and validate client-side. On a
 * validation failure it writes the error, sets exit code 1, and returns null.
 */
async function resolveSpec(
  cmd: Command,
  options: Record<string, unknown>,
  opts: { allowFlagsOnly: boolean; skipIdNameValidation?: boolean },
): Promise<AgentManifest | null> {
  let spec: AgentManifest = {};

  const ibmiToolsPaths = (options.ibmiTools as string[] | undefined) ?? [];
  // Any manifest-defining flag present? If so, this is a flags-only (or
  // file+flag-override) invocation and we must NOT block on stdin — reading an
  // empty, inherited stdin in a non-TTY context (CI, scripts) would hang.
  const hasManifestFlags =
    options.name !== undefined ||
    options.id !== undefined ||
    options.model !== undefined ||
    options.instructions !== undefined ||
    options.description !== undefined ||
    options.toolsets !== undefined ||
    options.skills !== undefined ||
    options.db !== undefined ||
    options.knowledge !== undefined ||
    options.learning !== undefined ||
    options.stage !== undefined ||
    options.kind !== undefined ||
    options.options !== undefined ||
    ibmiToolsPaths.length > 0;

  const filePath = options.file as string | undefined;
  try {
    if (filePath && filePath !== "-") {
      spec = readManifestFile(filePath);
    } else if (filePath === "-" || (!filePath && !hasManifestFlags && !process.stdin.isTTY)) {
      // Explicit `-f -`, or implicit stdin only when no flags were given (a piped
      // manifest). Never read stdin in flags-only mode → no hang in automation.
      const raw = await readStdin();
      if (raw.trim()) spec = parseManifestYaml(raw, "stdin");
    } else if (!filePath && !hasManifestFlags && !opts.allowFlagsOnly) {
      throw new ManifestError(
        "Provide a manifest via -f <file>, stdin, or flags (--name, --model, ...).",
      );
    }

    // Overlay flag overrides (flags win over file fields).
    if (options.kind !== undefined) spec.kind = String(options.kind);
    if (options.id !== undefined) spec.id = String(options.id);
    if (options.name !== undefined) spec.name = String(options.name);
    if (options.description !== undefined) spec.description = String(options.description);
    if (options.model !== undefined) spec.model = String(options.model);
    if (options.instructions !== undefined) spec.instructions = String(options.instructions);
    if (options.db !== undefined) spec.db = String(options.db);
    if (options.knowledge !== undefined) spec.knowledge = String(options.knowledge);
    if (options.stage !== undefined) spec.stage = String(options.stage) as AgentManifest["stage"];
    if (options.learning !== undefined) spec.learning = parseLearningFlag(String(options.learning));
    if (options.toolsets !== undefined || ibmiToolsPaths.length > 0) {
      const tools = { ...(spec.tools ?? {}) };
      if (options.toolsets !== undefined) tools.toolsets = splitList(String(options.toolsets));
      if (ibmiToolsPaths.length > 0) {
        const merged = { ...(tools.ibmi ?? {}) };
        for (const path of ibmiToolsPaths) {
          for (const [name, def] of Object.entries(readIbmiToolsFile(path))) {
            merged[name] = def;
          }
        }
        tools.ibmi = merged;
      }
      spec.tools = tools;
    }
    if (options.skills !== undefined) spec.skills = splitList(String(options.skills));
    if (options.options !== undefined) {
      const parsed = parseOptionsFlag(String(options.options));
      if (parsed === null) return null;
      // Merge over any options from the file (flag keys win, file keys kept).
      spec.options = { ...(spec.options ?? {}), ...parsed };
    }

    spec = resolveManifestFiles(spec, manifestBaseDir(filePath));
    validateManifest(spec, { requireIdOrName: !opts.skipIdNameValidation });
  } catch (err) {
    if (err instanceof ManifestError) {
      writeError(err.message);
      process.exitCode = 1;
      return null;
    }
    throw err;
  }
  return spec;
}

function splitList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseLearningFlag(raw: string): boolean | string {
  const v = raw.trim().toLowerCase();
  if (v === "true" || v === "on" || v === "yes") return true;
  if (v === "false" || v === "off" || v === "no") return false;
  return raw.trim();
}

/**
 * Parse the `--options <json>` flag into a config object for agno Agent config
 * passthrough. Must be a JSON object. Returns null (after writing an error and
 * setting exit code 1) on invalid JSON or a non-object value.
 */
function parseOptionsFlag(raw: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    writeError("Invalid JSON for --options.");
    process.exitCode = 1;
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    writeError('--options must be a JSON object, e.g. \'{"markdown": true}\'.');
    process.exitCode = 1;
    return null;
  }
  return parsed as Record<string, unknown>;
}

/**
 * Collect `*.agent.yaml` manifests under a directory, sorted. Recurses into
 * subdirectories when `recursive` is set.
 */
function listAgentManifests(dir: string, recursive: boolean): string[] {
  const found: string[] = [];
  const walk = (current: string): void => {
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (recursive) walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".agent.yaml")) {
        found.push(full);
      }
    }
  };
  walk(dir);
  return found.sort();
}

function applyLine(result: ApplyResult): string {
  const verb =
    result.action === "created"
      ? "Created"
      : result.action === "updated"
        ? "Updated"
        : "Unchanged";
  const ver = result.version != null ? `, version=${result.version}` : "";
  const parts: string[] = [];
  if (result.resolved.ibmi_tools > 0) parts.push(`${result.resolved.ibmi_tools} IBM i tool(s)`);
  if (result.resolved.skills.length > 0) {
    parts.push(`skills: ${result.resolved.skills.map((s) => `${s.name}@${s.version}`).join(", ")}`);
  }
  const extra = parts.length > 0 ? ` (${parts.join("; ")})` : "";
  return `${verb} agent '${result.component_id}' (stage=${result.stage}${ver})${extra}`;
}

/**
 * Surface compile warnings (e.g. protected override keys the server ignored)
 * so the user isn't left thinking they took effect. stderr-only via
 * writeWarning, so JSON output stays clean.
 */
function warnCompile(result: ApplyResult): void {
  for (const warning of result.warnings) writeWarning(warning);
}

function reportApply(cmd: Command, result: ApplyResult): void {
  if (getOutputFormat(cmd) === "json") {
    printJson(result);
    return;
  }
  warnCompile(result);
  writeSuccess(applyLine(result));
}

/**
 * Manifest-flow error mapping: client-side manifest errors and guard
 * conflicts are user errors with their own wording; everything else goes to
 * the shared handler.
 */
function handleManifestError(
  err: unknown,
  cmd: Command,
  ctx: { resource: string; identifier?: string; listCommand: string },
): void {
  if (
    err instanceof ManifestError ||
    err instanceof ConflictError ||
    err instanceof AlreadyExistsError
  ) {
    writeError(err.message);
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
