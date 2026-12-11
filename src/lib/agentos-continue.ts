import type { AgentOSClient, AgentStream } from "@ibm/agentos-sdk";
import chalk from "chalk";

// Human-in-the-loop `continue` payloads, one shape per AgentOS route. Each
// route resolves a paused run from a DIFFERENT form field and silently drops
// the others (no 400 — the run just pauses again on the same requirement):
//
//   agents     POST /agents/{id}/runs/{run_id}/continue     tools
//   teams      POST /teams/{id}/runs/{run_id}/continue      requirements (+ input)
//   workflows  POST /workflows/{id}/runs/{run_id}/continue  step_requirements
//
// Every caller that can continue more than one kind goes through
// `sendContinue` with a kind-tagged payload, so no code path builds one
// `{ tools }` object for all three again.

type Rec = Record<string, unknown>;

export type ContinuePayload =
  /** Stamped tool_execution[] JSON. */
  | { kind: "agent"; tools: string }
  /**
   * `requirements`: the paused run's requirements[] resent as issued (keep
   * `id` and `tool_execution.tool_call_id`) with `tool_execution.confirmed`
   * (+ optional `confirmation_note`) stamped. `input`: follow-up message.
   */
  | { kind: "team"; requirements?: string; input?: string }
  /**
   * The paused run's ENTIRE step_requirements[] (each keeps `step_id`) with
   * the decision stamped on the LAST entry — the server replaces its stored
   * list with this one and treats the last entry as the active requirement.
   */
  | { kind: "workflow"; stepRequirements: string };

export interface ContinueCallOptions {
  sessionId?: string;
  userId?: string;
  stream: boolean;
}

/**
 * True when AgentOS refused an inline continue because the run belongs to its
 * durable job queue (agno >= 3.2, `QueueConfig(durable=True)`): a run that
 * was submitted with background=true is continued only with background=true.
 */
export function isQueueOwnedContinueRefusal(err: unknown): boolean {
  const e = err as { status?: unknown; message?: unknown } | null;
  return (
    e?.status === 409 &&
    typeof e.message === "string" &&
    e.message.includes("continue it with background=true")
  );
}

/**
 * True when AgentOS refused a continue because the durable queue still owns
 * the run's previous leg: the row already reads PAUSED while its ticket is
 * queued or a queue worker still runs it (agno's "settling" window). The same
 * continue succeeds a moment later.
 */
export function isContinueInFlight(err: unknown): boolean {
  const e = err as { status?: unknown; message?: unknown } | null;
  return (
    e?.status === 409 &&
    typeof e.message === "string" &&
    (e.message.includes("is executing on a queue worker") ||
      e.message.includes("already queued or executing") ||
      e.message.includes("settling between execution legs"))
  );
}

/**
 * The wait, in milliseconds, that a refusal's `Retry-After` header asks for
 * (a number of seconds), or undefined when it has none.
 */
export function retryAfterMs(err: unknown): number | undefined {
  const headers = (err as { headers?: Record<string, string> } | null)?.headers;
  if (!headers) return undefined;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === "retry-after");
  const seconds = key === undefined ? Number.NaN : Number(headers[key]);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

/** The continue form with background=true, stream=false: the queue's door. */
export function buildBackgroundContinueForm(
  payload: ContinuePayload,
  options: Omit<ContinueCallOptions, "stream">,
): FormData {
  const form = new FormData();
  switch (payload.kind) {
    case "agent":
      form.append("tools", payload.tools);
      break;
    case "team":
      if (payload.requirements !== undefined) {
        form.append("requirements", payload.requirements);
      }
      if (payload.input !== undefined) form.append("input", payload.input);
      break;
    case "workflow":
      form.append("step_requirements", payload.stepRequirements);
      break;
  }
  form.append("stream", "false");
  form.append("background", "true");
  if (options.sessionId) form.append("session_id", options.sessionId);
  if (options.userId) form.append("user_id", options.userId);
  return form;
}

/** True when a continue result is an SSE stream rather than a JSON body. */
export function isRunStream(value: unknown): value is AgentStream {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { [Symbol.asyncIterator]?: unknown })[
      Symbol.asyncIterator
    ] === "function"
  );
}

/**
 * Issue the continue call that matches the payload's route.
 *
 * A run started in the background on an instance with agno's durable queue
 * refuses this inline continue with a 409 that asks for background=true; the
 * call is then sent once more through the queue (background=true,
 * stream=false). That answer is the `202` run metadata, never a stream, even
 * when `stream` was requested: a background run's continuation has no event
 * stream to attach to. Instances without the queue never send that 409, so
 * they keep the inline continue.
 */
