/**
 * Each agent as it stands for the caller, one row per agent: the IBM i user it
 * runs as, the model it resolves to, its approval mode, and whether it can run. `ixora status`
 * and `ixora agents list` print the rows; `ixora agents get` has the detail.
 */
import type { AgentOSClient } from "@ibm/agentos-sdk";
import chalk from "chalk";
import { isNotFoundError } from "./agentos-errors.js";
import { bindCommandFor, type AgentRuntime } from "./agent-runtime.js";
import type { ConnectionView } from "./connection-document.js";
import { parseModelId } from "./models.js";

export interface AgentOverview {
  id: string;
  name: string;
  /** `devuser@acmedev (your default)`, `no connection`, `no IBM i`; per slot when there are several. */
  runs_as: string;
  model: string;
  /** The approval mode, `confirm` or `bypass`; `-` when the agent has no runtime view. */
  approval: string;
  /** `ready`, `not runnable`, with `· 2 schedules` when it has any. */
  state: string;
  runnable: boolean | null;
}

/** An agent as `GET /agents` lists it, the fields read here. */
export interface ListedAgent {
  id?: string | null;
  name?: string | null;
  description?: string | null;
  model?: { model?: string | null; provider?: string | null } | null;
}

/** Something the caller should act on, and the command that does it. */
export interface Attention {
  subject: string;
  problem: string;
  fix: string | null;
}

/** An agent and the caller's runtime view of it; null where the instance has none. */
export interface AgentWithRuntime {
  agent: ListedAgent;
  runtime: AgentRuntime | null;
}

/**
 * Every agent with its runtime view, in `GET /agents` order, in one request:
 * `GET /agents:runtime`. An instance without that route (plain agno, a
 * workspace) lists its agents with no runtime view.
 */
export async function fetchAgentsWithRuntime(client: AgentOSClient): Promise<AgentWithRuntime[]> {
  try {
    const views = await client.request<AgentRuntime[]>("GET", "/agents:runtime");
    return views.map((runtime) => ({
      agent: { id: runtime.id, name: runtime.name, description: runtime.description ?? null },
      runtime,
    }));
  } catch (err) {
    if (!isNotFoundError(err)) throw err;
    return (await client.agents.list()).map((agent) => ({ agent, runtime: null }));
  }
}

