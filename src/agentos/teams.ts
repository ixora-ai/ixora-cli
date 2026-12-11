import { parseNonNegativeInt, parsePositiveInt } from "../lib/agentos-options.js";
import { APIError } from "@ibm/agentos-sdk";
import type { AgentOSClient } from "@ibm/agentos-sdk";
import { Command } from "commander";
import { isPromptCancellation } from "../lib/agentos-admin.js";
import {
  getClient,
  getRunClient,
  instanceLabel,
  urlContext,
} from "../lib/agentos-client.js";
import {
  continueErrorContext,
  handleError,
  isNotFoundError,
  isTimeoutError,
  sanitizeServerMessage,
} from "../lib/agentos-errors.js";
import { canPick, needArgument, pickOne } from "../lib/agentos-pick.js";
import { emitDryRunPlan, isDryRun } from "../lib/dry-run.js";
import {
  getOutputFormat,
  outputDetail,
  outputList,
  printJson,
  reportMutation,
  writeError,
  writeWarning,
} from "../lib/agentos-output.js";
import { ManifestError } from "../lib/agent-manifest.js";
import { componentOwner } from "../lib/agent-runtime.js";
import {
  formatTeamReport,
  loadTeamManifest,
  memberNotes,
  memberTable,
  submitTeamBundle,
  TEAM_MODES,
  teamBundle,
  teamMembers,
  titleFromId,
  type TeamApplyResponse,
  type TeamBundle,
  type TeamManifest,
} from "../lib/team-manifest.js";
import {
  componentChoices,
  MODEL_REFUSALS,
  resolveModelChoice,
  type SetModelResponse,
} from "../lib/agentos-set-model.js";
import { requestResumeStream, resumeErrorContext } from "../lib/agentos-resume.js";
import {
  handleNonStreamRun,
  handleStreamRun,
  type StreamRunResult,
} from "../lib/agentos-stream.js";
import { pollBackgroundRun, startBackgroundRun } from "../lib/agentos-background.js";
import { writeBackgroundRun } from "../lib/agentos-background-runs.js";
import {
  buildConfirmRequirementsPayload,
  buildRejectRequirementsPayload,
  type ContinuePayload,
  hasPendingRequirement,
  isJsonArray,
  isRunStream,
  recordArray,
  sendContinue,
} from "../lib/agentos-continue.js";
import {
  cancelRun,
  emitBackgroundStart,
  emitQueuedContinue,
  pausedSummary,
  reportRunTimeout,
  runsAction,
  watchRun,
} from "../lib/agentos-runs-command.js";

export const teamsCommand = new Command("teams").description("Manage teams");

