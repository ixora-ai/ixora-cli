// `ixora acp`: serve one Ixora agent or team to an ACP client (Zed, a
// JetBrains IDE, acpx) over stdio. The client starts this process and speaks
// ACP v1 JSON-RPC on stdin/stdout; every call becomes a request to the
// instance's existing HTTP API through `Backend`, so sign-in, sessions,
// connections and write approvals follow the instance's own rules.
//
// stdout carries ACP messages only. Anything for a person goes to stderr.

import { randomUUID } from "node:crypto";
import {
  agent,
  RequestError,
  type AgentApp,
  type AgentContext,
  type SessionConfigOption,
  type SessionUpdate,
  type StopReason,
  type ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import type { AgentStream, StreamEvent } from "@ibm/agentos-sdk";
import {
  capturePause,
  runHitlLoop,
  type CapturedPause,
  type ContinueRunOptions,
  type HitlDecision,
  type ToolExecution,
} from "../chat/hitl.js";
import {
  ALLOW_ONCE,
  ALLOW_SESSION,
  pendingToolCall,
  permissionOptions,
  promptText,
  REJECTION_NOTE,
  replayUpdates,
  TurnTranslator,
  waitingTools,
  type EntityKind,
  type StoredRun,
} from "./translate.js";

/** What the adapter needs from an instance. `agentos/acp.ts` implements it over HTTP. */
export interface Backend {
  /** Start a streamed run. `model` is a catalog id (agents only). */
  run(input: { message: string; sessionId: string; model?: string }): Promise<AgentStream>;
  /** Continue a paused run with stamped decisions; resolves to a stream. */
  continueRun(runId: string, options: ContinueRunOptions): Promise<AgentStream | unknown>;
  cancel(runId: string, sessionId: string | null): Promise<void>;
  /** The session's stored runs, oldest first; [] when the session does not exist yet. */
  sessionRuns(sessionId: string): Promise<StoredRun[]>;
  /** This agent's or team's sessions for the caller, newest first. */
  listSessions(): Promise<Array<{ sessionId: string; title: string | null; updatedAt: string | null }>>;
  /** Catalog model ids for the selector; [] when unavailable. */
  models(): Promise<string[]>;
}

export interface ServeOptions {
  kind: EntityKind;
  id: string;
  /** Name shown to the client in `agentInfo`. */
  title: string;
  version: string;
  backend: Backend;
  /** One line to stderr. */
  log?: (line: string) => void;
}

/** The value of the model selector that sends no per-run model. */
export const DEFAULT_MODEL = "default";

interface SessionState {
  id: string;
  cwd: string;
  model: string;
  /** Tools the person allowed for the rest of this session. */
  allowed: Set<string>;
  /** Tool calls `session/load` already showed the client. */
  replayed: Set<string>;
  turn: Turn | null;
}

interface Turn {
  cancelled: boolean;
  stream: AgentStream | null;
  translator: TurnTranslator;
}

class Cancelled extends Error {}

/** True when a continue was refused because an administrator has not approved yet. */
function isAwaitingAdmin(err: unknown): boolean {
  const e = err as { status?: unknown } | null;
  return e?.status === 403;
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export function createAcpAgent(options: ServeOptions): AgentApp {
  const { kind, backend } = options;
  const log = options.log ?? (() => {});
  const sessions = new Map<string, SessionState>();
  let modelIds: string[] | null = null;

  async function catalog(): Promise<string[]> {
    if (modelIds === null) {
      modelIds = kind === "agent" ? await backend.models().catch(() => []) : [];
    }
    return modelIds;
  }

  async function configOptions(state: SessionState): Promise<SessionConfigOption[]> {
    const ids = await catalog();
    if (ids.length === 0) return [];
    return [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: state.model,
        options: [
          { value: DEFAULT_MODEL, name: "Agent default" },
          ...ids.map((m) => ({ value: m, name: m })),
        ],
      },
    ];
  }

  function session(id: string, cwd = ""): SessionState {
    let state = sessions.get(id);
    if (!state) {
      state = { id, cwd, model: DEFAULT_MODEL, allowed: new Set(), replayed: new Set(), turn: null };
      sessions.set(id, state);
    }
    return state;
  }

  async function send(client: AgentContext, sessionId: string, update: SessionUpdate): Promise<void> {
    await client.notify("session/update", { sessionId, update });
  }

  async function say(client: AgentContext, sessionId: string, text: string): Promise<void> {
    await send(client, sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  }

  /**
   * Consume one stream: forward its updates and return the pause it ended
   * on, or null when the run finished.
   */
  async function consume(
    client: AgentContext,
    state: SessionState,
    turn: Turn,
    stream: AgentStream,
  ): Promise<CapturedPause | null> {
    turn.stream = stream;
    let pauseEvent: StreamEvent | null = null;
    let failure: string | null = null;
    try {
      for await (const event of stream) {
        if (turn.cancelled) break;
        for (const update of turn.translator.updates(event)) await send(client, state.id, update);
        if (event.event === (kind === "agent" ? "RunPaused" : "TeamRunPaused")) pauseEvent = event;
        if (event.event === "RunError" || event.event === "TeamRunError") {
          const e = event as Record<string, unknown>;
          failure = typeof e.content === "string" && e.content ? e.content : "the run failed";
        }
      }
    } catch (err) {
      if (!turn.cancelled && !stream.aborted) throw err;
    } finally {
      turn.stream = null;
    }
    if (turn.cancelled) throw new Cancelled();
    if (failure) throw RequestError.internalError(undefined, failure);
    if (!pauseEvent) return null;
    return capturePause(pauseEvent, {
      entityId: options.id,
      runId: turn.translator.runId,
      sessionId: turn.translator.sessionId ?? state.id,
    });
  }

  /** Ask the client about one tool, unless the person allowed it for the session. */
  async function decide(client: AgentContext, state: SessionState, turn: Turn, te: ToolExecution): Promise<HitlDecision> {
    if (te.confirmed === true || te.confirmed === false) return { approve: te.confirmed };
    await send(client, state.id, turn.translator.pending(te));
    if (state.allowed.has(te.tool_name)) {
      log(`acp: ${te.tool_name} allowed for session ${state.id}`);
      return { approve: true };
    }
    const toolCall: ToolCallUpdate = pendingToolCall(te);
    const response = await client.request("session/request_permission", {
      sessionId: state.id,
      toolCall,
      options: permissionOptions(te.tool_name),
    });
    const outcome = response.outcome;
    if (outcome.outcome === "cancelled" || turn.cancelled) throw new Cancelled();
    if (outcome.optionId === ALLOW_SESSION) {
      state.allowed.add(te.tool_name);
      return { approve: true };
    }
    if (outcome.optionId === ALLOW_ONCE) return { approve: true };
    await send(client, state.id, { sessionUpdate: "tool_call_update", toolCallId: te.tool_call_id, status: "failed" });
    return { approve: false, note: REJECTION_NOTE };
  }

  /**
   * Resolve a pause and every pause after it. Returns false when the run is
   * left paused (nothing to ask, or an administrator must approve first).
   */
  async function resolve(client: AgentContext, state: SessionState, turn: Turn, first: CapturedPause): Promise<boolean> {
    const gated = (p: CapturedPause) =>
      (p.requirements.length > 0 ? p.requirements.map((r) => r.tool_execution) : p.tools).some(
        (t) => t.requires_confirmation === true,
      );
    if (!gated(first)) {
      await say(
        client,
        state.id,
        `\n\nThe run is waiting for input this editor cannot give (run ${first.runId}). ` +
          `Answer it with \`ixora ${kind}s continue\`.`,
      );
      return false;
    }
    try {
      await runHitlLoop({
        pause: first,
        decide: (te) => decide(client, state, turn, te),
        continueRun: (runId, opts) => backend.continueRun(runId, opts),
        reduceContinueStream: async (stream) => {
          const next = await consume(client, state, turn, stream as AgentStream);
          if (next && !gated(next)) {
            await say(client, state.id, `\n\nThe run is waiting for input this editor cannot give (run ${next.runId}).`);
            return null;
          }
          return next;
        },
      });
      return true;
    } catch (err) {
      if (isAwaitingAdmin(err)) {
        await say(
          client,
          state.id,
          "\n\nThis call needs an administrator's approval. The run stays paused; " +
            "send another message after it is approved and it will continue.",
        );
        return false;
      }
      throw err;
    }
  }

  /** A paused run left in the session (by an earlier process, or awaiting an admin). */
  async function pausedRun(state: SessionState): Promise<CapturedPause | null> {
    const runs = await backend.sessionRuns(state.id).catch(() => []);
    const run = [...runs].reverse().find((r) => !r.parent_run_id && (r.status ?? "").toUpperCase() === "PAUSED");
    if (!run || waitingTools(run).length === 0) return null;
    return {
      runId: run.run_id,
      sessionId: state.id,
      entityId: options.id,
      requirements: [],
      tools: (run.tools ?? []) as ToolExecution[],
    };
  }

  async function prompt(client: AgentContext, state: SessionState, message: string): Promise<StopReason> {
    if (state.turn) throw RequestError.invalidRequest(undefined, "a prompt is already running in this session");
    const turn: Turn = { cancelled: false, stream: null, translator: new TurnTranslator(kind) };
    state.turn = turn;
    try {
      // Teams continue with `requirements`, which a stored run does not carry.
      const leftover = kind === "agent" ? await pausedRun(state) : null;
      if (leftover) {
        turn.translator.runId = leftover.runId;
        for (const id of state.replayed) turn.translator.announced.add(id);
        log(`acp: resuming paused run ${leftover.runId}`);
        if (!(await resolve(client, state, turn, leftover))) return "end_turn";
        turn.translator = new TurnTranslator(kind);
      }
      const model = state.model === DEFAULT_MODEL ? undefined : state.model;
      const stream = await backend.run({ message, sessionId: state.id, ...(model ? { model } : {}) });
      const pause = await consume(client, state, turn, stream);
      if (pause) await resolve(client, state, turn, pause);
      return turn.cancelled ? "cancelled" : "end_turn";
    } catch (err) {
      if (err instanceof Cancelled || turn.cancelled) return "cancelled";
      if (err instanceof RequestError) throw err;
      throw RequestError.internalError(undefined, errorText(err));
    } finally {
      state.turn = null;
    }
  }

  return agent({ name: "ixora" })
    .onRequest("initialize", () => ({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: false, audio: false, embeddedContext: true },
        mcpCapabilities: { http: false, sse: false },
        sessionCapabilities: { list: {} },
      },
      agentInfo: { name: "ixora", title: options.title, version: options.version },
      authMethods: [],
    }))
    .onRequest("session/new", async ({ params }) => {
      if (params.mcpServers.length > 0) log("acp: ignoring client MCP servers; tools run on the instance");
      const state = session(randomUUID(), params.cwd);
      return { sessionId: state.id, configOptions: await configOptions(state) };
    })
    .onRequest("session/load", async ({ params, client }) => {
      const state = session(params.sessionId, params.cwd);
      const runs = await backend.sessionRuns(params.sessionId);
      for (const update of replayUpdates(runs)) {
        if (update.sessionUpdate === "tool_call") state.replayed.add(update.toolCallId);
        await send(client, state.id, update);
      }
      return { configOptions: await configOptions(state) };
    })
    .onRequest("session/list", async ({ params }) => {
      const found = await backend.listSessions();
      return {
        sessions: found.map((s) => ({
          sessionId: s.sessionId,
          cwd: params.cwd ?? sessions.get(s.sessionId)?.cwd ?? process.cwd(),
          title: s.title,
          updatedAt: s.updatedAt,
        })),
      };
    })
    .onRequest("session/set_config_option", async ({ params }) => {
      const state = session(params.sessionId);
      if (params.configId !== "model" || typeof params.value !== "string") {
        throw RequestError.invalidParams(undefined, `unknown option ${params.configId}`);
      }
      const ids = await catalog();
      if (params.value !== DEFAULT_MODEL && !ids.includes(params.value)) {
        throw RequestError.invalidParams(undefined, `${params.value} is not in the instance's model catalog`);
      }
      state.model = params.value;
      return { configOptions: await configOptions(state) };
    })
    .onRequest("session/prompt", async ({ params, client }) => {
      const state = session(params.sessionId);
      const message = promptText(params.prompt);
      if (message.trim() === "") throw RequestError.invalidParams(undefined, "the prompt is empty");
      return { stopReason: await prompt(client, state, message) };
    })
    .onNotification("session/cancel", async ({ params }) => {
      const turn = sessions.get(params.sessionId)?.turn;
      if (!turn || turn.cancelled) return;
      turn.cancelled = true;
      turn.stream?.abort();
      const runId = turn.translator.runId;
      if (runId) {
        await backend.cancel(runId, params.sessionId).catch((err) => log(`acp: cancel failed: ${errorText(err)}`));
      }
    });
}