export async function sendContinue(
  client: AgentOSClient,
  resourceId: string,
  runId: string,
  payload: ContinuePayload,
  options: ContinueCallOptions,
): Promise<AgentStream | unknown> {
  try {
    return await sendInlineContinue(client, resourceId, runId, payload, options);
  } catch (err) {
    if (!isQueueOwnedContinueRefusal(err)) throw err;
  }
  process.stderr.write(
    chalk.dim(
      `Run ${runId} was started in the background; continuing it in the background.\n`,
    ),
  );
  const path = `/${payload.kind}s/${encodeURIComponent(resourceId)}/runs/${encodeURIComponent(runId)}/continue`;
  return client.request("POST", path, {
    body: buildBackgroundContinueForm(payload, options),
  });
}

function sendInlineContinue(
  client: AgentOSClient,
  resourceId: string,
  runId: string,
  payload: ContinuePayload,
  options: ContinueCallOptions,
): Promise<AgentStream | unknown> {
  switch (payload.kind) {
    case "agent":
      return client.agents.continue(resourceId, runId, {
        tools: payload.tools,
        ...options,
      });
    case "team":
      return client.teams.continue(resourceId, runId, {
        ...(payload.requirements !== undefined
          ? { requirements: payload.requirements }
          : {}),
        ...(payload.input !== undefined ? { input: payload.input } : {}),
        ...options,
      });
    case "workflow":
      return client.workflows.continue(resourceId, runId, {
        stepRequirements: payload.stepRequirements,
        ...options,
      });
  }
}

function isRecord(value: unknown): value is Rec {
  return typeof value === "object" && value !== null;
}

/**
 * A tool execution or step requirement still waiting on a confirmation
 * decision (same `requires_confirmation` / `confirmed` pair on both).
 */
function awaitsConfirmation(requirement: unknown): requirement is Rec {
  return (
    isRecord(requirement) &&
    requirement.requires_confirmation === true &&
    requirement.confirmed == null
  );
}

/** `run.<key>` as an array of objects, or [] when absent/malformed. */
export function recordArray(run: Rec | null | undefined, key: string): Rec[] {
  const value = run?.[key];
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

/** True when `text` parses as a JSON array (client-side payload check). */
export function isJsonArray(text: string): boolean {
  try {
    return Array.isArray(JSON.parse(text));
  } catch {
    return false;
  }
}

/**
 * Team auto-approve: stamp `confirmed: true` on every requirement whose tool
 * execution is still awaiting confirmation; resend everything else untouched.
 */
export function buildConfirmRequirementsPayload(requirements: Rec[]): string {
  return JSON.stringify(confirmRequirements(requirements));
}

/**
 * Team reject: stamp `confirmed: false` (and the note, which agno reads from
 * the requirement and its tool execution) on every requirement still awaiting
 * confirmation; resend everything else untouched.
 */
export function buildRejectRequirementsPayload(requirements: Rec[], note?: string): string {
  return JSON.stringify(
    requirements.map((req) =>
      awaitsConfirmation(req.tool_execution)
        ? {
            ...req,
            ...(note !== undefined ? { confirmation_note: note } : {}),
            tool_execution: {
              ...req.tool_execution,
              confirmed: false,
              ...(note !== undefined ? { confirmation_note: note } : {}),
            },
          }
        : req,
    ),
  );
}

/** True when a team run's requirements[] has a tool call still awaiting confirmation. */
export function hasPendingRequirement(requirements: Rec[]): boolean {
  return requirements.some((req) => awaitsConfirmation(req.tool_execution));
}

function confirmRequirements(requirements: Rec[]): Rec[] {
  return requirements.map((req) =>
    awaitsConfirmation(req.tool_execution)
      ? { ...req, tool_execution: { ...req.tool_execution, confirmed: true } }
      : req,
  );
}

/**
 * Workflow auto-approve: confirm the active (last) step requirement. Returns
 * null when the pause needs a human answer — user input or route selection
 * cannot be auto-resolved — or when the active entry has nothing left to
 * confirm, so the caller leaves the run paused.
 */
export function buildConfirmStepRequirementsPayload(
  stepRequirements: Rec[],
): string | null {
  const active = stepRequirements.at(-1);
  if (!active) return null;
  if (
    active.requires_user_input === true ||
    active.requires_route_selection === true
  ) {
    return null;
  }
  let resolved: Rec;
  if (active.requires_executor_input === true) {
    // Agent/team tool pause inside a step: the decisions live on the nested
    // executor_requirements[].tool_execution entries.
    const executorRequirements = recordArray(active, "executor_requirements");
    if (!executorRequirements.some((r) => awaitsConfirmation(r.tool_execution))) {
      return null;
    }
    resolved = {
      ...active,
      executor_requirements: confirmRequirements(executorRequirements),
    };
  } else {
    // Only an entry still awaiting its decision can be approved. The active
    // entry may already be resolved: a step confirmed in an earlier round
    // that then failed with on_error="pause" leaves step_requirements
    // untouched and records the pause in error_requirements, which the
    // continue route has no field for — resending the unchanged list would
    // only earn a 400 after a misleading "auto-approved" line.
    if (!awaitsConfirmation(active)) return null;
    resolved = { ...active, confirmed: true };
  }
  return JSON.stringify([...stepRequirements.slice(0, -1), resolved]);
}
