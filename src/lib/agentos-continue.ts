import type { AgentOSClient, AgentStream } from "@worksofadam/agentos-sdk";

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

/** Issue the SDK continue call that matches the payload's route. */
export function sendContinue(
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

/** A tool execution still waiting on a confirmation decision. */
function awaitsConfirmation(toolExecution: unknown): toolExecution is Rec {
  return (
    isRecord(toolExecution) &&
    toolExecution.requires_confirmation === true &&
    toolExecution.confirmed == null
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
 * cannot be auto-resolved — so the caller leaves the run paused.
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
    resolved = { ...active, confirmed: true };
  }
  return JSON.stringify([...stepRequirements.slice(0, -1), resolved]);
}
