import chalk from "chalk";
import { Command } from "commander";
import { probeHealth, readServerInfo, type ServerInfo } from "../commands/instances-info.js";
import {
  fetchAgentsWithRuntime,
  findAttention,
  approvalCell,
  overviewRow,
  stateText,
  unusedConnections,
  type Attention,
  type ProviderKey,
} from "../lib/agent-overview.js";
import type { AgentRuntime } from "../lib/agent-runtime.js";
import type { ConnectionView } from "../lib/connection-document.js";
import { getBaseUrl, getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { getAgentOSContext } from "../lib/agentos-context.js";
import { handleError } from "../lib/agentos-errors.js";
import {
  getOutputFormat,
  isWideOutput,
  printJson,
  writeError,
  writeTable,
} from "../lib/agentos-output.js";
import { CLI_NAME } from "../lib/constants.js";
import type { DefaultApproval } from "../lib/approval-mode.js";

// `ixora status`: where you stand on one instance. The server and who you are
// on it, the instance's default approval mode, the knowledge bases' embedding
// model, each agent with the IBM i user
// it runs as for you, its model, its approval mode and whether it can run, and what needs your attention with the command that
// fixes it. `ixora instances info` lists everything on the instance.

/** Per-request timeout for the health and /info probes unless `--timeout` says otherwise. */
const PROBE_TIMEOUT_SECONDS = 15;

/** `GET /auth/me`, the fields shown. */
interface Me {
  name: string;
  kind: string;
  role: string;
  default_connection: string | null;
}

/** `GET /models/embedder`: the knowledge bases' embedding model. */
interface Embedder {
  model: string;
  dimensions: number | null;
}

/** A section the caller may not read (403) or the server lacks (404, or 405 when
 * an older server has the path for another method): null, not a failure. */
function optional<T>(load: Promise<T>): Promise<T | null> {
  return load.catch((err: unknown) => {
    const status = (err as { status?: unknown } | null)?.status;
    if (status === 403 || status === 404 || status === 405) return null;
    throw err;
  });
}

export const statusCommand = new Command("status")
  .description(
    "Show where you stand on the instance: who you are, each agent and the IBM i user it runs as for you, and what needs attention",
  )
  .action(async (_options, cmd: Command) => {
    try {
      const globals = cmd.optsWithGlobals();
      const timeout = typeof globals.timeout === "number" ? globals.timeout : PROBE_TIMEOUT_SECONDS;
      const baseUrl = getBaseUrl(cmd);
      const client = getClient(cmd);
      // Everything is read at once, health included: a round trip each saved
      // over a WAN. An instance that is not answering is reported as that, not
      // as whichever read failed first.
      const healthRead = probeHealth(baseUrl, timeout);
      const reads = Promise.all([
        readServerInfo({ ...getAgentOSContext(), baseUrl }, timeout).catch((): ServerInfo | null => null),
        optional(client.request<Me>("GET", "/auth/me")),
        fetchAgentsWithRuntime(client),
        optional(client.teams.list()),
        optional(client.workflows.list()),
        optional(client.request<ConnectionView[]>("GET", "/connections")),
        optional(client.request<ProviderKey[]>("GET", "/model-providers")),
        optional(client.request<DefaultApproval>("GET", "/approval-mode")),
        optional(client.request<Embedder>("GET", "/models/embedder")),
      ]);
      reads.catch(() => {});
      const health = await healthRead;
      if (!health.reachable) {
        writeError(`${instanceLabel(cmd)} (${baseUrl}) is not answering: ${health.error ?? "unknown error"}`);
        process.exit(2);
      }
      const [server, me, agents, teams, workflows, connections, providers, approval, embedder] = await reads;
      const rows = agents.map(({ agent, runtime }) => overviewRow(agent, runtime));
      const known = agents.map((a) => a.runtime).filter((rt): rt is AgentRuntime => rt !== null);
      const attention = findAttention({ runtimes: known, me, connections, providers });
      const unused = connections ? unusedConnections(connections) : [];

      const summary = {
        instance: { id: getAgentOSContext().instanceId ?? null, url: baseUrl },
        server: {
          status: health.status,
          latency_ms: health.latency_ms,
          version: server?.os_version ?? null,
        },
        you: me && { name: me.name, kind: me.kind, role: me.role, default_connection: me.default_connection },
        approval_default: approval,
        embedder,
        agents: rows,
        teams: teams?.map((t) => t.id ?? "") ?? null,
        workflows: workflows?.map((w) => w.id ?? "") ?? null,
        attention,
        unused_connections: unused,
      };

      if (getOutputFormat(cmd) !== "table") {
        printJson(summary);
        return;
      }

      const out = (line = ""): void => {
        process.stdout.write(`${line}\n`);
      };
      const label = (text: string): string => chalk.dim(text.padEnd(9));
      const statusWord = health.ok ? chalk.green(health.status ?? "ok") : chalk.red(health.status ?? "unknown");
      out();
      out(`${chalk.bold(instanceLabel(cmd))}  ${chalk.dim(baseUrl)}`);
      out(
        `${label("Server")}${[server?.os_version ?? "version unknown", statusWord, `${health.latency_ms} ms`].join(" · ")}`,
      );
      out(`${label("You")}${youText(me)}`);
      if (approval) out(`${label("Approval")}${approvalDefaultText(approval)}`);
      if (embedder) out(`${label("Embedder")}${embedderText(embedder)}`);

      heading("AGENTS", rows.length);
      if (rows.length === 0) {
        out("  (none)");
      } else {
        await writeTable(
          rows as unknown as Record<string, unknown>[],
          {
            columns: ["ID", "RUNS AS", "MODEL", "APPROVALS", "STATE"],
            keys: ["id", "runs_as", "model", "approval", "state"],
            hints: {
              id: { protected: true },
              runs_as: { overflow: "truncate-middle" },
              approval: { format: approvalCell },
              state: { format: (v) => stateText(String(v ?? "")) },
            },
          },
          isWideOutput(cmd),
        );
      }
      if (teams?.length) out(`\n${label("Teams")}${teams.map((t) => t.id ?? "").join(", ")}`);
      if (workflows?.length) out(`${label("Workflows")}${workflows.map((w) => w.id ?? "").join(", ")}`);

      renderAttention(attention);
      if (unused.length > 0) {
        out(chalk.dim(`Not used by any agent: ${unused.join(", ")} (not bound, not your default)`));
      }
      const id = getAgentOSContext().instanceId;
      out(chalk.dim(`Everything on the instance: ${CLI_NAME} instances info${id ? ` ${id}` : ""}`));
      out();
      if (!health.ok) process.exit(1);
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

function heading(title: string, count?: number): void {
  const suffix = typeof count === "number" ? ` (${count})` : "";
  process.stdout.write(`\n${chalk.bold.cyan(title + suffix)}\n`);
}

/** `admin (admin) · default connection devuser@acmedev`, or a service account and its owner. */
function youText(me: Me | null): string {
  if (!me) return chalk.dim("unknown (the instance would not say)");
  const who =
    me.kind === "service_account" ? `service account (owner ${me.name})` : `${me.name} (${me.role})`;
  const conn = me.default_connection
    ? `default connection ${me.default_connection}`
    : chalk.yellow("no default connection");
  return `${who} · ${conn}`;
}

/** `instance default confirm (nothing set)`, or bypass in yellow. */
function approvalDefaultText(approval: DefaultApproval): string {
  const mode = approval.mode === "bypass" ? chalk.yellow(approval.mode) : approval.mode;
  const note = approval.source === "builtin" ? "nothing set" : "set by an admin";
  return `instance default ${mode} ${chalk.dim(`(${note}; an agent's own setting wins)`)}`;
}

/** `ollama:nomic-embed-text (768 dimensions) · knowledge bases`. */
function embedderText(embedder: Embedder): string {
  const dims = embedder.dimensions === null ? "" : ` (${embedder.dimensions} dimensions)`;
  return `${embedder.model}${dims} ${chalk.dim("· knowledge bases")}`;
}

function renderAttention(items: Attention[]): void {
  if (items.length === 0) {
    process.stdout.write(`\n${chalk.green("✓")} Nothing needs attention.\n`);
    return;
  }
  heading("NEEDS ATTENTION", items.length);
  for (const item of items) {
    process.stdout.write(`  ${chalk.yellow("!")} ${chalk.bold(item.subject)}  ${item.problem}\n`);
    if (item.fix) process.stdout.write(`    ${chalk.dim("→")} ${item.fix}\n`);
  }
}