/** Who the agent runs as for the caller, slot by slot. */
export function runsAs(runtime: AgentRuntime): string {
  if (runtime.profiles.length === 0) return "no IBM i";
  const each = runtime.profiles.map((row) => {
    if (!row.effective) return "no connection";
    const note = row.effective.via === "default" ? " (your default)" : "";
    return `${row.effective.connection.name}${note}`;
  });
  if (each.length === 1) return each[0] as string;
  return runtime.profiles.map((row, i) => `${row.slot}: ${each[i]}`).join(", ");
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

export function agentState(runtime: AgentRuntime): string {
  const state = runtime.runnable ? "ready" : "not runnable";
  const schedules = runtime.schedules.length;
  return schedules > 0 ? `${state} · ${plural(schedules, "schedule")}` : state;
}

export function overviewRow(agent: ListedAgent, runtime: AgentRuntime | null): AgentOverview {
  const id = agent.id ?? runtime?.id ?? "";
  const name = agent.name ?? runtime?.name ?? "";
  if (!runtime) {
    return {
      id,
      name,
      runs_as: "-",
      model: agent.model?.model ?? "-",
      approval: "-",
      state: "-",
      runnable: null,
    };
  }
  return {
    id,
    name,
    runs_as: runsAs(runtime),
    model: runtime.model.id ?? "(none)",
    approval: runtime.approval.mode,
    state: agentState(runtime),
    runnable: runtime.runnable,
  };
}

/** A stored provider as `GET /model-providers` lists it, the fields read here. */
export interface ProviderKey {
  name: string;
  active: boolean;
  has_key: boolean;
}

/** Providers agno reaches without a stored key. */
const KEYLESS_PROVIDERS = new Set(["ollama"]);

/**
 * What needs the caller's attention, most urgent first:
 *   * an agent they cannot run: a profile with no connection for them
 *   * an agent with schedules a profile keeps from running (schedules never
 *     use a default connection)
 *   * a model an agent resolves to whose provider has no key
 *     (`providers` null: the caller may not read them, so skip)
 */
export function findAttention(input: {
  runtimes: AgentRuntime[];
  me: { default_connection: string | null } | null;
  connections: ConnectionView[] | null;
  providers: ProviderKey[] | null;
}): Attention[] {
  const out: Attention[] = [];
  const hasConnections = (input.connections?.length ?? 0) > 0;

  // Agents with the same problem and fix share one line.
  const notRunnable = new Map<string, Attention>();
  for (const rt of input.runtimes) {
    if (rt.runnable) continue;
    const unbound = rt.profiles.filter((row) => !row.effective).map((row) => row.slot);
    const what =
      rt.profiles.length === 1 ? "no connection to run as" : `no connection for ${unbound.join(", ")}`;
    const item = { subject: rt.id, problem: `not runnable: ${what}`, fix: runFix(rt, input.me, hasConnections) };
    const key = `${item.problem}\n${item.fix}`;
    const same = notRunnable.get(key);
    if (same) same.subject = `${same.subject}, ${rt.id}`;
    else notRunnable.set(key, item);
  }
  out.push(...notRunnable.values());

  for (const rt of input.runtimes) {
    if (rt.schedules.length === 0 || rt.schedulable) continue;
    out.push({
      subject: rt.id,
      problem: `${plural(rt.schedules.length, "schedule")} cannot run: schedules need every profile bound`,
      fix: rt.can_bind ? bindCommandFor(rt.id, rt.profiles) : "ask the agent's owner or an admin to bind it",
    });
  }

  if (input.providers) {
    const keyed = new Set(input.providers.filter((p) => p.active && p.has_key).map((p) => p.name));
    const users = new Map<string, string[]>();
    for (const rt of input.runtimes) {
      if (!rt.model.id) continue;
      const provider = parseModelId(rt.model.id)?.provider;
      if (!provider || keyed.has(provider) || KEYLESS_PROVIDERS.has(provider)) continue;
      users.set(rt.model.id, [...(users.get(rt.model.id) ?? []), rt.id]);
    }
    for (const [model, agents] of users) {
      const provider = parseModelId(model)?.provider ?? model;
      out.push({
        subject: model,
        problem: `provider ${provider} has no key (used by ${agents.join(", ")})`,
        fix: `ixora models providers add ${provider}`,
      });
    }
  }
  return out;
}

/**
 * The one fix for an agent the caller cannot run: its owner or an admin binds
 * it for everyone; anyone else runs it on their own default connection.
 */
function runFix(
  rt: AgentRuntime,
  me: { default_connection: string | null } | null,
  hasConnections: boolean,
): string | null {
  if (rt.can_bind) return bindCommandFor(rt.id, rt.profiles);
  if (me && !me.default_connection && hasConnections) return "ixora connections default <name>";
  return "ixora connections add";
}

/** Your connections no agent uses and that are not your default: nothing runs on them. */
export function unusedConnections(connections: ConnectionView[]): string[] {
  return connections
    .filter((c) => !c.is_default && (c.used_by?.length ?? 0) === 0)
    .map((c) => c.name);
}

/** APPROVALS in a table: bypass in yellow. */
export function approvalCell(value: unknown): string {
  return value === "bypass" ? chalk.yellow("bypass") : String(value ?? "");
}

/** STATE in a table: ready in green, not runnable in red. */
export function stateText(state: string): string {
  if (state.startsWith("ready")) return state.replace("ready", chalk.green("ready"));
  if (state.startsWith("not runnable")) return state.replace("not runnable", chalk.red("not runnable"));
  return state;
}
