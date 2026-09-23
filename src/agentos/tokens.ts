import { Command, InvalidArgumentError, Option } from "commander";
import { formatTimestamp, jsonBody } from "../lib/agentos-admin.js";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { handleError } from "../lib/agentos-errors.js";
import { parsePositiveInt } from "../lib/agentos-options.js";
import {
  getOutputFormat,
  outputDetail,
  outputList,
  printJson,
  reportMutation,
  writeSuccess,
} from "../lib/agentos-output.js";

// `ixora tokens` — access tokens for the instance's users
// (`/auth/tokens`), and `ixora whoami` (`/auth/me`). A user (principal) is a
// name with a role; tokens belong to users, so revoking one never touches the
// user's connections. A new token is shown once: the server keeps its hash.

const PRINCIPAL_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type JsonObject = Record<string, unknown>;

/** `POST /auth/tokens`: the only response that carries the token itself. */
interface IssuedToken {
  token: string;
  id: string;
  user: string;
  role: string;
  prefix: string;
  expires_at: string | null;
}

/** A `GET /auth/tokens` row (no hash, no token). */
interface TokenInfo {
  id: string;
  user: string;
  role: string;
  label: string;
  prefix: string;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
}

/** `GET /auth/me`; `token` is null when the instance runs without auth. */
interface Me {
  name: string;
  role: string;
  /** The user's default connection on this instance (`ixora connections default`). */
  default_connection: string | null;
  token: {
    id: string;
    label: string;
    prefix: string;
    expires_at: string | null;
  } | null;
}

interface CreateOptions {
  user: string;
  role?: string;
  label?: string;
  expiresInDays?: number;
  /** false with --no-expiry. */
  expiry: boolean;
}

function parsePrincipalName(value: string): string {
  if (!PRINCIPAL_NAME.test(value)) {
    throw new InvalidArgumentError(
      "Use up to 64 lowercase letters, digits, '.', '_' or '-', starting with a letter or digit.",
    );
  }
  return value;
}

function parseTokenId(value: string): string {
  if (!UUID.test(value)) {
    throw new InvalidArgumentError(
      "Expected a token ID (a UUID from `ixora tokens list`).",
    );
  }
  return value;
}

function expiry(expiresAt: string | null): string {
  return formatTimestamp(expiresAt, "never");
}

function tokenStatus(token: TokenInfo): string {
  if (token.revoked_at) return "revoked";
  if (token.expires_at && Date.parse(token.expires_at) <= Date.now()) {
    return "expired";
  }
  return "active";
}

export const tokensCommand = new Command("tokens").description(
  "Manage access tokens for the instance's users (create and list: admin only)",
);

tokensCommand
  .command("create")
  .description("Create a token for a user (creates the user if new); shown once")
  .requiredOption("--user <name>", "User the token authenticates as", parsePrincipalName)
  .addOption(
    new Option("--role <role>", "Role for a new user (default: member)").choices([
      "member",
      "admin",
    ]),
  )
  .option("--label <label>", "What the token is for (default: cli)")
  .addOption(
    new Option("--expires-in-days <n>", "Days until the token expires (default: 90)")
      .argParser(parsePositiveInt)
      .conflicts("expiry"),
  )
  .option("--no-expiry", "The token never expires")
  .action(async (_options, cmd: Command) => {
    try {
      const opts = cmd.optsWithGlobals<CreateOptions>();
      const body: JsonObject = { user: opts.user };
      if (opts.role) body.role = opts.role;
      if (opts.label) body.label = opts.label;
      if (!opts.expiry) body.expires_in_days = null;
      else if (opts.expiresInDays !== undefined) {
        body.expires_in_days = opts.expiresInDays;
      }

      const issued = await getClient(cmd).request<IssuedToken>(
        "POST",
        "/auth/tokens",
        jsonBody(body),
      );
      if (getOutputFormat(cmd) !== "table") {
        printJson(issued);
        return;
      }
      process.stdout.write(`${issued.token}\n`);
      writeSuccess(
        `Created token ${issued.id} for ${issued.user} (${issued.role}) on ${instanceLabel(cmd)}, expires ${expiry(issued.expires_at)}. It is shown only once: store it now.`,
      );
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

tokensCommand
  .command("list")
  .description("List access tokens (never the tokens themselves)")
  .option("--user <name>", "Only this user's tokens", parsePrincipalName)
  .action(async (_options, cmd: Command) => {
    try {
      const user = cmd.optsWithGlobals().user as string | undefined;
      const tokens = await getClient(cmd).request<TokenInfo[]>(
        "GET",
        user ? `/auth/tokens?user=${encodeURIComponent(user)}` : "/auth/tokens",
      );
      const rows =
        getOutputFormat(cmd) === "table"
          ? tokens.map((t) => ({
              id: t.id,
              user: t.user,
              role: t.role,
              label: t.label,
              prefix: t.prefix,
              status: tokenStatus(t),
              expires: expiry(t.expires_at),
              last_used: formatTimestamp(t.last_used_at, "never"),
            }))
          : (tokens as unknown as JsonObject[]);
      outputList(cmd, rows, {
        columns: ["ID", "USER", "ROLE", "LABEL", "PREFIX", "STATUS", "EXPIRES", "LAST USED"],
        keys: ["id", "user", "role", "label", "prefix", "status", "expires", "last_used"],
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

tokensCommand
  .command("revoke")
  .argument("<id>", "Token ID (from `ixora tokens list`)", parseTokenId)
  .description("Revoke a token (admins: any token; users: their own)")
  .action(async (id: string, _options, cmd: Command) => {
    try {
      await getClient(cmd).request("DELETE", `/auth/tokens/${id}`);
      reportMutation(cmd, { id, action: "revoked" }, `Revoked token ${id} on ${instanceLabel(cmd)}`);
    } catch (err) {
      handleError(err, {
        resource: "Token",
        identifier: id,
        listCommand: "ixora tokens list",
        ...urlContext(cmd),
      });
    }
  });

export const whoamiCommand = new Command("whoami")
  .description("Show the user and token this CLI authenticates as")
  .action(async (_options, cmd: Command) => {
    try {
      const me = await getClient(cmd).request<Me>("GET", "/auth/me");
      if (getOutputFormat(cmd) !== "table") {
        outputDetail(cmd, me as unknown as JsonObject, { labels: [], keys: [] });
        return;
      }
      outputDetail(
        cmd,
        {
          name: me.name,
          role: me.role,
          default_connection:
            me.default_connection ?? "(none: set one with `ixora connections default <name>`)",
          token: me.token
            ? `${me.token.label} (${me.token.prefix}…)`
            : "(none: the instance does not require tokens)",
          token_id: me.token?.id ?? "",
          expires: me.token ? expiry(me.token.expires_at) : "",
        },
        {
          labels: ["User", "Role", "Default connection", "Token", "Token ID", "Expires"],
          keys: ["name", "role", "default_connection", "token", "token_id", "expires"],
        },
      );
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });
