import type { AgentOSClient } from "@ibm/agentos-sdk";
import chalk from "chalk";
import type { Command } from "commander";
import { urlContext } from "./agentos-client.js";
import { getClient } from "./agentos-client.js";
import {
  type BackgroundRunStart,
  PATH_PREFIX,
  buildConfirmPayload,
  exitCodeForStatus,
  isFinishedStatus,
  issueCancel,
  pollBackgroundRun,
  waitingOn,
} from "./agentos-background.js";
import {
  type BackgroundRunState,
  awaitsQueuedContinue,
  listBackgroundRuns,
  markContinued,
  readBackgroundRun,
  trackBackgroundRun,
  updateBackgroundRunStatus,
} from "./agentos-background-runs.js";
import {
  type ContinuePayload,
  buildConfirmRequirementsPayload,
  buildConfirmStepRequirementsPayload,
  isContinueInFlight,
  recordArray,
  retryAfterMs,
  sendContinue,
} from "./agentos-continue.js";
import { CLI_NAME } from "./constants.js";
import { handleError, isNotFoundError, isTimeoutError } from "./agentos-errors.js";
import {
  getOutputFormat,
  outputList,
  printJson,
  writeError,
  writeSuccess,
} from "./agentos-output.js";
import {
  EXIT_CODE_PAUSED,
  type ResourceType,
  type StreamRunResult,
  extractPendingTools,
  projectCompact,
  surfacePausedRun,
} from "./agentos-stream.js";

// Shared implementation of the `<resource> runs` command (list / poll /
// watch) plus the auto-confirm watch loop and the start-output helper.
// Wired into agents/teams/workflows via `runsAction(kind)`.

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A run request that timed out on the client: the server does not cancel the
 * run when the client goes away, so say where to find it instead of the
 * generic `API error (0)`. Exit 1.
 */
export function reportRunTimeout(kind: ResourceType, id: string, sessionId?: string): void {
  const find = sessionId
    ? `\`${CLI_NAME} sessions runs ${sessionId}\``
    : `\`${CLI_NAME} sessions list --type ${kind} --component-id ${id}\`, then \`${CLI_NAME} sessions runs <session_id>\``;
  writeError(
    `Timed out waiting for the run to finish; it may still be running on the server. Check it with ${find}. ` +
      `To wait longer, pass a larger --timeout <seconds>, or re-run with --stream or --background.`,
  );
  process.exitCode = 1;
}

function resourceLabel(kind: ResourceType): string {
  return kind.charAt(0).toUpperCase() + kind.slice(1);
}

/** Human-readable age from an ISO timestamp ("12m", "3h", "2d"). */
function ageString(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "?";
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min}m`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.round(hr / 24)}d`;
}

/**
 * The auto-approve continue payload for a polled PAUSED run, built from the
 * field each route reads (see agentos-continue.ts), plus a one-line audit
 * summary. Null when nothing can be auto-approved — no pending confirmation
 * (or, for workflows, a pause that needs a human answer).
 */
function autoApproval(
  kind: ResourceType,
  run: Record<string, unknown>,
): { payload: ContinuePayload; summary: string } | null {
  if (kind === "workflow") {
    const steps = recordArray(run, "step_requirements");
    const stepRequirements = buildConfirmStepRequirementsPayload(steps);
    if (!stepRequirements) return null;
    const active = steps[steps.length - 1];
    return {
      payload: { kind: "workflow", stepRequirements },
      summary: `auto-approved step '${String(active?.step_name ?? active?.step_id)}'`,
    };
  }
  const tools = extractPendingTools(run);
  if (tools.length === 0) return null;
  const summary = `auto-confirmed ${tools.length} tool(s): ${tools
    .map((t) => t.tool_name)
    .join(", ")}`;
  if (kind === "agent") {
    return {
      payload: {
        kind: "agent",
        tools: buildConfirmPayload(
          tools as unknown as Array<Record<string, unknown>>,
        ),
      },
      summary,
    };
  }
  // Team: the route binds decisions to the stored requirements by id, so the
  // run's own requirements[] entries are resent — never a rebuilt tools list.
  const requirements = recordArray(run, "requirements");
  if (requirements.length === 0) return null;
  return {
    payload: {
      kind: "team",
      requirements: buildConfirmRequirementsPayload(requirements),
    },
    summary,
  };
}