teamsCommand
  .command("list")
  .description("List all teams")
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
      const teams = await client.teams.list();

      const limit = opts.limit as number;
      const page = opts.page as number;
      const start = (page - 1) * limit;
      const paged = teams.slice(start, start + limit);
      const meta = {
        page,
        limit,
        total_pages: Math.ceil(teams.length / limit),
        total_count: teams.length,
      };

      await outputList(cmd, paged as unknown as Record<string, unknown>[], {
        columns: ["ID", "NAME", "MODE", "DESCRIPTION"],
        keys: ["id", "name", "mode", "description"],
        meta,
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

/** Member ids, nested teams' members included — the ids `set-model
 *  --member` accepts (agno derives them from the member name, so they can
 *  differ from the agent's own id). */
function memberIds(team: Record<string, unknown>): string[] {
  const members = Array.isArray(team.members)
    ? (team.members as Record<string, unknown>[])
    : [];
  return members.flatMap((m) => [
    ...(m.id ? [String(m.id)] : []),
    ...memberIds(m),
  ]);
}

teamsCommand
  .command("get")
  .argument("[team_id]", "Team ID; omit it to choose in a terminal")
  .description("Get team details")
  .action(async (teamId: string | undefined, _options, cmd) => {
    try {
      const client = getClient(cmd);
      teamId ??= await chooseTeam(cmd, client);
      const team = await client.teams.get(teamId);
      // A stored team's pins and owner; null for a code-defined team.
      const [pins, owner] = await Promise.all([
        teamMembers(client, teamId),
        componentOwner(client, teamId, "team"),
      ]);

      const format = getOutputFormat(cmd);
      if (format === "json") {
        outputDetail(
          cmd,
          { ...(team as Record<string, unknown>), owner, ...(pins ? { member_pins: pins } : {}) },
          { labels: [], keys: [] },
        );
        return;
      }

      const modelDisplay = team.model?.model ?? team.model?.name ?? "N/A";
      const rows: Array<[string, string, string]> = [
        ["ID", "id", team.id ?? ""],
        ["Name", "name", team.name ?? ""],
        ["Mode", "mode", team.mode ?? ""],
        ["Description", "description", team.description ?? ""],
        ...(owner ? [["Owner", "owner", owner] as [string, string, string]] : []),
        ["Model", "model", modelDisplay],
        ["Members", "members", memberIds(team as Record<string, unknown>).join(", ")],
      ];

      outputDetail(cmd, Object.fromEntries(rows.map(([, key, value]) => [key, value])), {
        labels: rows.map(([label]) => label),
        keys: rows.map(([, key]) => key),
      });
      if (pins && pins.length > 0) {
        process.stdout.write(`\n${[...memberTable(pins), ...memberNotes(teamId, pins)].join("\n")}\n`);
      }
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, {
        resource: "Team",
        identifier: teamId,
        listCommand: "ixora teams list",
        ...urlContext(cmd),
      });
    }
  });

teamsCommand
  .command("set-model")
  .argument("[team_id]", "Team ID; omit it to choose in a terminal")
  .argument(
    "[model]",
    "Model in provider:model-id form; omit it to choose in a terminal",
  )
  .option(
    "--member <member_id>",
    "Retarget a team member instead of the leader (member IDs: `ixora teams get <team>`)",
  )
  .description(
    "Switch a live team's (or member's) model (applies until restart)",
  )
  .action(
    async (
      teamArg: string | undefined,
      model: string | undefined,
      options: { member?: string },
      cmd,
    ) => {
      let teamId = teamArg ?? "";
      try {
        if (options.member !== undefined && !options.member.trim()) {
          writeError(
            "--member requires a non-empty member ID (an empty value would retarget the leader).",
          );
          process.exitCode = 1;
          return;
        }
        const client = getClient(cmd);
        teamId = teamArg ?? (await chooseCodeTeam(cmd, client));
        const chosen = await resolveModelChoice(cmd, client, model);
        if (chosen === null) return;

        const body: Record<string, string> = { model: chosen };
        if (options.member) body.member_id = options.member;

        try {
          const response = await client.request<SetModelResponse>(
            "PATCH",
            `/teams/${encodeURIComponent(teamId)}/model`,
            {
              // Raw object — the SDK's request() stringifies the body itself
              // (passing a string double-encodes → server 422; see evals.ts).
              body: body as unknown as BodyInit,
              headers: { "Content-Type": "application/json" },
            },
          );
          // Bare set-model targets the leader; --member targets a member.
          const target = options.member
            ? `Team '${teamId}' member '${options.member}'`
            : `Team '${teamId}'`;
          reportMutation(
            cmd,
            response as unknown as Record<string, unknown>,
            `${target} model set to ${chosen} (until restart; \`ixora models default\` changes the default model for good)`,
          );
        } catch (err) {
          if (err instanceof APIError && err.status === 404) {
            writeError(
              options.member
                ? `Team '${teamId}' or member '${options.member}' not found. Run \`ixora teams get ${teamId}\` to see member IDs.`
                : `Team '${teamId}' not found. Run \`ixora teams list\` to see available IDs.`,
            );
            process.exitCode = 1;
            return;
          }
          // A model outside the catalog, or one that cannot be built: the
          // server's message says which, and names `ixora models add`.
          if (err instanceof APIError && MODEL_REFUSALS.has(err.errorId ?? "")) {
            writeError(sanitizeServerMessage(err.message));
            process.exitCode = 1;
            return;
          }
          throw err;
        }
      } catch (err) {
        if (isPromptCancellation(err)) throw err;
        handleError(err, {
          resource: "Team",
          identifier: teamId,
          listCommand: "ixora teams list",
          ...urlContext(cmd),
        });
      }
    },
  );

teamsCommand
  .command("run")
  .argument("<team_id>", "Team ID")
  .argument("<message>", "Message to send to the team")
  .description("Run a team with a message")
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
    "Verify the team exists and emit the request payload as JSON without running",
  )
  .action(async (teamId: string, message: string, options, cmd) => {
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
        await client.teams.get(teamId);
        emitDryRunPlan({
          action: options.background ? "teams.run.background" : "teams.run",
          target: teamId,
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
        const start = await startBackgroundRun(client, "team", teamId, {
          message,
          sessionId: options.sessionId,
          userId: options.userId,
        });
        writeBackgroundRun({
          run_id: start.run_id,
          resource_type: "team",
          resource_id: teamId,
          session_id: start.session_id,
          status: start.status,
          prompt: message,
          started_at: new Date().toISOString(),
          bypass_confirmations: Boolean(options.bypassConfirmations),
        });
        emitBackgroundStart(
          "team",
          start,
          Boolean(options.bypassConfirmations),
        );
        return;
      }

      let result: StreamRunResult | undefined;
      if (options.stream) {
        const stream = await client.teams.runStream(teamId, {
          message,
          sessionId: options.sessionId,
          userId: options.userId,
        });
        result = await handleStreamRun(cmd, stream, "team", {
          resourceId: teamId,
        });
      } else if (options.bypassConfirmations) {
        runSent = true;
        const runResult = await getRunClient(cmd).teams.run(teamId, {
          message,
          sessionId: options.sessionId,
          userId: options.userId,
        });
        runSent = false;
        await handleNonStreamRun(
          cmd,
          { result: runResult },
          { resourceType: "team", resourceId: teamId },
        );
        result = pausedSummary(runResult as Record<string, unknown>);
      } else {
        runSent = true;
        const runClient = getRunClient(cmd);
        await handleNonStreamRun(
          cmd,
          () =>
            runClient.teams.run(teamId, {
              message,
              sessionId: options.sessionId,
              userId: options.userId,
            }),
          { resourceType: "team", resourceId: teamId },
        );
        runSent = false;
      }

      if (result?.paused && result.runId && options.bypassConfirmations) {
        // Its continue waits for the run, like the run request itself.
        await watchRun(
          getRunClient(cmd),
          cmd,
          "team",
          {
            resourceId: teamId,
            runId: result.runId,
            sessionId: result.sessionId ?? undefined,
          },
          { bypass: true, intervalMs: 3000 },
        );
      }
    } catch (err) {
      if (runSent && isTimeoutError(err)) {
        reportRunTimeout("team", teamId, options.sessionId);
        return;
      }
      handleError(err, {
        resource: "Team",
        identifier: teamId,
        listCommand: "ixora teams list",
        ...urlContext(cmd),
      });
    }
  });

