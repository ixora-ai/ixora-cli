import type { AgentStream, StreamEvent } from "@ibm/agentos-sdk";
import chalk from "chalk";
import type { Command } from "commander";
import { recordArray } from "./agentos-continue.js";
import { getOutputFormat, writeError, writeWarning } from "./agentos-output.js";
import type { PausedRunState } from "./agentos-paused-runs.js";
import { mergePausedRun } from "./agentos-paused-runs.js";

// Ported from agno-cli/src/lib/stream.ts. Hint messages updated to point at
// the ixora `agents continue` surface.

export type ResourceType = "agent" | "team" | "workflow";

export interface StreamRunOptions {
  /** Agent / team / workflow ID the run belongs to — named in the pause hint
   *  and, for agents, recorded in the paused-run cache. */
  resourceId: string;
  /** Original message that started this run — persisted in the paused-state
   *  cache so `agents pending` can suggest a re-run command if the cache
   *  outlived the user's shell history. */
  prompt?: string;
}

const CONTENT_EVENTS: Record<ResourceType, string> = {
  agent: "RunContent",
  team: "TeamRunContent",
  workflow: "StepOutput",
} as const;

const COMPLETED_EVENTS: Record<ResourceType, string> = {
  agent: "RunCompleted",
  team: "TeamRunCompleted",
  workflow: "WorkflowCompleted",
} as const;

const ERROR_EVENTS: Record<ResourceType, string> = {
  agent: "RunError",
  team: "TeamRunError",
  workflow: "WorkflowError",
} as const;

// Each kind pauses with its own event; all three carry the fields the
// non-stream run result exposes (agents/teams `tools[]` + `requirements[]`,
// workflows `step_requirements[]`), so a pause event surfaces exactly like a
// polled PAUSED run.
const PAUSED_EVENTS: Record<ResourceType, string> = {
  agent: "RunPaused",
  team: "TeamRunPaused",
  workflow: "WorkflowPaused",
} as const;

const STARTED_EVENTS: Record<ResourceType, string> = {
  agent: "RunStarted",
  team: "TeamRunStarted",
  workflow: "WorkflowStarted",
} as const;

function formatContent(content: unknown): string {
  if (content == null) return "";
  return typeof content === "string"
    ? content
    : JSON.stringify(content, null, 2);
}

/** Shape of a single pending tool stored in the paused-state cache. */
type PendingTool = PausedRunState["tools"][number];

/** Shape returned by `projectCompact` — the agent-friendly run summary. */
export interface CompactRunResult {
  status: string | null;
  run_id: string | null;
  session_id: string | null;
  agent_id: string | null;
  content: string | null;
  /** null when no pending tools, single object when one, array when >1. */
  pending_tool: PendingTool | PendingTool[] | null;
  metrics: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
    duration?: number;
  };
}

/**
 * Extract pending tool calls from a paused non-stream response.
 *
 * Prefers `requirements[].tool_execution` (the SDK's authoritative list of
 * pending tool executions) over the top-level `tools[]` array, which contains
 * all tool calls in the run (completed + pending). Falls back to filtering
 * `tools[]` for entries where `requires_confirmation === true` and
 * `confirmed` is null/undefined.
 *
 * Returns an empty array when neither source yields anything.
 */
export function extractPendingTools(
  resultObj: Record<string, unknown> | null | undefined,
): PendingTool[] {
  if (!resultObj) return [];

  const requirements = resultObj.requirements as
    | Array<Record<string, unknown>>
    | undefined;
  if (Array.isArray(requirements) && requirements.length > 0) {
    const fromReqs: PendingTool[] = [];
    for (const req of requirements) {
      const tx = req.tool_execution as Record<string, unknown> | undefined;
      if (!tx || typeof tx !== "object") continue;
      // Only emit pending (unconfirmed) requirements. The SDK keeps already-confirmed
      // tool_executions in requirements[] across continues, so a naive map would
      // cache and re-confirm a tool that already ran.
      if (tx.confirmed !== null && tx.confirmed !== undefined) continue;
      if (tx.requires_confirmation !== true) continue;
      const toolCallId = tx.tool_call_id as string | undefined;
      const toolName = tx.tool_name as string | undefined;
      if (!toolCallId || !toolName) continue;
      fromReqs.push({
        tool_call_id: toolCallId,
        tool_name: toolName,
        tool_args: (tx.tool_args as Record<string, unknown>) ?? {},
        requires_confirmation: true,
        confirmed: tx.confirmed as boolean | null | undefined,
        created_at: tx.created_at as number | undefined,
      });
    }
    if (fromReqs.length > 0) return fromReqs;
  }

  const tools = resultObj.tools as Array<Record<string, unknown>> | undefined;
  if (!Array.isArray(tools)) return [];
  return tools
    .filter(
      (t) =>
        t.requires_confirmation === true &&
        (t.confirmed === null || t.confirmed === undefined),
    )
    .map((t) => ({
      tool_call_id: String(t.tool_call_id ?? ""),
      tool_name: String(t.tool_name ?? ""),
      tool_args: (t.tool_args as Record<string, unknown>) ?? {},
      requires_confirmation: true,
      confirmed: t.confirmed as boolean | null | undefined,
      created_at: t.created_at as number | undefined,
    }))
    .filter((t) => t.tool_call_id && t.tool_name);
}