/**
 * Summarize a non-streaming run result into the paused-or-not shape, so a
 * foreground `--bypass-confirmations` run can decide whether to drive.
 */
export function pausedSummary(
  obj: Record<string, unknown> | null | undefined,
): StreamRunResult {
  const status =
    typeof obj?.status === "string" ? obj.status.toLowerCase() : "";
  return {
    paused: obj?.is_paused === true || status === "paused",
    runId: (obj?.run_id as string | undefined) ?? null,
    sessionId: (obj?.session_id as string | undefined) ?? null,
  };
}

/** Print a polled run per the active output format. Data → stdout. */
function emitRunResult(cmd: Command, run: Record<string, unknown>): void {
  const format = getOutputFormat(cmd);
  if (format === "json") {
    printJson(run);
    return;
  }
  if (format === "compact") {
    printJson(projectCompact(run, extractPendingTools(run)));
    return;
  }
  process.stdout.write(`status: ${String(run.status ?? "unknown")}\n`);
  const blocker = waitingOn(run);
  if (blocker) process.stdout.write(`waiting on run: ${blocker}\n`);
  const content = run.content;
  if (content != null && content !== "") {
    process.stdout.write(
      `${typeof content === "string" ? content : JSON.stringify(content, null, 2)}\n`,
    );
  }
}

/**
 * Print the `{run_id,...}` metadata of a freshly dispatched background run
 * (stdout) plus next-step hints (stderr).
 */
export function emitBackgroundStart(
  kind: ResourceType,
  start: BackgroundRunStart,
  bypass: boolean,
): void {
  printJson({
    run_id: start.run_id,
    session_id: start.session_id,
    status: start.status,
  });
  const plural = PATH_PREFIX[kind];
  process.stderr.write(chalk.dim("\nRun started in background.\n"));
  process.stderr.write(
    chalk.dim(`  Poll:   ixora ${plural} runs ${start.run_id}\n`),
  );
  if (bypass) {
    process.stderr.write(
      chalk.dim("  Drive to completion (auto-confirming tools):\n"),
    );
    process.stderr.write(
      chalk.dim(
        `    nohup ixora ${plural} runs ${start.run_id} --watch > ${start.run_id}.log 2>&1 &\n`,
      ),
    );
  } else {
    process.stderr.write(
      chalk.dim(`  Watch:  ixora ${plural} runs ${start.run_id} --watch\n`),
    );
  }
}

/**
 * Report a continue that went through the durable queue. Its answer is the
 * `202` `{run_id, session_id, status: "PENDING"}`, not the run's result, so
 * the run is indexed in the background-run cache (a Routine run, or one whose
 * paused-run cache the continue just cleared, has no entry), its status is
 * printed, and the poll command is named. Returns false, printing nothing,
 * for any other continue answer.
 */
export function emitQueuedContinue(
  cmd: Command,
  kind: ResourceType,
  resourceId: string,
  runId: string,
  result: unknown,
  ctx: { sessionId?: string; prompt?: string; resolved?: string },
): boolean {
  const body = result as Record<string, unknown> | null;
  if (typeof body?.status !== "string" || body.status.toUpperCase() !== "PENDING") {
    return false;
  }
  const sessionId =
    typeof body.session_id === "string" ? body.session_id : (ctx.sessionId ?? null);
  trackBackgroundRun(kind, resourceId, runId, sessionId, body.status, ctx.prompt ?? "");
  if (ctx.resolved !== undefined) markContinued(runId, toolCallIds(ctx.resolved));
  const format = getOutputFormat(cmd);
  if (format === "json") printJson(body);
  else if (format === "compact") printJson(projectCompact(body, []));
  else process.stdout.write(`status: ${body.status}\n`);
  process.stderr.write(
    chalk.dim(`  Poll:   ixora ${PATH_PREFIX[kind]} runs ${runId}\n`),
  );
  return true;
}