teamsCommand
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
  .action(runsAction("team"));

teamsCommand
  .command("continue")
  .argument("<team_id>", "Team ID")
  .argument("<run_id>", "Run ID to continue")
  .argument(
    "[message]",
    "Follow-up message appended to the run before it resumes",
  )
  .description(
    "Continue a paused team run: resolve its pending requirements and/or add a follow-up message",
  )
  .option(
    "--confirm",
    "Approve every pending tool call: reads the paused run in its session (--session-id) and resends its requirements[] confirmed",
  )
  .option(
    "--reject [note]",
    "Reject every pending tool call, with an optional note: reads the paused run in its session (--session-id)",
  )
  .option(
    "--requirements <json>",
    "The paused run's requirements[] resent as issued, with tool_execution.confirmed (true/false) stamped on each pending entry",
  )
  .option("--stream", "Stream the response via SSE")
  .option("--session-id <id>", "Session ID (required with --confirm or --reject)")
  .option(
    "--user-id <id>",
    "User ID for the run; ignored on a signed-in instance, which always runs as your identity (honoured only without auth, e.g. IXORA_AUTH=none)",
  )
  .action(
    async (
      teamId: string,
      runId: string,
      message: string | undefined,
      options,
      cmd,
    ) => {
      // Set while the continue request waits for the run.
      let continueSent = false;
      try {
        let requirements = options.requirements as string | undefined;
        const decide = Boolean(options.confirm) || options.reject !== undefined;
        if ([options.confirm, options.reject !== undefined, requirements !== undefined].filter(Boolean).length > 1) {
          writeError("Pass one of --confirm, --reject and --requirements.");
          process.exitCode = 1;
          return;
        }
        if (message === undefined && requirements === undefined && !decide) {
          writeError(
            "Provide a follow-up message, --confirm, --reject or --requirements <json>. See `ixora teams continue --help`.",
          );
          process.exitCode = 1;
          return;
        }
        if (decide) {
          // agno reads a run only within its session, and the CLI keeps no
          // team pause on disk: the session id comes from the pause hint.
          if (!options.sessionId) {
            writeError(
              `--confirm and --reject read the paused run from the server, which needs its session. Pass it: ixora teams continue ${teamId} ${runId} ${options.confirm ? "--confirm" : "--reject"} --session-id <session_id>`,
            );
            process.exitCode = 1;
            return;
          }
          const run = await pollBackgroundRun(getClient(cmd), "team", teamId, runId, options.sessionId);
          const status = String(run.status ?? "UNKNOWN");
          const pending = recordArray(run, "requirements");
          if (status.toUpperCase() !== "PAUSED" || !hasPendingRequirement(pending)) {
            writeError(`Run ${runId} is not waiting for a tool confirmation (status ${status}).`);
            process.exitCode = 1;
            return;
          }
          requirements = options.confirm
            ? buildConfirmRequirementsPayload(pending)
            : buildRejectRequirementsPayload(
                pending,
                typeof options.reject === "string" ? options.reject : undefined,
              );
        }
        if (requirements !== undefined && !isJsonArray(requirements)) {
          writeError(
            "--requirements must be a JSON array: the paused run's requirements[] with tool_execution.confirmed stamped.",
          );
          process.exitCode = 1;
          return;
        }
        const payload: ContinuePayload = {
          kind: "team",
          ...(requirements !== undefined ? { requirements } : {}),
          ...(message !== undefined ? { input: message } : {}),
        };
        continueSent = true;
        const result = await sendContinue(getRunClient(cmd), teamId, runId, payload, {
          sessionId: options.sessionId,
          userId: options.userId,
          stream: Boolean(options.stream),
        });
        continueSent = false;
        if (isRunStream(result)) {
          await handleStreamRun(cmd, result, "team", {
            resourceId: teamId,
          });
        } else if (
          !emitQueuedContinue(cmd, "team", teamId, runId, result, {
            sessionId: options.sessionId,
            resolved: requirements,
          })
        ) {
          await handleNonStreamRun(
            cmd,
            { result },
            { resourceType: "team", resourceId: teamId },
          );
        }
      } catch (err) {
        if (continueSent && isTimeoutError(err)) {
          reportRunTimeout("team", teamId, options.sessionId);
          return;
        }
        handleError(err, {
          ...continueErrorContext(err, "Team", teamId, "ixora teams list", runId),
          ...urlContext(cmd),
        });
      }
    },
  );

