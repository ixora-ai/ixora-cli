// Pure mappings between Ixora's run stream and ACP v1 messages, used by
// `ixora acp` (server.ts). Nothing here does I/O, so tests drive it directly.

import type {
  ContentBlock,
  PermissionOption,
  SessionUpdate,
  ToolCallContent,
  ToolCall,
  ToolKind,
} from "@agentclientprotocol/sdk";
import type { StreamEvent } from "@ibm/agentos-sdk";
import type { ToolExecution } from "../chat/hitl.js";

export type EntityKind = "agent" | "team";

/** Longest tool result text sent to the client; the rest is cut with a note. */
export const RESULT_LIMIT = 4000;

/** The IBM i toolkit's write tools: confirmation-required, never a read. */
const WRITE_TOOLS = new Set(["validate_and_run_sql", "run_cl", "run_write_tool"]);

const READ_PREFIXES = ["list_", "describe_", "get_", "show_", "read_", "explore_"];
const SEARCH_PREFIXES = ["search_", "find_", "lookup_"];

/** Argument keys whose value best names what a tool call does. */
const SUMMARY_KEYS = ["sql", "statement", "command", "cmd", "query", "table", "schema", "library"];

/**
 * The ACP kind of a tool call. A confirmation-required tool is always
 * `execute`: acpx's default policy approves `read` and `search` requests
 * without asking, so a write labelled as a read would run unseen.
 */
export function toolKind(name: string, requiresConfirmation = false): ToolKind {
  if (requiresConfirmation || WRITE_TOOLS.has(name)) return "execute";
  if (READ_PREFIXES.some((p) => name.startsWith(p))) return "read";
  if (SEARCH_PREFIXES.some((p) => name.startsWith(p))) return "search";
  return "other";
}

/** One line for the client: the tool name and the argument that says most. */
export function toolTitle(name: string, args: Record<string, unknown> | undefined): string {
  if (!args) return name;
  for (const key of SUMMARY_KEYS) {
    const value = args[key];
    if (typeof value === "string" && value.trim() !== "") {
      const flat = value.replace(/\s+/g, " ").trim();
      return `${name}: ${flat.length > 80 ? `${flat.slice(0, 79)}…` : flat}`;
    }
  }
  return name;
}

/** Text content for a tool call: a fenced block, cut at RESULT_LIMIT. */
export function textContent(text: string, fence = true): ToolCallContent[] {
  const cut =
    text.length > RESULT_LIMIT
      ? `${text.slice(0, RESULT_LIMIT)}\n… (${text.length - RESULT_LIMIT} more characters)`
      : text;
  return [{ type: "content", content: { type: "text", text: fence ? "```\n" + cut + "\n```" : cut } }];
}

function stringify(value: unknown): string {
  if (value == null) return "";
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

/**
 * A paused tool call as the permission request carries it. A client that
 * answers by policy, such as acpx, matches its rules against the request's
 * own title and kind, so the request repeats what the pending update shows.
 */
export function pendingToolCall(te: ToolExecution): Pick<ToolCall, "toolCallId" | "title" | "kind" | "rawInput" | "content"> {
  return {
    toolCallId: te.tool_call_id,
    title: toolTitle(te.tool_name, te.tool_args),
    kind: toolKind(te.tool_name, true),
    rawInput: te.tool_args ?? {},
    content: permissionContent(te),
  };
}

/**
 * What a permission request shows: every argument in full, so the person
 * reads the exact statement or command before it runs.
 */
export function permissionContent(te: ToolExecution): ToolCallContent[] {
  const args = te.tool_args ?? {};
  const main = SUMMARY_KEYS.map((k) => args[k]).find((v) => typeof v === "string" && v.trim() !== "");
  const rest = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== main));
  const parts: string[] = [];
  if (typeof main === "string") parts.push(main.trim());
  if (Object.keys(rest).length > 0) parts.push(JSON.stringify(rest, null, 2));
  return parts.length > 0 ? textContent(parts.join("\n\n")) : [];
}

/**
 * The note sent back with a rejected tool call. The model reads it, so it
 * says the call did not run and that retrying is not the answer: a bare
 * "rejected" led the agent to retry variations and blame the connection.
 */