/**
 * The tool call ids in a continue's `tools` (agents) or `requirements`
 * (teams) JSON array; none when it does not parse.
 */
function toolCallIds(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((entry) => {
        const item = entry as { tool_call_id?: unknown; tool_execution?: { tool_call_id?: unknown } };
        return item?.tool_call_id ?? item?.tool_execution?.tool_call_id;
      })
      .filter((id): id is string => typeof id === "string");
  } catch {
    return [];
  }
}

/** The tool call ids a PAUSED run still waits on. */
function pendingIds(run: Record<string, unknown>): string[] {
  return extractPendingTools(run)
    .map((tool) => tool.tool_call_id)
    .filter((id): id is string => typeof id === "string");
}

/**
 * Poll a run until it reaches a terminal status. With `bypass`, auto-approves
 * every pause and continues; without it, stops at the first pause (exit 4).
 * Used by `runs --watch` and by foreground `run --bypass-confirmations`.
 */
export async function watchRun(
  client: AgentOSClient,
  cmd: Command,
  kind: ResourceType,
  ctx: { resourceId: string; runId: string; sessionId?: string; prompt?: string },
  opts: { bypass: boolean; intervalMs: number },
): Promise<void> {
  const { resourceId, runId } = ctx;
  let sessionId = ctx.sessionId;
  // The last approval sent. A continue that went through the durable queue
  // returns before the worker picks it up, so the run can still read PAUSED
  // on the same pending calls; those are already approved, not a new pause.
  let sentApproval: string | undefined;

  for (;;) {
    const run = await pollBackgroundRun(
      client,
      kind,
      resourceId,
      runId,
      sessionId,
    );
    const status = String(run.status ?? "UNKNOWN");
    const polledSession =
      typeof run.session_id === "string" ? run.session_id : undefined;
    if (polledSession) sessionId = polledSession;
    updateBackgroundRunStatus(runId, status, polledSession);

    if (isFinishedStatus(status)) {
      emitRunResult(cmd, run);
      process.exitCode = exitCodeForStatus(status);
      return;
    }

    if (status.toUpperCase() === "PAUSED") {
      const approval = opts.bypass ? autoApproval(kind, run) : null;
      if (approval && JSON.stringify(approval.payload) === sentApproval) {
        process.stderr.write(chalk.dim("[poll] status=PAUSED  (approval queued)\n"));
        await sleep(opts.intervalMs);
        continue;
      }
      if (approval) {
        process.stderr.write(
          chalk.dim(`[poll] status=PAUSED  ->  ${approval.summary}\n`),
        );
        try {
          await sendContinue(client, resourceId, runId, approval.payload, {
            sessionId,
            stream: false,
          });
        } catch (err) {
          // An inline continue waits for the run; when that wait runs out,
          // the run may still be going on the server.
          if (isTimeoutError(err)) {
            reportRunTimeout(kind, resourceId, sessionId);
            return;
          }
          // The queue is still settling the previous leg: the row reads
          // PAUSED while its ticket runs. Poll again and approve then, after
          // the wait the server asks for.
          if (!isContinueInFlight(err)) throw err;
          const waitMs = retryAfterMs(err) ?? opts.intervalMs;
          process.stderr.write(
            chalk.dim(`[poll] run is settling; retrying in ${waitMs / 1000}s\n`),
          );
          await sleep(waitMs);
          continue;
        }
        sentApproval = JSON.stringify(approval.payload);
        continue;
      }
      if (awaitsQueuedContinue(runId, pendingIds(run))) {
        process.stderr.write(chalk.dim("[poll] status=PAUSED  (continuation queued)\n"));
        await sleep(opts.intervalMs);
        continue;
      }
      surfacePausedRun(kind, resourceId, runId, sessionId ?? null, run, ctx.prompt);
      emitRunResult(cmd, run);
      process.exitCode = EXIT_CODE_PAUSED;
      return;
    }

    // RUNNING / PENDING
    const blocker = waitingOn(run);
    process.stderr.write(
      chalk.dim(
        `[poll] status=${status}${blocker ? `  (waiting on run ${blocker})` : ""}\n`,
      ),
    );
    await sleep(opts.intervalMs);
  }
}

