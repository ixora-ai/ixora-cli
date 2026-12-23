/**
 * Each agent as it stands for the caller, one row per agent: the connections
 * its sources run on, the model it resolves to, its approval mode, and whether
 * it can run. `ixora status`
 * and `ixora agents list` print the rows; `ixora agents get` has the detail.
 */
import type { AgentOSClient } from "@ibm/agentos-sdk";
import chalk from "chalk";
import { isNotFoundError } from "./agentos-errors.js";
import type { AgentRuntime } from "./agent-runtime.js";
import { fetchPage } from "./catalog-page.js";
import type { ConnectionView } from "./connection-document.js";
import { parseModelId } from "./models.js";

export interface AgentOverview {
  id: string;
  name: string;
  /** The connection each source runs on, `shop: shop_ro, orders: shop_rw`; `-` without sources. */
  runs_as: string;
  model: string;
  /** The approval mode, `confirm` or `bypass`; `-` when the agent has no runtime view. */
  approval: string;
  /** `ready`, `not runnable`, with `· override` when a person may override its connections and `· 2 schedules` when it has any. */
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
    return (await client.request<AgentRuntime[]>("GET", "/agents:runtime")).map(withRuntime);
  } catch (err) {
    if (!isNotFoundError(err)) throw err;
    return (await client.agents.list()).map((agent) => ({ agent, runtime: null }));
  }
}

/** One page of {@link fetchAgentsWithRuntime}. */
export async function fetchAgentsPage(
  client: AgentOSClient,
  page: number,
  limit: number,
): Promise<AgentWithRuntime[]> {
  try {
    return (await fetchPage<AgentRuntime>(client, "/agents:runtime", page, limit)).items.map(withRuntime);
  } catch (err) {
    if (!isNotFoundError(err)) throw err;
    const { items } = await fetchPage<ListedAgent>(client, "/agents", page, limit);
    return items.map((agent) => ({ agent, runtime: null }));
  }
}

function withRuntime(runtime: AgentRuntime): AgentWithRuntime {
  return {
    agent: { id: runtime.id, name: runtime.name, description: runtime.description ?? null },
    runtime,
  };
}

/** The connection each source runs on: its name alone for one source, `source: name` for several. */
export function runsAs(runtime: AgentRuntime): string {
  const sources = runtime.sources ?? [];
  if (sources.length === 0) return "-";
  const each = sources.map((s) => s.connection?.name ?? "no connection");
  if (each.length === 1) return each[0] as string;
  return sources.map((s, i) => `${s.name}: ${each[i]}`).join(", ");
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

export function agentState(runtime: AgentRuntime): string {
  let state = runtime.runnable ? "ready" : "not runnable";
  if (runtime.override_available) state += " · override";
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
 *   * an agent that cannot run: a source's connection is gone or its owner is
 *     disabled, or it was applied before its sources were stored (a manifest
 *     agent), or it uses IBM i tools without a sources: block (a Studio or
 *     code agent)
 *   * a model an agent resolves to whose provider has no key
 *     (`providers` null: the caller may not read them, so skip)
 */
export function findAttention(input: { runtimes: AgentRuntime[]; providers: ProviderKey[] | null }): Attention[] {
  const out: Attention[] = [];

  // Agents with the same problem and fix share one line.
  const notRunnable = new Map<string, Attention>();
  for (const rt of input.runtimes) {
    if (rt.runnable) continue;
    const item = runFix(rt);
    const key = `${item.problem}\n${item.fix}`;
    const same = notRunnable.get(key);
    if (same) same.subject = `${same.subject}, ${rt.id}`;
    else notRunnable.set(key, item);
  }
  out.push(...notRunnable.values());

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
 * Why an agent cannot run, and the fix. A Studio or code-defined agent that
 * cannot run has IBM i tools and no sources. No manifest can take a
 * code-defined agent's id, so its fix names another id. A manifest agent needs
 * an apply: it was applied as ixora/v2 or before its sources were stored, or a
 * source's connection is gone or its owner is disabled.
 */
function runFix(rt: AgentRuntime): Attention {
  if (rt.source === "stored" || rt.source === "code") {
    return {
      subject: rt.id,
      problem: "not runnable: it uses IBM i tools without a sources: block",
      fix:
        rt.source === "code"
          ? "write it as an ixora/v3 manifest under another id, remove the code-defined agent from its pack, and apply the manifest: ixora agents apply <manifest>"
          : "write it as an ixora/v3 manifest and apply it: ixora agents apply <manifest>",
    };
  }
  return {
    subject: rt.id,
    problem: "not runnable: its manifest needs an apply, or a source's connection is gone or its owner disabled",
    fix: "ixora agents apply <manifest> --connection <source>=<name>",
  };
}

/** The connections `owner` added that no agent uses (agent-owned ones aside): nothing runs on them. */
export function unusedConnections(connections: ConnectionView[], owner: string): string[] {
  return connections
    .filter((c) => c.agent === null && c.owner === owner && (c.used_by?.length ?? 0) === 0)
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