export const REJECTION_NOTE =
  "The user's editor declined this tool call, by the user's choice or by the editor's permission policy. " +
  "The call did not run. Do not retry it or a variation of it. Tell the user it was declined and ask how to proceed.";

/** Option ids of a permission request. */
export const ALLOW_ONCE = "allow-once";
export const ALLOW_SESSION = "allow-session";
export const REJECT_ONCE = "reject-once";

/**
 * The options for one confirmation. "Allow always" is scoped to this tool in
 * this session, and its name says so (ACP leaves the scope to the agent).
 */
export function permissionOptions(toolName: string): PermissionOption[] {
  return [
    { optionId: ALLOW_ONCE, name: "Allow once", kind: "allow_once" },
    { optionId: ALLOW_SESSION, name: `Allow ${toolName} for this session`, kind: "allow_always" },
    { optionId: REJECT_ONCE, name: "Reject", kind: "reject_once" },
  ];
}

/**
 * Flatten an ACP prompt into the one message a run takes: text as is, a
 * resource link as its URI, an embedded text resource as a fenced block.
 */
export function promptText(blocks: ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "text":
        parts.push(block.text);
        break;
      case "resource_link":
        parts.push(`[${block.name}](${block.uri})`);
        break;
      case "resource": {
        const r = block.resource;
        if ("text" in r && typeof r.text === "string") {
          parts.push(`File ${r.uri}:\n\`\`\`\n${r.text}\n\`\`\``);
        } else {
          parts.push(`(binary resource ${r.uri} omitted)`);
        }
        break;
      }
      default:
        // image and audio are not advertised; skip anything else.
        break;
    }
  }
  return parts.join("\n\n");
}

interface WireTool {
  tool_call_id?: string;
  tool_name?: string;
  tool_args?: Record<string, unknown>;
  result?: unknown;
  tool_call_error?: boolean;
  requires_confirmation?: boolean;
}

function wireTool(event: StreamEvent): WireTool | null {
  const tool = (event as Record<string, unknown>).tool;
  return typeof tool === "object" && tool !== null ? (tool as WireTool) : null;
}

const TOP_CONTENT: Record<EntityKind, string> = { agent: "RunContent", team: "TeamRunContent" };

/**
 * Translates one run's events into session updates. It keeps the state a
 * turn needs: which tool calls the client has seen (a second sighting is an
 * update, not a new call) and the top-level run id.
 */
export class TurnTranslator {
  readonly announced = new Set<string>();
  runId: string | null = null;
  sessionId: string | null = null;

  constructor(private readonly kind: EntityKind) {}

  /** Session updates for one stream event (often none). */
  updates(event: StreamEvent): SessionUpdate[] {
    const e = event as Record<string, unknown>;
    const name = event.event;
    const runId = typeof e.run_id === "string" ? e.run_id : null;

    if (name === "RunStarted" || name === "TeamRunStarted") {
      const topLevel = this.kind === "agent" ? name === "RunStarted" : name === "TeamRunStarted";
      if (topLevel && this.runId === null && runId) this.runId = runId;
      if (topLevel && typeof e.session_id === "string" && e.session_id) this.sessionId = e.session_id;
      return [];
    }

    if (name === "RunContent" || name === "TeamRunContent") {
      const out: SessionUpdate[] = [];
      const reasoning = e.reasoning_content;
      if (typeof reasoning === "string" && reasoning !== "") {
        out.push({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: reasoning } });
      }
      const text = typeof e.content === "string" ? e.content : e.content != null ? stringify(e.content) : "";
      if (text !== "") {
        // A team member's content is the member's work, not the answer.
        const isAnswer = name === TOP_CONTENT[this.kind] && (this.runId === null || runId === null || runId === this.runId);
        out.push({
          sessionUpdate: isAnswer ? "agent_message_chunk" : "agent_thought_chunk",
          content: { type: "text", text },
        });
      }
      return out;
    }