/**
 * The cached runs of `kind`, each unfinished one re-read from the server so
 * the list shows its current status (and the cache keeps it). A run the
 * server does not answer for, such as one from another instance, keeps its
 * cached status.
 */
async function refreshUnfinished(
  cmd: Command,
  kind: ResourceType,
  cached: BackgroundRunState[],
): Promise<BackgroundRunState[]> {
  const runs = cached.filter((r) => r.resource_type === kind);
  const stale = runs.filter((r) => !isFinishedStatus(r.status));
  if (stale.length === 0) return runs;
  let client: AgentOSClient;
  try {
    client = getClient(cmd);
  } catch {
    return runs; // no instance to ask: the cached statuses stand
  }
  await Promise.all(
    stale.map(async (r) => {
      try {
        const run = await pollBackgroundRun(client, kind, r.resource_id, r.run_id, r.session_id);
        if (typeof run.status !== "string") return;
        r.status = run.status;
        updateBackgroundRunStatus(r.run_id, run.status);
      } catch {
        // Keep the cached status.
      }
    }),
  );
  return runs;
}

/**
 * Build the `<resource> runs [run_id]` command action for the given kind.
 * No arg → list cached background runs; with arg → poll (or `--watch`).
 */
export function runsAction(
  kind: ResourceType,
): (
  runId: string | undefined,
  options: Record<string, unknown>,
  cmd: Command,
) => Promise<void> {
  return async (runId, options, cmd) => {
    try {
      // List mode
      if (!runId) {
        const statusFilter =
          typeof options.status === "string"
            ? options.status.toUpperCase()
            : undefined;
        const runs = (await refreshUnfinished(cmd, kind, listBackgroundRuns()))
          .filter(
            (r) => !statusFilter || r.status.toUpperCase() === statusFilter,
          );
        await outputList(
          cmd,
          runs.map((r) => ({
            run_id: r.run_id,
            resource_id: r.resource_id,
            status: r.status,
            age: ageString(r.started_at),
            prompt: r.prompt,
          })),
          {
            columns: ["RUN ID", "RESOURCE", "STATUS", "AGE", "PROMPT"],
            keys: ["run_id", "resource_id", "status", "age", "prompt"],
            meta: {
              page: 1,
              limit: runs.length,
              total_pages: 1,
              total_count: runs.length,
            },
          },
        );
        return;
      }

      // Poll / watch mode
      const watch = Boolean(options.watch);

      const cached = readBackgroundRun(runId);
      if (!cached) {
        writeError(
          `No cached background run for ${runId}. It may have expired (7-day cache) or been started elsewhere, such as by a Company Task or Ixora Assistant.${kind === "agent" ? ` To approve or reject its pause: ixora agents continue <agent_id> ${runId} --confirm|--reject --session-id <session_id>` : ""}`,
        );
        process.exitCode = 1;
        return;
      }
      if (cached.resource_type !== kind) {
        writeError(
          `Run ${runId} is a ${cached.resource_type} run — use \`ixora ${PATH_PREFIX[cached.resource_type]} runs ${runId}\`.`,
        );
        process.exitCode = 1;
        return;
      }

      const client = getClient(cmd);
      const sessionId =
        (typeof options.sessionId === "string"
          ? options.sessionId
          : undefined) ??
        cached.session_id ??
        undefined;
      // --bypass-confirmations is a creation-time flag on `run`; `runs --watch`
      // honors the intent recorded on the run but cannot set it.
      const bypass = cached.bypass_confirmations;
      const intervalMs = Math.max(1, Number(options.interval) || 3) * 1000;

      if (watch) {
        await watchRun(
          client,
          cmd,
          kind,
          {
            resourceId: cached.resource_id,
            runId,
            sessionId,
            prompt: cached.prompt,
          },
          { bypass, intervalMs },
        );
        return;
      }

      // Single poll
      const run = await pollBackgroundRun(
        client,
        kind,
        cached.resource_id,
        runId,
        sessionId,
      );
      const status = String(run.status ?? "UNKNOWN");
      updateBackgroundRunStatus(
        runId,
        status,
        typeof run.session_id === "string" ? run.session_id : undefined,
      );
      if (status.toUpperCase() === "PAUSED" && awaitsQueuedContinue(runId, pendingIds(run))) {
        // The calls are already resolved: the continuation waits for the
        // worker. Not a pause to act on.
        process.stderr.write(
          chalk.dim(
            `The continue is queued; the run reads PAUSED until the worker picks it up. Poll again, or watch it: ixora ${PATH_PREFIX[kind]} runs ${runId} --watch\n`,
          ),
        );
        emitRunResult(cmd, run);
        return;
      }
      if (status.toUpperCase() === "PAUSED") {
        surfacePausedRun(
          kind,
          cached.resource_id,
          runId,
          (typeof run.session_id === "string" ? run.session_id : null) ??
            sessionId ??
            null,
          run,
          cached.prompt,
        );
      }
      emitRunResult(cmd, run);
      process.exitCode = exitCodeForStatus(status);
    } catch (err) {
      handleError(err, {
        resource: resourceLabel(kind),
        identifier: runId,
        listCommand: `ixora ${PATH_PREFIX[kind]} list`,
        ...urlContext(cmd),
      });
    }
  };
}

