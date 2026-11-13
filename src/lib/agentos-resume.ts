import { AgentStream, type AgentOSClient } from "@worksofadam/agentos-sdk";
import { PATH_PREFIX } from "./agentos-background.js";
import { type ErrorContext, isNotFoundError } from "./agentos-errors.js";
import type { ResourceType } from "./agentos-stream.js";

// PATH_PREFIX maps a ResourceType to its REST path segment — shared with the
// background-run helpers. Resume endpoint mirrors the FastAPI route:
// /{plural}/{id}/runs/{run_id}/resume

export interface ResumeStreamOptions {
  /** Index of the last SSE event the client received (0-based). Omit to replay from the start. */
  lastEventIndex?: number;
  /** Session ID — required for database fallback when the run completed and rolled out of the buffer. */
  sessionId?: string;
}

/**
 * POST to /{kind}/{resourceId}/runs/{runId}/resume and return an SSE stream.
 *
 * The AgentOS SDK does not (yet) expose a resume helper, so we go through the
 * client's `requestStream` escape hatch and wrap the raw Response with
 * `AgentStream.fromSSEResponse` — the same primitive the SDK uses internally
 * for `runStream` and `continue`.
 */
export async function requestResumeStream(
  client: AgentOSClient,
  kind: ResourceType,
  resourceId: string,
  runId: string,
  options: ResumeStreamOptions = {},
): Promise<AgentStream> {
  const path = `/${PATH_PREFIX[kind]}/${encodeURIComponent(resourceId)}/runs/${encodeURIComponent(runId)}/resume`;

  const formData = new FormData();
  if (options.lastEventIndex !== undefined) {
    formData.append("last_event_index", String(options.lastEventIndex));
  }
  if (options.sessionId) {
    formData.append("session_id", options.sessionId);
  }

  const controller = new AbortController();
  const response = await client.requestStream("POST", path, {
    body: formData,
    signal: controller.signal,
  });
  return AgentStream.fromSSEResponse(response, controller);
}

const RESOURCE_LABEL: Record<ResourceType, string> = {
  agent: "Agent",
  team: "Team",
  workflow: "Workflow",
};

/**
 * Error context for a failed resume. The route answers 404 for a missing
 * agent, team or workflow and also for a run it cannot find ("Run not
 * found", which covers another user's run); the second names the run.
 */
export function resumeErrorContext(
  err: unknown,
  kind: ResourceType,
  resourceId: string,
  runId: string,
): ErrorContext {
  if (isNotFoundError(err) && /\brun not found\b/i.test((err as Error).message)) {
    return { resource: "Run", identifier: runId };
  }
  return {
    resource: RESOURCE_LABEL[kind],
    identifier: resourceId,
    listCommand: `ixora ${PATH_PREFIX[kind]} list`,
  };
}