    if (name === "ReasoningContentDelta") {
      const text = typeof e.reasoning_content === "string" ? e.reasoning_content : "";
      return text ? [{ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } }] : [];
    }

    if (name === "ToolCallStarted" || name === "TeamToolCallStarted") {
      const tool = wireTool(event);
      if (!tool?.tool_call_id || !tool.tool_name) return [];
      return [this.toolStarted(tool.tool_call_id, tool.tool_name, tool.tool_args, tool.requires_confirmation)];
    }

    if (name === "ToolCallCompleted" || name === "TeamToolCallCompleted" || name === "ToolCallError") {
      const tool = wireTool(event);
      if (!tool?.tool_call_id) return [];
      const failed = name === "ToolCallError" || tool.tool_call_error === true;
      const result = stringify(tool.result ?? (failed ? e.error : undefined));
      const update: SessionUpdate = {
        sessionUpdate: "tool_call_update",
        toolCallId: tool.tool_call_id,
        status: failed ? "failed" : "completed",
        ...(result ? { content: textContent(result) } : {}),
        rawOutput: tool.result ?? null,
      };
      if (!this.announced.has(tool.tool_call_id) && tool.tool_name) {
        // Completed without a start event: announce it first.
        return [this.toolStarted(tool.tool_call_id, tool.tool_name, tool.tool_args, tool.requires_confirmation), update];
      }
      return [update];
    }

    return [];
  }

  /** A paused tool: shown as pending before the permission request. */
  pending(te: ToolExecution): SessionUpdate {
    const known = this.announced.has(te.tool_call_id);
    this.announced.add(te.tool_call_id);
    const fields = { ...pendingToolCall(te), status: "pending" as const };
    return known ? { sessionUpdate: "tool_call_update", ...fields } : { sessionUpdate: "tool_call", ...fields };
  }

  private toolStarted(
    id: string,
    name: string,
    args: Record<string, unknown> | undefined,
    requiresConfirmation?: boolean,
  ): SessionUpdate {
    if (this.announced.has(id)) {
      return { sessionUpdate: "tool_call_update", toolCallId: id, status: "in_progress" };
    }
    this.announced.add(id);
    return {
      sessionUpdate: "tool_call",
      toolCallId: id,
      title: toolTitle(name, args),
      kind: toolKind(name, requiresConfirmation === true),
      status: "in_progress",
      rawInput: args ?? {},
    };
  }
}

/** A stored run, as `GET /sessions/{id}/runs` returns it (fields used here). */
export interface StoredRun {
  run_id: string;
  parent_run_id?: string | null;
  status?: string | null;
  run_input?: string | null;
  content?: unknown;
  tools?: Array<Record<string, unknown>> | null;
}

/**
 * Updates that replay a stored conversation for `session/load`: per top-level
 * run, the user's message, its tool calls, and the answer. A paused run's
 * waiting tools replay as pending; the next prompt asks about them.
 */
export function replayUpdates(runs: StoredRun[]): SessionUpdate[] {
  const out: SessionUpdate[] = [];
  for (const run of runs) {
    if (run.parent_run_id) continue;
    if (run.run_input) {
      out.push({ sessionUpdate: "user_message_chunk", content: { type: "text", text: run.run_input } });
    }
    const paused = (run.status ?? "").toUpperCase() === "PAUSED";
    for (const raw of run.tools ?? []) {
      const tool = raw as WireTool & { confirmed?: boolean | null };
      if (!tool.tool_call_id || !tool.tool_name) continue;
      const waiting = paused && tool.requires_confirmation === true && tool.confirmed == null;
      const result = stringify(tool.result);
      out.push({
        sessionUpdate: "tool_call",
        toolCallId: tool.tool_call_id,
        title: toolTitle(tool.tool_name, tool.tool_args),
        kind: toolKind(tool.tool_name, tool.requires_confirmation === true),
        status: waiting ? "pending" : tool.tool_call_error ? "failed" : "completed",
        rawInput: tool.tool_args ?? {},
        ...(result && !waiting ? { content: textContent(result) } : {}),
      });
    }
    const answer = run.content == null ? "" : stringify(run.content);
    if (answer) out.push({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } });
  }
  return out;
}

/** The confirmation-required tools a paused run still waits on. */
export function waitingTools(run: StoredRun): ToolExecution[] {
  return (run.tools ?? []).filter((raw): raw is ToolExecution => {
    const t = raw as Partial<ToolExecution>;
    return (
      typeof t.tool_call_id === "string" &&
      typeof t.tool_name === "string" &&
      t.requires_confirmation === true &&
      t.confirmed == null
    );
  });
}
