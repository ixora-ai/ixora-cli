import { Readable, Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { type AgentOSClient, AgentStream } from "@ibm/agentos-sdk";
import { Command } from "commander";
import { type Backend, createAcpAgent } from "../lib/acp/server.js";
import type { EntityKind, StoredRun } from "../lib/acp/translate.js";
import { buildRunForm, issueCancel } from "../lib/agentos-background.js";
import { getClient, getRunClient, instanceLabel } from "../lib/agentos-client.js";
import { sendContinue } from "../lib/agentos-continue.js";
import { describeError } from "../lib/agentos-errors.js";
import type { CatalogModel } from "../lib/agentos-set-model.js";
import { CLI_NAME, SCRIPT_VERSION } from "../lib/constants.js";

// `ixora acp`: serve one agent or team to an Agent Client Protocol client.
// The client (Zed, a JetBrains IDE, acpx) starts this command and talks ACP
// on stdin/stdout. Requests go to the instance with the CLI's stored
// credential, so the run executes as the signed-in user, exactly like
// `ixora agents run`. The protocol mapping lives in `lib/acp/server.ts`.

function stderr(line: string): void {
  process.stderr.write(`${line}\n`);
}

/** The instance calls the adapter makes, over the CLI's HTTP client. */
export function cliBackend(cmd: Command, kind: EntityKind, id: string): Backend {
  const prefix = `/${kind}s/${encodeURIComponent(id)}`;
  const client = (): AgentOSClient => getClient(cmd);
  const runClient = (): AgentOSClient => getRunClient(cmd);
  return {
    async run({ message, sessionId, model }) {
      if (kind === "team") return runClient().teams.runStream(id, { message, sessionId });
      if (!model) return runClient().agents.runStream(id, { message, sessionId });
      const controller = new AbortController();
      const response = await runClient().requestStream("POST", `${prefix}/runs`, {
        body: buildRunForm({ message, sessionId, model }, { stream: true }),
        signal: controller.signal,
      });
      return AgentStream.fromSSEResponse(response, controller);
    },
    continueRun(runId, options) {
      const payload =
        kind === "agent"
          ? ({ kind: "agent", tools: options.tools } as const)
          : ({ kind: "team", requirements: options.requirements } as const);
      return sendContinue(runClient(), id, runId, payload, { sessionId: options.sessionId, stream: true });
    },
    cancel(runId, sessionId) {
      return issueCancel(client(), kind, id, runId, sessionId);
    },
    async sessionRuns(sessionId) {
      try {
        return (await client().sessions.getRuns(sessionId)) as StoredRun[];
      } catch (err) {
        if ((err as { status?: unknown }).status === 404) return [];
        throw err;
      }
    },
    async listSessions() {
      const page = (await client().sessions.list({
        type: kind,
        componentId: id,
        sortBy: "updated_at",
        sortOrder: "desc",
        limit: 50,
      })) as { data?: Array<Record<string, unknown>> };
      return (page.data ?? []).map((s) => {
        const updated = s.updated_at ?? s.created_at;
        return {
          sessionId: String(s.session_id),
          title: typeof s.session_name === "string" && s.session_name ? s.session_name : null,
          updatedAt:
            typeof updated === "number"
              ? new Date(updated * 1000).toISOString()
              : typeof updated === "string"
                ? updated
                : null,
        };
      });
    },
    async models() {
      const models = await client().request<CatalogModel[]>("GET", "/models");
      return models.map((m) => m.model);
    },
  };
}

export const acpCommand = new Command("acp")
  .description("Serve an agent or team to an Agent Client Protocol client (Zed, JetBrains, acpx) over stdio")
  .option("--agent <id>", "Agent to serve")
  .option("--team <id>", "Team to serve")
  .addHelpText(
    "after",
    `
An ACP client starts this command and speaks JSON-RPC on stdin and stdout.
Sign in first with \`${CLI_NAME} login\`; runs execute as that user.

Examples:
  acpx --agent '${CLI_NAME} acp --agent ibmi-agent' exec 'list the libraries'
  Zed settings.json:
    "agent_servers": { "Ixora": { "type": "custom", "command": "${CLI_NAME}",
                                  "args": ["acp", "--agent", "ibmi-agent"] } }`,
  )
  .action(async (_options, cmd: Command) => {
    const opts = cmd.opts<{ agent?: string; team?: string }>();
    if (Boolean(opts.agent) === Boolean(opts.team)) {
      stderr("Error: give exactly one of --agent <id> or --team <id>.");
      process.exit(1);
    }
    const kind: EntityKind = opts.agent ? "agent" : "team";
    const id = (opts.agent ?? opts.team) as string;

    // Fail fast, on stderr, when the target is wrong or the sign-in is stale:
    // a client shows an agent that exits at once as a failed start.
    let title = id;
    try {
      const info = await getClient(cmd).request<{ name?: string }>("GET", `/${kind}s/${encodeURIComponent(id)}`);
      if (info.name) title = info.name;
    } catch (err) {
      stderr(`Error: cannot serve ${kind} ${id} from ${instanceLabel(cmd)}: ${describeError(err).message}`);
      process.exit(1);
    }

    const app = createAcpAgent({
      kind,
      id,
      title,
      version: SCRIPT_VERSION,
      backend: cliBackend(cmd, kind, id),
      log: stderr,
    });
    const stream = ndJsonStream(
      Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
      Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
    );
    stderr(`ixora acp: serving ${kind} ${id} from ${instanceLabel(cmd)}`);
    const connection = app.connect(stream);
    await connection.closed;
    process.exit(0);
  });
