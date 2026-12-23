import { Argument, Command, Option } from "commander";
import { confirmPrompt, isPromptCancellation, jsonBody } from "../lib/agentos-admin.js";
import { getBaseUrl, getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { ConfigError, handleError } from "../lib/agentos-errors.js";
import { printJson, writeError, writeSuccess } from "../lib/agentos-output.js";
import { canPick } from "../lib/agentos-pick.js";
import { CLI_NAME } from "../lib/constants.js";
import { mcpToolsCommand } from "./mcp-tools.js";
import { ADMIN_SCOPE, isPrivileged, listRoles, pickRole, plural, type Role } from "./roles.js";
import {
  allowPrivilegedHelp,
  type CreatedServiceAccount,
  expiresText,
  parseAccountName,
  parseDays,
  privilegedRefusal,
} from "./service-accounts.js";

// `ixora mcp add`: connect an MCP client to an instance's `/mcp` endpoint. It
// mints a service account that holds the chosen role and prints the client's
// configuration with the token inline. The configuration goes to stdout and
// everything else to stderr, so `ixora mcp add … > file` holds only the
// configuration. The token is shown once and written nowhere else.

const CLIENTS = ["claude-code", "bob", "langflow", "generic"] as const;
type Client = (typeof CLIENTS)[number];

/** The server key when the instance's server card cannot be read. */
const DEFAULT_SERVER = "ixora";
const CARD_TIMEOUT_MS = 5000;

/** What a client needs to reach the server. */
interface Connection {
  server: string;
  url: string;
  token: string;
}

interface AddOptions {
  role?: string;
  name?: string;
  server?: string;
  allowPrivileged?: boolean;
  expiresInDays?: number;
  neverExpires?: boolean;
}

/** Where to put the configuration, per client. */
const PLACEMENT: Record<Client, string> = {
  "claude-code": "Run the command to add the server to Claude Code.",
  bob: "Merge this server into .bob/mcp.json under mcpServers. Do not replace the file: other servers live there.",
  langflow:
    "Langflow times a tool call out after 30 s: leave background on in run_agent and run_team, and read a longer run with get_run.",
  generic: "Enter these values in your client's MCP server settings.",
};

/** `word` as one shell word: as is when it needs no quoting, else in single quotes. */
function shellWord(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/** The client's configuration text for `connection`. */
function configFor(client: Client, { server, url, token }: Connection): string {
  const headers = { Authorization: `Bearer ${token}` };
  switch (client) {
    case "claude-code":
      return `claude mcp add --transport http ${shellWord(server)} ${shellWord(url)} --header "Authorization: Bearer ${token}"`;
    case "bob":
      return JSON.stringify({ mcpServers: { [server]: { type: "http", url, headers } } }, null, 2);
    case "langflow":
      return JSON.stringify({ mcpServers: { [server]: { url, headers } } }, null, 2);
    case "generic":
      return [`URL: ${url}`, "Transport: streamable HTTP", `Header: Authorization: Bearer ${token}`].join("\n");
  }
}

/** True for `-o json` or `--json`; a pipe alone keeps the configuration as text. */
function wantsJson(cmd: Command): boolean {
  const globals = cmd.optsWithGlobals();
  return globals.json !== undefined || globals.output === "json";
}

/** The server's own name, from its public server card; undefined when it cannot be read. */
async function cardTitle(baseUrl: string): Promise<string | undefined> {
  try {
    const res = await fetch(`${baseUrl}/mcp/server-card`, { signal: AbortSignal.timeout(CARD_TIMEOUT_MS) });
    if (!res.ok) return undefined;
    const { title } = (await res.json()) as { title?: unknown };
    return typeof title === "string" && title.trim() ? title.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The role the account will hold: the one named, else one chosen in a
 * terminal among those the caller can grant, the default first. An MCP client
 * config is a standing credential, so a role that holds the admin scope is refused.
 */
async function chooseRole(cmd: Command, name: string | undefined): Promise<Role> {
  const api = getClient(cmd);
  let role: Role;
  if (name !== undefined) {
    role = await api.request<Role>("GET", `/auth/roles/${encodeURIComponent(name)}`);
  } else {
    if (!canPick(cmd)) {
      throw new ConfigError(`Pass --role <role>. List roles with \`${CLI_NAME} roles list\`.`);
    }
    const roles = (await listRoles(api)).filter((r) => r.grantable).sort((a, b) => Number(b.default) - Number(a.default));
    role = await pickRole(roles, {
      empty: `No role on ${instanceLabel(cmd)} is within yours. \`${CLI_NAME} roles list\` shows the roles.`,
      detail: (r) => `${plural(r.scopes.length, "scope")}${r.privileged ? ", privileged" : ""}`,
      disable: (r) => r.scopes.includes(ADMIN_SCOPE) && "admin token",
    });
  }
  if (role.scopes.includes(ADMIN_SCOPE)) {
    throw new ConfigError(
      `\`${CLI_NAME} mcp add\` does not mint admin tokens: the client config would hold a standing admin credential. Pick another role, or mint one yourself with \`${CLI_NAME} sa create\`.`,
    );
  }
  return role;
}

/** The mint's two name refusals, worded for this command; true when one was printed. */
function printNameRefusal(err: unknown, name: string): boolean {
  const errorId = (err as { errorId?: unknown } | null)?.errorId;
  if (errorId === "service_account_exists") {
    writeError(
      `${name} exists. Rotate its token with \`${CLI_NAME} sa rotate ${name}\` (the old token stops working), or pass --name.`,
    );
  } else if (errorId === "service_account_name_taken") {
    writeError(`${name} belongs to another user. Pass --name <account>.`);
  } else {
    return false;
  }
  process.exitCode = 1;
  return true;
}

export const mcpCommand = new Command("mcp").description(
  "Connect an MCP client to this instance's /mcp endpoint and publish agents and teams as its tools",
);

mcpCommand.addCommand(mcpToolsCommand);

mcpCommand
  .command("add")
  .addArgument(new Argument("<client>", "The MCP client to configure").choices(CLIENTS))
  .description("Mint a service account that holds a role and print the client configuration; its token is shown once")
  .option("--role <role>", `Role the account holds (see \`${CLI_NAME} roles list\`); omit it to choose in a terminal`)
  .option("--name <account>", "Account name (default: mcp-<client>-<you>)", parseAccountName)
  .option("--server <key>", "Server key in the client configuration (default: the server's own name)")
  .option("--allow-privileged", allowPrivilegedHelp)
  .addOption(
    new Option("--expires-in-days <n>", "Days until the token expires (1-3650; default 90)")
      .argParser(parseDays)
      .conflicts("neverExpires"),
  )
  .option("--never-expires", "The token never expires")
  .action(async (client: Client, _options, cmd: Command) => {
    let name = cmd.opts<AddOptions>().name;
    try {
      const opts = cmd.opts<AddOptions>();
      const api = getClient(cmd);
      const role = await chooseRole(cmd, opts.role);
      if (name === undefined) {
        const me = await api.request<{ name: string }>("GET", "/auth/me");
        name = `mcp-${client}-${me.name.replace(/\./g, "-")}`.slice(0, 63);
      }
      let allowPrivileged = Boolean(opts.allowPrivileged);
      if (role.privileged && !allowPrivileged && canPick(cmd)) {
        const n = role.scopes.filter(isPrivileged).length;
        if (!(await confirmPrompt(`Role ${role.name} grants write or delete scopes (${n}). Grant them to ${name}?`))) {
          process.stderr.write("Nothing changed.\n");
          return;
        }
        allowPrivileged = true;
      }

      // The card and the mint come before any output: once the token exists, printing it cannot fail.
      const baseUrl = getBaseUrl(cmd).replace(/\/$/, "");
      const server = opts.server ?? (await cardTitle(baseUrl)) ?? DEFAULT_SERVER;
      const body: Record<string, unknown> = { name, role: role.name };
      if (allowPrivileged) body.allow_privileged = true;
      if (opts.neverExpires) body.never_expires = true;
      else if (opts.expiresInDays !== undefined) body.expires_in_days = opts.expiresInDays;
      const { token, ...account } = await api.request<CreatedServiceAccount>(
        "POST",
        "/auth/service-accounts",
        jsonBody(body),
      );

      const url = `${baseUrl}/mcp`;
      const config = configFor(client, { server, url, token });
      if (wantsJson(cmd)) {
        printJson({ client, server, url, service_account: account, token, config });
        return;
      }
      writeSuccess(
        `Created service account ${name} (role ${role.name}, ${plural(account.scopes.length, "scope")}), ${expiresText(account.expires_at)}.`,
      );
      process.stderr.write(`The configuration below holds its token, shown once.\n${PLACEMENT[client]}\n`);
      process.stdout.write(`${config}\n`);
      process.stderr.write(
        `The account runs as sa:${name}, role ${role.name}; an agent it runs uses the agent's own connections. Rotate: \`${CLI_NAME} sa rotate ${name}\`. Revoke: \`${CLI_NAME} sa revoke ${name}\`.\n`,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      if (name !== undefined && printNameRefusal(err, name)) return;
      if (privilegedRefusal(cmd, err)) return;
      handleError(err, urlContext(cmd));
    }
  });
