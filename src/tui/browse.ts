import { spawnSync } from "node:child_process";
import type { AgentOSClient } from "@worksofadam/agentos-sdk";
import type { Command } from "commander";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { describeError } from "../lib/agentos-errors.js";
import { getOutputFormat, writeError } from "../lib/agentos-output.js";
import type { SessionQuery, TraceQuery } from "./sources.js";

// `sessions browse` / `traces browse`: the command side. Ink, React and the
// browser load only after the terminal check passes.

type Browse =
  | { kind: "sessions"; query: SessionQuery }
  | { kind: "traces"; query: TraceQuery };

function copyToClipboard(text: string): boolean {
  if (process.platform !== "darwin") return false;
  return spawnSync("pbcopy", { input: text }).status === 0;
}

async function signedInAs(client: AgentOSClient): Promise<string | undefined> {
  try {
    const me = await client.request<{ user_id?: string }>("GET", "/auth/me");
    return me.user_id;
  } catch {
    return undefined; // an instance without auth has no /auth/me
  }
}

export async function runBrowse(cmd: Command, browse: Browse): Promise<void> {
  // `-o table` makes getOutputFormat say "table" even when stdout is piped.
  if (getOutputFormat(cmd) !== "table" || !process.stdin.isTTY || !process.stdout.isTTY) {
    writeError(`browse needs a terminal; use 'ixora ${browse.kind} list -o json'`);
    process.exitCode = 1;
    return;
  }
  const client = getClient(cmd);
  const [{ startBrowser }, { sessionsSource, tracesSource }] = await Promise.all([
    import("./browser.js"),
    import("./sources.js"),
  ]);
  const shared = {
    instance: instanceLabel(cmd),
    user: () => signedInAs(client),
    copy: copyToClipboard,
    describeError: (err: unknown) => describeError(err, urlContext(cmd)).message,
  };
  if (browse.kind === "sessions") {
    await startBrowser({ ...shared, source: sessionsSource(client, browse.query) });
  } else {
    await startBrowser({ ...shared, source: tracesSource(client, browse.query) });
  }
  // Row enrichment may still be in flight; don't wait out its timeouts.
  process.exit(0);
}