/**
 * Cancel a run, but only after confirming it exists and is still cancellable.
 *
 * The AgentOS cancel endpoint records a cancellation *intent* and returns HTTP
 * 200 unconditionally — even for a run_id that never existed — so the status
 * code carries no success signal (issue #69). We first GET the run to verify
 * it, which needs its session_id: taken from `--session-id`, else the
 * background-run cache the CLI wrote when the run was started. The cancel is
 * issued (and `Success:` printed) only when the run is real and not already in
 * a terminal state; otherwise an actionable `Error:` is emitted with exit 1.
 */
export async function cancelRun(
  client: AgentOSClient,
  cmd: Command,
  kind: ResourceType,
  resourceId: string,
  runId: string,
  sessionIdOpt: string | undefined,
): Promise<void> {
  const plural = PATH_PREFIX[kind];

  // Resolve the session_id the status lookup requires: an explicit flag wins,
  // otherwise the background-run cache indexed when the run was started.
  const cached = readBackgroundRun(runId);
  const sessionId =
    sessionIdOpt ??
    (cached?.resource_type === kind
      ? (cached.session_id ?? undefined)
      : undefined);

  if (!sessionId) {
    writeError(
      `The CLI has no session id for run '${runId}', and it needs one to check the run before cancelling it. ` +
        `Find the session with \`${CLI_NAME} sessions list --type ${kind} --component-id ${resourceId}\`, then pass it: \`${CLI_NAME} ${plural} cancel ${resourceId} ${runId} --session-id <session_id>\`.`,
    );
    process.exitCode = 1;
    return;
  }

  // Verify existence + cancellable state BEFORE issuing the cancel.
  let run: Record<string, unknown>;
  try {
    run = await pollBackgroundRun(client, kind, resourceId, runId, sessionId);
  } catch (err) {
    if (isNotFoundError(err)) {
      writeError(
        `Run '${runId}' not found for ${kind} '${resourceId}'. Run \`ixora ${plural} runs\` to list known runs.`,
      );
      process.exitCode = 1;
      return;
    }
    handleError(err, {
      resource: resourceLabel(kind),
      identifier: runId,
      listCommand: `ixora ${plural} runs`,
      ...urlContext(cmd),
    });
  }

  const status = String(run.status ?? "UNKNOWN").toUpperCase();
  if (isFinishedStatus(status)) {
    writeError(
      `Run '${runId}' for ${kind} '${resourceId}' is already ${status}; nothing to cancel.`,
    );
    process.exitCode = 1;
    return;
  }

  await issueCancel(client, kind, resourceId, runId, sessionId);
  writeSuccess(`Cancelled run ${runId} for ${kind} ${resourceId}`);
}