teamsCommand
  .command("resume")
  .argument("<team_id>", "Team ID")
  .argument("<run_id>", "Run ID whose SSE stream you want to reconnect to")
  .description(
    "Resume an SSE stream for a team run after disconnection (replays missed events)",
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
  .action(async (teamId: string, runId: string, options, cmd) => {
    try {
      const client = getClient(cmd);
      const stream = await requestResumeStream(client, "team", teamId, runId, {
        lastEventIndex: options.lastEventIndex,
        sessionId: options.sessionId,
      });
      await handleStreamRun(cmd, stream, "team", { resourceId: teamId });
    } catch (err) {
      handleError(err, {
        ...resumeErrorContext(err, "team", teamId, runId),
        ...urlContext(cmd),
      });
    }
  });

teamsCommand
  .command("cancel")
  .argument("<team_id>", "Team ID")
  .argument("<run_id>", "Run ID to cancel")
  .description("Cancel an in-progress team run")
  .option(
    "--session-id <id>",
    "Session ID of the run — needed to verify a run not started via this CLI",
  )
  .option(
    "--dry-run",
    "Verify the team exists and emit the plan as JSON without cancelling",
  )
  .action(
    async (
      teamId: string,
      runId: string,
      options: { sessionId?: string },
      cmd,
    ) => {
      try {
        const client = getClient(cmd);
        if (isDryRun(cmd)) {
          await client.teams.get(teamId);
          emitDryRunPlan({
            action: "teams.cancel",
            target: teamId,
            payload: { run_id: runId },
          });
          return;
        }
        await cancelRun(client, cmd, "team", teamId, runId, options.sessionId);
      } catch (err) {
        handleError(err, {
          resource: "Team",
          identifier: teamId,
          listCommand: "ixora teams list",
          ...urlContext(cmd),
        });
      }
    },
  );

interface CompactResult extends Record<string, unknown> {
  status: string;
  message: string;
  compacted: boolean;
}

teamsCommand
  .command("compact")
  .argument("<team_id>", "Team ID")
  .argument("<session_id>", "Session ID")
  .description("Fold the older history of the team leader's conversation in a session into a summary now")
  .action(async (teamId: string, sessionId: string, _options, cmd) => {
    try {
      // No SDK method yet: agno 3.3 added the route.
      const result = await getClient(cmd).request<CompactResult>(
        "POST",
        `/teams/${encodeURIComponent(teamId)}/sessions/${encodeURIComponent(sessionId)}/compact`,
      );
      if (result.compacted) {
        reportMutation(cmd, result, `Session ${sessionId} of team ${teamId}: ${result.message}`);
        return;
      }
      // A decline is a 200 with compacted false: show the server's reason, and exit 1.
      if (getOutputFormat(cmd) !== "table") printJson(result);
      writeError(`Session ${sessionId} was not compacted (${result.status}): ${result.message}`);
      process.exitCode = 1;
    } catch (err) {
      const detail = err instanceof Error ? sanitizeServerMessage(err.message).trim() : "";
      // A bare "Not Found" is FastAPI's answer for a route the server lacks.
      if (isNotFoundError(err) && detail === "Not Found") {
        writeError(`${instanceLabel(cmd)} cannot compact a team session: its AgentOS needs agno 3.3 or later.`);
        process.exitCode = 1;
        return;
      }
      const session = isNotFoundError(err) && detail === "Session not found";
      handleError(err, {
        resource: session ? "Session" : "Team",
        identifier: session ? sessionId : teamId,
        listCommand: session ? "ixora sessions list --type team" : "ixora teams list",
        ...urlContext(cmd),
      });
    }
  });

// ---------------------------------------------------------------------------
// Team manifests (ixora/v3, kind: Team): apply, diff, create, delete
// ---------------------------------------------------------------------------

teamsCommand
  .command("apply")
  .argument("<manifest>", "Team manifest file, or a folder holding team.yaml")
  .description(
    "Apply a team manifest: a new team version when the definition changed or a member has a newer version",
  )
  .option("--dry-run", "Show what apply would change without writing (same as `teams diff`)")
  .option(
    "--expect-version <n>",
    "Stop if the team's current version is not N (another apply landed first)",
    parsePositiveInt,
  )
  .action(async (manifest: string, options: { expectVersion?: number }, cmd) => {
    await teamManifestAction(cmd, manifest, isDryRun(cmd) ? "diff" : "apply", options.expectVersion);
  });

teamsCommand
  .command("diff")
  .argument("<manifest>", "Team manifest file, or a folder holding team.yaml")
  .description("Show what `teams apply` would change on the instance, and each member's pin (writes nothing)")
  .action(async (manifest: string, _options, cmd) => {
    await teamManifestAction(cmd, manifest, "diff");
  });

function collectMember(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

teamsCommand
  .command("create")
  .argument("<team_id>", "Id of the new team")
  .description(
    "Create a team of applied agents from flags, with no manifest file (create only: change it later with `teams apply`)",
  )
  .requiredOption("--member <agent_id>", "An applied ixora/v3 agent the leader delegates to (repeatable)", collectMember)
  .option("--name <name>", "Display name (default: from the id, e.g. shop-team → Shop Team)")
  .option("--description <text>", "What the team is for")
  .option("--instructions <text>", "The leader's instructions")
  .option("--model <provider:model-id>", "The leader's model, used while the instance catalog holds it")
  .option("--mode <mode>", `How the leader works with its members: ${TEAM_MODES.join(", ")}`)
  .option("--dry-run", "Show what create would do without writing")
  .action(
    async (
      teamId: string,
      options: {
        member: string[];
        name?: string;
        description?: string;
        instructions?: string;
        model?: string;
        mode?: string;
      },
      cmd,
    ) => {
      try {
        if (options.mode !== undefined && !(TEAM_MODES as readonly string[]).includes(options.mode)) {
          throw new ManifestError(`--mode must be one of ${TEAM_MODES.join(", ")}, not '${options.mode}'.`);
        }
        const manifest: TeamManifest = {
          apiVersion: "ixora/v3",
          kind: "Team",
          id: teamId,
          name: options.name ?? titleFromId(teamId),
          ...(options.description !== undefined ? { description: options.description } : {}),
          ...(options.instructions !== undefined ? { instructions: options.instructions } : {}),
          ...(options.model !== undefined ? { model: options.model } : {}),
          ...(options.mode !== undefined ? { mode: options.mode as TeamManifest["mode"] } : {}),
          members: options.member,
        };
        // expected_version 0: the server refuses the request when the team
        // exists, so create never changes a team, even one created meanwhile.
        const bundle: TeamBundle = {
          manifest,
          files: {},
          source: { ref: null, commit: null, dirty: false },
          expected_version: 0,
        };
        const mode = isDryRun(cmd) ? "diff" : "apply";
        reportTeamResult(cmd, await submitTeamBundle(getClient(cmd), bundle, mode), mode);
      } catch (err) {
        if (err instanceof APIError && err.errorId === "version_conflict") {
          // The server's sentence names expected_version; the version is only in it.
          const version = /at version (\d+)/.exec(err.message)?.[1];
          writeError(
            `Team '${teamId}' exists${version ? ` at version ${version}` : ""}. \`teams create\` only creates a team: change it by applying its manifest with \`ixora teams apply <manifest>\`.`,
          );
          process.exitCode = 1;
          return;
        }
        handleTeamManifestError(err, cmd, teamId);
      }
    },
  );

teamsCommand
  .command("delete")
  .argument("<team_id>", "Id of a stored team to archive")
  .description(
    "Archive a stored team (its id stays taken; undo with `components restore`). Its member agents are unchanged",
  )
  .option("--dry-run", "Verify the team exists and emit the plan as JSON")
  .action(async (teamId: string, _options, cmd) => {
    try {
      const client = getClient(cmd);
      // Only a stored team: never an agent or workflow by mistake, and a
      // code-defined team has no component to archive.
      let type: string | null | undefined;
      try {
        type = (await client.components.get(teamId)).component_type;
      } catch (err) {
        if (!isNotFoundError(err)) throw err;
        writeError(
          `Stored team '${teamId}' not found. \`teams delete\` archives a team stored on the instance; a code-defined team cannot be deleted. Run \`ixora teams list\` to see team IDs.`,
        );
        process.exitCode = 1;
        return;
      }
      if (type !== "team") {
        writeError(
          `'${teamId}' is a${type === "agent" ? "n" : ""} ${type ?? "component"}, not a team. Archive an agent with \`ixora agents delete ${teamId}\`.`,
        );
        process.exitCode = 1;
        return;
      }
      if (isDryRun(cmd)) {
        emitDryRunPlan({ action: "teams.delete", target: teamId });
        return;
      }
      await client.components.delete(teamId);
      reportMutation(
        cmd,
        { team_id: teamId, action: "archived" },
        `Team ${teamId} archived (restore with \`ixora components restore ${teamId}\`). Its id stays taken, and its members are unchanged.`,
      );
    } catch (err) {
      handleError(err, {
        resource: "Team",
        identifier: teamId,
        listCommand: "ixora teams list",
        ...urlContext(cmd),
      });
    }
  });

/** `teams apply` / `diff`: load the manifest and its instructions file, then let the server compile, pin and (apply) write. */
async function teamManifestAction(
  cmd: Command,
  pathArg: string,
  mode: "apply" | "diff",
  expectVersion?: number,
): Promise<void> {
  let teamId: string | undefined;
  try {
    const loaded = loadTeamManifest(pathArg);
    teamId = typeof loaded.manifest.id === "string" ? loaded.manifest.id : undefined;
    const client = getClient(cmd);
    reportTeamResult(cmd, await submitTeamBundle(client, teamBundle(loaded, expectVersion), mode), mode);
  } catch (err) {
    handleTeamManifestError(err, cmd, teamId);
  }
}

/** JSON in a pipe; else the report on stdout and the server's warnings on stderr. */
function reportTeamResult(cmd: Command, result: TeamApplyResponse, mode: "apply" | "diff"): void {
  if (getOutputFormat(cmd) !== "table") {
    printJson(result);
    return;
  }
  const lines = formatTeamReport(result, { mode, instance: instanceLabel(cmd) });
  if (mode === "apply" && result.action === "created") {
    lines.push(`Run it: ixora teams run ${result.team_id} '<message>'`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);
  for (const warning of result.warnings) writeWarning(warning);
}

/**
 * A manifest the CLI cannot read, a manifest the server refuses
 * (`manifest_invalid`) and a 409 (an id another component holds, an archived
 * team, an apply that landed first) print the sentence as is. An archived
 * team's sentence names agno's route, so it gets the command that restores it.
 */
function handleTeamManifestError(err: unknown, cmd: Command, teamId?: string): void {
  if (
    err instanceof ManifestError ||
    (err instanceof APIError && (err.status === 409 || err.errorId === "manifest_invalid"))
  ) {
    const message = err instanceof APIError ? sanitizeServerMessage(err.message) : err.message;
    const hint =
      err instanceof APIError && err.errorId === "team_archived" && teamId
        ? `\n  ixora components restore ${teamId}`
        : "";
    writeError(`${message}${hint}`);
    process.exitCode = 1;
    return;
  }
  handleError(err, {
    resource: "Team",
    identifier: teamId,
    listCommand: "ixora teams list",
    ...urlContext(cmd),
  });
}

/**
 * `set-model` with no team_id: choose among the teams served from code. A
 * stored team (`is_component`) takes its model from its manifest, and the
 * route refuses it with 409 definition_managed.
 */
async function chooseCodeTeam(cmd: Command, client: AgentOSClient): Promise<string> {
  if (!canPick(cmd)) throw needArgument("a team ID", "ixora teams list");
  const teams = (await client.teams.list()) as Array<{ id?: string | null; name?: string | null; is_component?: boolean }>;
  return pickOne("Team", componentChoices(teams.filter((t) => t.is_component !== true)), {
    empty: `No team on ${instanceLabel(cmd)} takes a model from set-model. A manifest team's model is set with model: in its manifest and ixora teams apply.`,
  });
}

/** `get` with no team_id: choose in a terminal with table output; otherwise it is required. */
async function chooseTeam(cmd: Command, client: AgentOSClient): Promise<string> {
  if (!canPick(cmd)) throw needArgument("a team ID", "ixora teams list");
  return pickOne("Team", componentChoices(await client.teams.list()), {
    empty: `No teams on ${instanceLabel(cmd)}. Create one first: ixora teams apply <manifest>`,
  });
}
