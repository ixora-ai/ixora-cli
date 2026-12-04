import { createPublicKey, type JsonWebKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { Command, InvalidArgumentError, Option } from "commander";
import { confirmPrompt, formatMinute, isPromptCancellation, jsonBody } from "../lib/agentos-admin.js";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { ConfigError, handleError } from "../lib/agentos-errors.js";
import { getOutputFormat, outputDetail, reportMutation } from "../lib/agentos-output.js";
import { canPick } from "../lib/agentos-pick.js";
import { CLI_NAME } from "../lib/constants.js";

// `ixora control-plane` (admin): connect the instance to agno's control plane,
// os.agno.com, so people signed in there use the instance as their own Ixora
// user. The link is the email: an os.agno.com account signs in as the Ixora
// user whose email matches (`ixora users invite <email>`, `ixora users edit
// <name> --email`). The connection is stored in the instance and takes effect
// at the next request: no restart.

/** `GET|PUT /auth/control-plane`. */
interface Status {
  connected: boolean;
  os_id: string | null;
  fingerprint: string | null;
  join_mode: "invite" | "auto" | null;
  connected_by: string | null;
  connected_at: string | null;
}

const PATH = "/auth/control-plane";

// os.agno.com shows an OS's public key once as PEM and offers it as a JWKS
// download. The instance stores PEM, so a JWKS (or a single JWK) holding one
// RSA public key becomes PEM here.
function readPublicKey(path: string): string {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new InvalidArgumentError(`Cannot read ${path}.`);
  }
  if (text.includes("BEGIN PUBLIC KEY")) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new InvalidArgumentError(
      `${path} holds no public key. Give the JWKS file os.agno.com downloads for the OS (Settings → Security), or the PEM key it shows.`,
    );
  }
  const set = parsed as { keys?: unknown };
  const keys = (Array.isArray(set.keys) ? set.keys : [parsed]) as JsonWebKey[];
  if (keys.length !== 1) {
    throw new InvalidArgumentError(`${path} holds ${keys.length} keys. Give a JWKS file with the one key of the OS.`);
  }
  const [jwk] = keys;
  if (jwk?.kty !== "RSA" || typeof jwk.n !== "string" || typeof jwk.e !== "string") {
    throw new InvalidArgumentError(`${path} holds no RSA public key.`);
  }
  if ("d" in jwk || "p" in jwk || "q" in jwk) {
    throw new InvalidArgumentError(`${path} holds a private key. Give the public key os.agno.com shows for the OS.`);
  }
  try {
    return createPublicKey({ key: jwk, format: "jwk" }).export({ type: "spki", format: "pem" }).toString();
  } catch {
    throw new InvalidArgumentError(`${path} holds no valid RSA public key.`);
  }
}

function statusLines(s: Status): Record<string, unknown> {
  return {
    connected: s.connected ? "yes" : "no",
    os_id: s.os_id ?? "-",
    fingerprint: s.fingerprint ?? "-",
    join_mode: s.join_mode ?? "-",
    connected_by: s.connected_by ?? "-",
    connected_at: s.connected_at ? `${formatMinute(s.connected_at)} UTC` : "-",
  };
}

export const controlPlaneCommand = new Command("control-plane").description(
  "Connect the instance to os.agno.com, so people signed in there use it as their own Ixora user (admin)",
);

controlPlaneCommand
  .command("connect")
  .description("Connect os.agno.com: its tokens for the AgentOS sign people in by email. Takes effect without a restart")
  .requiredOption("--os-id <id>", "The AgentOS id in os.agno.com (the OS's settings)")
  .requiredOption(
    "--public-key-file <path>",
    "The OS's public key from os.agno.com (Settings → Security): the JWKS file it downloads, or the PEM key it shows",
    readPublicKey,
  )
  .addOption(
    new Option("--join <mode>", "invite: only invited emails sign in; auto: any org member becomes a user with the default role")
      .choices(["invite", "auto"])
      .default("invite"),
  )
  .action(async (_options, cmd: Command) => {
    try {
      const opts = cmd.opts<{ osId: string; publicKeyFile: string; join: "invite" | "auto" }>();
      const status = await getClient(cmd).request<Status>(
        "PUT",
        PATH,
        jsonBody({ os_id: opts.osId, public_key: opts.publicKeyFile, join_mode: opts.join }),
      );
      const who =
        status.join_mode === "auto"
          ? "Any member of the os.agno.com org can sign in; a new email becomes a user with the default role."
          : `Only users with a matching email sign in: \`${CLI_NAME} users invite <email>\` or \`${CLI_NAME} users edit <name> --email <email>\`.`;
      reportMutation(
        cmd,
        status as unknown as Record<string, unknown>,
        [
          `Connected ${instanceLabel(cmd)} to os.agno.com AgentOS ${status.os_id} (key ${status.fingerprint}).`,
          `  ${who}`,
          "  Admins sign in there only after `" + CLI_NAME + " users edit <name> --allow-control-plane`.",
        ].join("\n"),
      );
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

controlPlaneCommand
  .command("status")
  .description("Show whether the instance is connected to os.agno.com, and to which AgentOS and key")
  .action(async (_options, cmd: Command) => {
    try {
      const status = await getClient(cmd).request<Status>("GET", PATH);
      if (getOutputFormat(cmd) !== "table") {
        outputDetail(cmd, status as unknown as Record<string, unknown>, { labels: [], keys: [] });
        return;
      }
      outputDetail(cmd, statusLines(status), {
        labels: ["Connected", "AgentOS id", "Key fingerprint", "Join mode", "Connected by", "Connected at"],
        keys: ["connected", "os_id", "fingerprint", "join_mode", "connected_by", "connected_at"],
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

controlPlaneCommand
  .command("disconnect")
  .description("Disconnect os.agno.com; everyone signed in there is signed out. Emails stay for a reconnect")
  .option("--yes", "Disconnect without the confirmation prompt")
  .action(async (_options, cmd: Command) => {
    try {
      if (!cmd.opts<{ yes?: boolean }>().yes) {
        if (!canPick(cmd)) {
          throw new ConfigError("No terminal to confirm in. Pass --yes to disconnect without a prompt.");
        }
        if (!(await confirmPrompt(`Disconnect ${instanceLabel(cmd)} from os.agno.com and sign everyone out there?`))) {
          process.stderr.write("Nothing changed.\n");
          return;
        }
      }
      const result = await getClient(cmd).request<{ revoked_sign_in_keys: number }>("DELETE", PATH);
      reportMutation(
        cmd,
        result,
        `Disconnected ${instanceLabel(cmd)} from os.agno.com; signed out ${result.revoked_sign_in_keys} os.agno.com sign-in(s).`,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, urlContext(cmd));
    }
  });