/**
 * Project a raw SDK run response down to the compact agent-friendly shape.
 *
 * Pure projection: no IO. Missing fields become `null`/`{}` rather than
 * being omitted, so consumers see a stable schema.
 */
export function projectCompact(
  resultObj: Record<string, unknown> | null | undefined,
  pendingTools: PendingTool[],
): CompactRunResult {
  const obj = resultObj ?? {};
  const rawContent = obj.content;
  const content =
    rawContent == null
      ? null
      : typeof rawContent === "string"
        ? rawContent
        : JSON.stringify(rawContent);
  const metrics = (obj.metrics as Record<string, unknown> | undefined) ?? {};

  let pending_tool: CompactRunResult["pending_tool"];
  if (pendingTools.length === 0) pending_tool = null;
  else if (pendingTools.length === 1) pending_tool = pendingTools[0] ?? null;
  else pending_tool = pendingTools;

  return {
    status: (obj.status as string | undefined) ?? null,
    run_id: (obj.run_id as string | undefined) ?? null,
    session_id: (obj.session_id as string | undefined) ?? null,
    agent_id: (obj.agent_id as string | undefined) ?? null,
    content,
    pending_tool,
    metrics: {
      input_tokens: metrics.input_tokens as number | undefined,
      output_tokens: metrics.output_tokens as number | undefined,
      total_tokens: metrics.total_tokens as number | undefined,
      duration: metrics.duration as number | undefined,
    },
  };
}

/**
 * Pretty-print the pending tool calls and the next-step commands. Always
 * writes to stderr so it composes with `-o json` / `-o compact` output on
 * stdout without corrupting it.
 */
export function displayPausedToolInfo(
  tools: Array<Record<string, unknown>>,
  resourceId: string,
  runId: string,
): void {
  process.stderr.write(
    `\n${chalk.yellow.bold("[Run Paused -- Tool requires confirmation]")}\n\n`,
  );
  for (const tool of tools) {
    process.stderr.write(
      `  Tool:  ${chalk.cyan(String(tool.tool_name ?? "unknown"))}\n`,
    );
    process.stderr.write(
      `  Args:  ${JSON.stringify(tool.tool_args ?? {})}\n`,
    );
    process.stderr.write(
      `  ID:    ${String(tool.tool_call_id ?? "unknown")}\n\n`,
    );
  }
  process.stderr.write(
    `To confirm: ${chalk.green(`ixora agents continue ${runId} --confirm --stream`)}\n`,
  );
  process.stderr.write(
    `To reject:  ${chalk.red(`ixora agents continue ${runId} --reject --stream`)}\n`,
  );
  process.stderr.write(
    `${chalk.dim(`(agent_id ${resourceId} will be looked up from the cache)`)}\n`,
  );
}

/** ` --session-id <id>` for a continue hint: teams and workflows have no
 *  paused-run cache, and their continue routes need the session. */
function sessionFlag(sessionId: string | null): string {
  return sessionId ? ` --session-id ${sessionId}` : "";
}

/**
 * Surface a paused run that won't be auto-confirmed, per kind: agents cache
 * the pending tools (`agents continue --confirm` reads that cache) and get
 * the confirm/reject hint; teams get the `teams continue --confirm|--reject`
 * hint with the session id; workflows the `step_requirements` hint. Hints go
 * to stderr so they compose with `-o json` / `-o compact` on stdout.
 *
 * `run` is either a polled run result or a pause stream event — both carry
 * `tools[]` / `requirements[]` (agents, teams) or `step_requirements[]`
 * (workflows). Returns the pending tool calls extracted (empty for
 * workflows, whose pause is a step requirement, not a tool list).
 */
export function surfacePausedRun(
  kind: ResourceType,
  resourceId: string,
  runId: string,
  sessionId: string | null,
  run: Record<string, unknown>,
  prompt?: string,
): PendingTool[] {
  if (kind === "workflow") {
    const failed = recordArray(run, "error_requirements").find(
      (r) => r.decision == null,
    );
    if (failed) {
      // on_error="pause": the step ran and failed, and agno wants a
      // retry/skip decision — but the workflow continue route reads only
      // step_requirements, so nothing sent from here can resolve it.
      process.stderr.write(
        `\n${chalk.yellow.bold(`[Run Paused -- step '${String(failed.step_name ?? failed.step_id)}' failed and awaits a retry/skip decision]`)}\n`,
      );
      const cause = [failed.error_type, failed.error_message]
        .filter((part) => typeof part === "string" && part !== "")
        .join(": ");
      if (cause) process.stderr.write(`  ${chalk.red(cause)}\n`);
      process.stderr.write(
        `${chalk.dim(`The workflow continue route has no field for that decision (agno 3.0 reads only step_requirements), so this run cannot be resumed over the API. Cancel it with \`ixora workflows cancel ${resourceId} ${runId}\` and re-run once the step is fixed.`)}\n`,
      );
      return [];
    }
    const steps = recordArray(run, "step_requirements");
    const active = steps[steps.length - 1];
    if (!active) {
      writeWarning(
        "Run paused but no step requirements could be extracted from the response.",
      );
      return [];
    }
    process.stderr.write(
      `\n${chalk.yellow.bold(`[Run Paused -- step '${String(active.step_name ?? active.step_id)}' needs input]`)}\n`,
    );
    process.stderr.write(
      `${chalk.dim(`Resolve with \`ixora workflows continue ${resourceId} ${runId}${sessionFlag(sessionId)} '<step_requirements JSON>'\`: take step_requirements[] from the paused run's JSON output (-o json), resolve the LAST entry (confirmed / user_input / selected_choices) and send the whole array.`)}\n`,
    );
    return [];
  }
  // Only unconfirmed tool calls are pending: a pause carries the run's full
  // tool history, and re-confirming an already-executed call would run it
  // twice.
  const tools = extractPendingTools(run);
  if (tools.length === 0) {
    writeWarning(
      "Run paused but no pending tool calls could be extracted from the response.",
    );
    return tools;
  }
  if (kind === "agent") {
    mergePausedRun({
      agent_id: resourceId,
      run_id: runId,
      session_id: sessionId,
      resource_type: kind,
      paused_at: new Date().toISOString(),
      prompt,
      tools,
    });
    displayPausedToolInfo(
      tools as unknown as Array<Record<string, unknown>>,
      resourceId,
      runId,
    );
    return tools;
  }
  // Teams have no paused-run cache: `teams continue --confirm|--reject` reads
  // the paused run's requirements[] from the server, in its session, and
  // resends them with the decision stamped.
  process.stderr.write(
    `\n${chalk.yellow.bold(`[Run Paused -- ${tools.length} tool call(s) need confirmation]`)}\n`,
  );
  for (const tool of tools) {
    process.stderr.write(`  Tool: ${chalk.cyan(String(tool.tool_name))}\n`);
    process.stderr.write(`  Args: ${JSON.stringify(tool.tool_args ?? {})}\n`);
  }
  process.stderr.write(
    `${chalk.dim(`Approve: ixora teams continue ${resourceId} ${runId} --session-id ${sessionId ?? "<session_id>"} --confirm`)}\n`,
  );
  process.stderr.write(
    `${chalk.dim(`Reject:  ixora teams continue ${resourceId} ${runId} --session-id ${sessionId ?? "<session_id>"} --reject`)}\n`,
  );
  return tools;
}

/**
 * Result of a streamed run. `paused` is true if the kind's pause event
 * (RunPaused / TeamRunPaused / WorkflowPaused) fired. When paused, the
 * run/session IDs and pending tool list are surfaced so the caller can
 * drive a resume (interactive prompt or `--bypass-confirmations` watch
 * loop) without re-parsing the stream.
 */
export interface StreamRunResult {
  paused: boolean;
  runId?: string | null;
  sessionId?: string | null;
  pendingTools?: PendingTool[];
}

/** Exit code emitted when a run paused awaiting tool confirmation. Scripts
 *  can branch on this without parsing JSON output. */
export const EXIT_CODE_PAUSED = 4;

export async function handleStreamRun(
  cmd: Command,
  stream: AgentStream,
  resourceType: ResourceType,
  options: StreamRunOptions,
): Promise<StreamRunResult> {
  let observedPause = false;
  // Hoisted so both the json/compact and table branches can publish pause
  // details out to the function's return value without restructuring.
  let pauseRunId: string | null = null;
  let pauseSessionId: string | null = null;
  let pausePendingTools: PendingTool[] = [];
  const format = getOutputFormat(cmd);
  const contentEvent = CONTENT_EVENTS[resourceType];
  const completedEvent = COMPLETED_EVENTS[resourceType];
  const errorEvent = ERROR_EVENTS[resourceType];
  const pausedEvent = PAUSED_EVENTS[resourceType];
  const startedEvent = STARTED_EVENTS[resourceType];
  const runEvents = new Set([contentEvent, completedEvent, errorEvent, pausedEvent]);

  /** Shared pause handling for both output branches: surface the pause
   *  (hint + agent cache) and publish the IDs the caller resumes with. */
  const onPaused = (
    ev: Record<string, unknown>,
    runId: string | null,
    sessionId: string | null,
  ): PendingTool[] => {
    observedPause = true;
    const eventRunId = (ev.run_id as string | undefined) ?? runId;
    const pending = surfacePausedRun(
      resourceType,
      options.resourceId,
      eventRunId ?? "unknown",
      sessionId,
      ev,
      options.prompt,
    );
    pauseRunId = eventRunId;
    pauseSessionId = sessionId;
    pausePendingTools = pending;
    return pending;
  };

  const onSigint = () => {
    stream.abort();
  };
  process.on("SIGINT", onSigint);

  try {
    if (format === "json" || format === "compact") {
      const events: StreamEvent[] = [];
      let accSessionId: string | null = null;
      let accRunId: string | null = null;
      let accAgentId: string | null = options.resourceId;
      let accStatus: string | null = null;
      let accContent = "";
      let accMetrics: Record<string, unknown> | undefined;
      let accPendingTools: PendingTool[] = [];
      for await (const event of stream) {
        if (format === "json") events.push(event);
        const ev = event as Record<string, unknown>;
        if (runEvents.has(event.event)) {
          // A partial replay (`resume --last-event-index`) skips the started
          // event; the run's own later events carry the same ids.
          accSessionId ??= (ev.session_id as string | undefined) ?? null;
          accRunId ??= (ev.run_id as string | undefined) ?? null;
        }
        if (startedEvent && event.event === startedEvent) {
          accSessionId = (ev.session_id as string) ?? accSessionId;
          accRunId = (ev.run_id as string) ?? accRunId;
          accAgentId = (ev.agent_id as string) ?? accAgentId;
          accStatus = accStatus ?? "RUNNING";
        } else if (event.event === contentEvent) {
          const c = ev.content;
          if (typeof c === "string") accContent += c;
          else if (c != null) accContent += JSON.stringify(c);
        } else if (event.event === completedEvent) {
          accMetrics = ev.metrics as Record<string, unknown> | undefined;
          accStatus = (ev.status as string) ?? "COMPLETED";
          const finalContent = ev.content;
          if (typeof finalContent === "string" && finalContent.length > 0) {
            accContent = finalContent;
          } else if (finalContent != null && accContent === "") {
            accContent = JSON.stringify(finalContent);
          }
        } else if (event.event === errorEvent) {
          accStatus = "ERROR";
          process.exitCode = 2;
        } else if (event.event === pausedEvent) {
          accStatus = "PAUSED";
          accPendingTools = onPaused(ev, accRunId, accSessionId);
          accRunId = pauseRunId ?? accRunId;
        }
      }
      if (format === "json") {
        process.stdout.write(`${JSON.stringify(events, null, 2)}\n`);
      } else {
        const compact = projectCompact(
          {
            status: accStatus,
            run_id: accRunId,
            session_id: accSessionId,
            agent_id: accAgentId,
            content: accContent,
            metrics: accMetrics,
          },
          accPendingTools,
        );
        process.stdout.write(`${JSON.stringify(compact, null, 2)}\n`);
      }
    } else {
      let metrics: Record<string, unknown> | undefined;
      let sessionId: string | null = null;
      let runId: string | null = null;

      for await (const event of stream) {
        if (event.event === errorEvent) {
          const errorMsg =
            (event as Record<string, unknown>).error ??
            (event as Record<string, unknown>).content ??
            "Unknown stream error";
          writeError(String(errorMsg));
          process.exitCode = 2;
        } else if (event.event === contentEvent) {
          const content = (event as Record<string, unknown>).content;
          if (content != null) {
            process.stdout.write(formatContent(content));
          }
        } else if (event.event === completedEvent) {
          metrics = (event as Record<string, unknown>).metrics as
            | Record<string, unknown>
            | undefined;
        } else if (event.event === startedEvent) {
          sessionId =
            ((event as Record<string, unknown>).session_id as string) ?? null;
          runId =
            ((event as Record<string, unknown>).run_id as string) ?? null;
        } else if (event.event === pausedEvent) {
          onPaused(event as Record<string, unknown>, runId, sessionId);
        }
      }
      process.stdout.write("\n");
      if (metrics) {
        printMetrics(metrics);
      }
    }
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
  if (observedPause) {
    process.exitCode = EXIT_CODE_PAUSED;
    return {
      paused: true,
      runId: pauseRunId,
      sessionId: pauseSessionId,
      pendingTools: pausePendingTools,
    };
  }
  return { paused: false };
}

/**
 * Run or process a non-streaming agent/team/workflow response.
 *
 * Accepts either a `runFn` (the common case: do the SDK call here, show a
 * spinner) or a pre-fetched `{ result }` (used by `*-continue` handlers
 * that already have the response and just want shared output + cache
 * handling). The result branch skips the spinner — it would spin for
 * effectively 0ms and lie about a pending network call.
 *
 * Side effects beyond writing output:
 *   - When the run paused, surface it per kind (`surfacePausedRun`): agents
 *     also cache the pending tool calls in
 *     `~/.ixora/agentos-paused-runs/<run_id>.json` so a later
 *     `agents continue --confirm` can reconstruct the payload without
 *     re-running the agent. Exit code 4.
 *   - When the run ended with status ERROR, exit code 2.
 */
export async function handleNonStreamRun(
  cmd: Command,
  input: (() => Promise<unknown>) | { result: unknown },
  options?: {
    resourceType?: ResourceType;
    resourceId?: string;
    /** Original message that started this run; persisted for `agents pending`. */
    prompt?: string;
  },
): Promise<void> {
  const format = getOutputFormat(cmd);

  let result: unknown;
  if (typeof input === "function") {
    const ora = (await import("ora")).default;
    const spinner = ora({ text: "Running...", stream: process.stderr }).start();
    try {
      result = await input();
    } finally {
      spinner.stop();
    }
  } else {
    result = input.result;
  }

  const resultObj = result as Record<string, unknown>;
  const statusStr =
    typeof resultObj?.status === "string" ? resultObj.status.toLowerCase() : "";
  const isPaused = resultObj?.is_paused === true || statusStr === "paused";
  let pendingTools = isPaused ? extractPendingTools(resultObj) : [];

  // Always show the pause hint on stderr so -o json / -o compact users get
  // the next-step command too.
  if (isPaused && options?.resourceType && options.resourceId) {
    pendingTools = surfacePausedRun(
      options.resourceType,
      options.resourceId,
      (resultObj?.run_id as string) ?? "unknown",
      (resultObj?.session_id as string) ?? null,
      resultObj,
      options.prompt,
    );
  }
  if (isPaused) process.exitCode = EXIT_CODE_PAUSED;
  else if (statusStr === "error") process.exitCode = 2;

  if (format === "compact") {
    process.stdout.write(
      `${JSON.stringify(projectCompact(resultObj, pendingTools), null, 2)}\n`,
    );
    return;
  }

  if (format === "json") {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  const content = (result as Record<string, unknown>)?.content;
  if (content != null) {
    process.stdout.write(`${formatContent(content)}\n`);
  }
  const metrics = (result as Record<string, unknown>)?.metrics as
    | Record<string, unknown>
    | undefined;
  if (metrics) {
    printMetrics(metrics);
  }
}

export function printMetrics(
  metrics: Record<string, unknown> | undefined | null,
): void {
  if (!metrics) return;

  const parts: string[] = [];
  const inputTokens = metrics.input_tokens as number | undefined;
  const outputTokens = metrics.output_tokens as number | undefined;
  const totalTokens = metrics.total_tokens as number | undefined;
  const duration = metrics.duration as number | undefined;

  if (inputTokens && outputTokens) {
    parts.push(`tokens: ${inputTokens}/${outputTokens}`);
  } else if (totalTokens) {
    parts.push(`tokens: ${totalTokens}`);
  }

  if (duration) {
    parts.push(`time: ${duration.toFixed(2)}s`);
  }

  if (parts.length > 0) {
    process.stderr.write(`${chalk.dim(`[${parts.join(", ")}]`)}\n`);
  }
}
