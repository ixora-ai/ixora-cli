import { checkbox } from "../lib/lazy-deps.js";
import type { AgentOSClient } from "@worksofadam/agentos-sdk";
import chalk from "chalk";
import { Command, InvalidArgumentError, Option } from "commander";
import { formatMinute, isPromptCancellation, jsonBody } from "../lib/agentos-admin.js";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { ConfigError, handleError } from "../lib/agentos-errors.js";
import {
  fmt,
  getOutputFormat,
  outputList,
  printJson,
  reportMutation,
  writeError,
  writeSuccess,
} from "../lib/agentos-output.js";
import { askText, canPick, confirmAction, needArgument, pickOne } from "../lib/agentos-pick.js";

// `ixora service-accounts` (alias `sa`): agno service accounts, the machine
// identities a product, CI job, or business process calls the instance with.
// A person mints one with scopes they hold; its token (`agno_pat_…`) is shown
// once. It runs as `sa:<name>` with its own sessions, memories and traces, and
// its IBM i tools use its owner's connections. agno's `/service-accounts`
// routes do the work; `GET /auth/scopes` lists what the caller can grant.

const ADMIN_SCOPE = "agent_os:admin";
/** agno's name rule: a lowercase slug, so `sa:<name>` cannot spoof another principal. */
const ACCOUNT_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const NAME_RULE = "Use up to 63 lowercase letters, digits, '_' or '-', starting with a letter or digit.";
const ACTIONS = ["read", "write", "delete", "run"] as const;
/** Resources agno scopes per id: `agents:<agent-id>:run`. */
const PER_RESOURCE = new Set(["agents", "teams", "workflows"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Action = (typeof ACTIONS)[number];
type JsonObject = Record<string, unknown>;

interface ScopeCell {
  scope: string;
  privileged: boolean;
  held: boolean;
}

/** `GET /auth/scopes`: the scope matrix, rows in display order. */
interface ScopeCatalog {
  resources: { resource: string; actions: Partial<Record<Action, ScopeCell>> }[];
}

/** An agno `/service-accounts` row. Times are epoch seconds. */
export interface ServiceAccount {
  id: string;
  name: string;
  principal: string;
  /** The owner: the person who minted it. */
  user_id: string | null;
  token_prefix: string;
  scopes: { raw: string }[];
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
}

interface CreatedServiceAccount extends ServiceAccount {
  token: string;
}

interface Me {
  name: string;
  scopes: string[];
}

interface CreateOptions {
  scope: string[];
  allowPrivileged?: boolean;
  expiresInDays?: number;
  neverExpires?: boolean;
  yes?: boolean;
}

function parseAccountName(value: string): string {
  if (!ACCOUNT_NAME.test(value)) throw new InvalidArgumentError(NAME_RULE);
  return value;
}

function parseDays(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 3650) {
    throw new InvalidArgumentError("Use a whole number of days from 1 to 3650.");
  }
  return n;
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/** agno's `get_privileged_scopes`: write or delete, the admin scope, or any service_accounts scope. */
function isPrivileged(scope: string): boolean {
  const parts = scope.split(":");
  const action = parts[parts.length - 1];
  return scope === ADMIN_SCOPE || action === "write" || action === "delete" || parts[0] === "service_accounts";
}

/** A scope the catalog lists, or its per-agent/team/workflow form (`agents:<id>:run`). */
function isKnownScope(catalog: ScopeCatalog, scope: string): boolean {
  if (scope === ADMIN_SCOPE) return true;
  const parts = scope.split(":");
  let resource: string | undefined;
  let action: string | undefined;
  if (parts.length === 2) [resource, action] = parts;
  else if (parts.length === 3 && parts[1] && PER_RESOURCE.has(parts[0] ?? "")) [resource, , action] = parts;
  return catalog.resources.some((r) => r.resource === resource && action !== undefined && action in r.actions);
}

function expiresText(expiresAt: number | null): string {
  return expiresAt === null ? "never expires" : `expires ${formatMinute(expiresAt)} UTC`;
}

function status(account: ServiceAccount, now: number): string {
  if (account.revoked_at !== null) return "revoked";
  if (account.expires_at !== null && account.expires_at <= now) return "expired";
  return "active";
}

/** Every service account the caller may see, paging at agno's limit of 100. */
export async function listServiceAccounts(
  client: AgentOSClient,
  opts: { includeRevoked: boolean },
): Promise<ServiceAccount[]> {
  const rows: ServiceAccount[] = [];
  for (let page = 1; ; page++) {
    const result = await client.request<{ data: ServiceAccount[]; meta: { total_pages: number } }>(
      "GET",
      `/service-accounts?include_revoked=${opts.includeRevoked}&limit=100&page=${page}`,
    );
    rows.push(...result.data);
    if (page >= result.meta.total_pages) return rows;
  }
}

/** The active, unexpired account named (or with the ID) `ref`. */
async function findActive(client: AgentOSClient, ref: string): Promise<ServiceAccount> {
  const now = Date.now() / 1000;
  const match = (await listServiceAccounts(client, { includeRevoked: false })).find(
    (a) => (a.name === ref || (UUID.test(ref) && a.id === ref)) && status(a, now) === "active",
  );
  if (!match) {
    throw new ConfigError(
      `No active service account '${ref}'. Run \`ixora sa list\` to see your service accounts.`,
    );
  }
  return match;
}

/**
 * Choose one of the caller's active accounts that `keep` admits, each shown
 * with its owner and expiry; `empty` is the error when there are none.
 */
async function pickActive(
  client: AgentOSClient,
  keep: (a: ServiceAccount) => boolean,
  empty: string,
): Promise<ServiceAccount> {
  const now = Date.now() / 1000;
  const accounts = (await listServiceAccounts(client, { includeRevoked: false })).filter(
    (a) => status(a, now) === "active" && keep(a),
  );
  return pickOne(
    "Service account",
    accounts.map((a) => ({
      name: `${a.name}  ${chalk.dim(`owner ${a.user_id ?? "none"}, ${expiresText(a.expires_at)}`)}`,
      value: a,
    })),
    { empty },
  );
}

/** Print a new token: alone on stdout, what it is on stderr. */
function printToken(headline: string, intro: string, account: CreatedServiceAccount, after: string[]): void {
  writeSuccess(headline);
  process.stderr.write(`${intro}\n`);
  process.stdout.write(`  ${account.token}\n`);
  if (after.length) process.stderr.write(`${after.join("\n")}\n`);
}

/** agno's `{detail}`-only 400 for a privileged scope, with the flag that allows it. */
function privilegedRefusal(err: unknown): boolean {
  const { status: code, errorId, message } = (err ?? {}) as { status?: unknown; errorId?: unknown; message?: unknown };
  if (code !== 400 || errorId !== undefined || typeof message !== "string") return false;
  if (!message.startsWith("Privileged scope(s)")) return false;
  writeError(`${message} (400)\n  Re-run with --allow-privileged.`);
  process.exitCode = 1;
  return true;
}

export const serviceAccountsCommand = new Command("service-accounts")
  .alias("sa")
  .description("Mint and manage service accounts: scoped tokens for products, CI and other machines");

serviceAccountsCommand
  .command("scopes")
  .description("Show the scopes you can grant a service account")
  .action(async (_options, cmd: Command) => {
    try {
      const catalog = await getClient(cmd).request<ScopeCatalog>("GET", "/auth/scopes");
      if (getOutputFormat(cmd) !== "table") {
        printJson(catalog);
        return;
      }
      const width = Math.max(18, ...catalog.resources.map((r) => r.resource.length + 2));
      const widths: Record<Action, number> = { read: 6, write: 7, delete: 8, run: 3 };
      const line = (first: string, cells: string[]) =>
        `${first.padEnd(width)}${cells.map((c, i) => c.padEnd(widths[ACTIONS[i] as Action])).join("")}`.trimEnd();
      const lines = [line("RESOURCE", ACTIONS.map((a) => a.toUpperCase()))];
      for (const row of catalog.resources) {
        lines.push(
          line(
            row.resource,
            ACTIONS.map((a) => {
              const cell = row.actions[a];
              return cell ? (cell.held ? "✓" : "·") : "-";
            }),
          ),
        );
      }
      lines.push(
        "✓ you can grant   · you cannot grant   - not a scope",
        "WRITE, DELETE and every service_accounts scope are privileged: grant them with --allow-privileged.",
        "One agent: agents:<agent-id>:run or agents:<agent-id>:read (teams and workflows take the same form).",
      );
      process.stdout.write(`${lines.join("\n")}\n`);
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

serviceAccountsCommand
  .command("create")
  .argument(
    "[name]",
    "Account name (a lowercase slug); it runs as sa:<name>; omit it to type it in a terminal",
    parseAccountName,
  )
  .description("Mint a service account; its token is shown once")
  .option("--scope <scope>", "Scope to grant, repeatable (see `ixora sa scopes`)", collect, [])
  .option("--allow-privileged", "Allow write, delete and service_accounts scopes")
  .addOption(
    new Option("--expires-in-days <n>", "Days until the token expires (1-3650; default 90)")
      .argParser(parseDays)
      .conflicts("neverExpires"),
  )
  .option("--never-expires", "The token never expires")
  .option("--yes", "Without --scope, grant agno's default scopes instead of prompting")
  .action(async (nameArg: string | undefined, _options, cmd: Command) => {
    try {
      const opts = cmd.opts<CreateOptions>();
      const client = getClient(cmd);
      let name = nameArg;
      if (name === undefined) {
        if (!canPick(cmd)) throw needArgument("an account name");
        name = await askText("Account name (it runs as sa:<name>)", {
          validate: (v) => ACCOUNT_NAME.test(v) || NAME_RULE,
        });
      }
      let scopes = opts.scope;
      const prompt = scopes.length === 0 && !opts.yes && Boolean(process.stdin.isTTY);
      if (scopes.length > 0 || prompt) {
        const catalog = await client.request<ScopeCatalog>("GET", "/auth/scopes");
        const unknown = scopes.find((s) => !isKnownScope(catalog, s));
        if (unknown) {
          throw new ConfigError(
            `Unknown scope '${unknown}'. List the scopes you can grant with: ixora sa scopes`,
          );
        }
        if (prompt) {
          const choices = catalog.resources.flatMap((r) =>
            ACTIONS.flatMap((a) => {
              const cell = r.actions[a];
              return cell?.held && (!cell.privileged || opts.allowPrivileged)
                ? [{ name: cell.scope, value: cell.scope }]
                : [];
            }),
          );
          scopes = await checkbox(
            { message: "Scopes to grant", choices, required: true, pageSize: 15 },
            { output: process.stderr },
          );
        }
      }
      const body: JsonObject = { name };
      if (scopes.length) body.scopes = scopes.map((scope) => ({ scope, effect: "allow" }));
      if (opts.allowPrivileged) body.allow_privileged_scopes = true;
      if (opts.neverExpires) body.never_expires = true;
      else if (opts.expiresInDays !== undefined) body.expires_in_days = opts.expiresInDays;

      const account = await client.request<CreatedServiceAccount>(
        "POST",
        "/service-accounts",
        jsonBody(body),
      );
      if (getOutputFormat(cmd) !== "table") {
        printJson(account);
        return;
      }
      const owner = account.user_id ?? "none";
      printToken(
        `Created service account ${account.name} (principal ${account.principal}, owner ${owner}), ${expiresText(account.expires_at)}.`,
        "Token (shown once; put it in your CI secret store now):",
        account,
        [
          `Scopes: ${account.scopes.map((s) => s.raw).join(", ")}`,
          `Runs as ${account.principal}. IBM i tools use ${owner}'s connections: the agent's bindings, or ${owner}'s`,
          `default connection for agents ${owner} applied.`,
        ],
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      if (privilegedRefusal(err)) return;
      handleError(err, urlContext(cmd));
    }
  });

serviceAccountsCommand
  .command("list")
  .description("List service accounts (admins: every owner's)")
  .option("--all", "Include revoked and expired accounts, with a STATUS column")
  .option("--mine", "Only your own accounts")
  .action(async (_options, cmd: Command) => {
    try {
      const opts = cmd.opts<{ all?: boolean; mine?: boolean }>();
      const client = getClient(cmd);
      const [me, accounts] = await Promise.all([
        client.request<Me>("GET", "/auth/me"),
        listServiceAccounts(client, { includeRevoked: Boolean(opts.all) }),
      ]);
      const now = Date.now() / 1000;
      const shown = accounts.filter(
        (a) => (opts.all || status(a, now) === "active") && (!opts.mine || a.user_id === me.name),
      );
      const withOwner = me.scopes.includes(ADMIN_SCOPE) && !opts.mine;
      const rows =
        getOutputFormat(cmd) === "table"
          ? shown.map((a) => ({
              owner: a.user_id ?? "-",
              name: a.name,
              token: a.token_prefix,
              id: a.id,
              created: a.created_at ?? "-",
              last_used: a.last_used_at ?? "-",
              expires: a.expires_at ?? "never",
              status: status(a, now),
            }))
          : (shown as unknown as JsonObject[]);
      const columns = ["NAME", "TOKEN", "ACCOUNT-ID", "CREATED AT", "LAST USED", "EXPIRES"];
      const keys = ["name", "token", "id", "created", "last_used", "expires"];
      if (withOwner) {
        columns.unshift("OWNER");
        keys.unshift("owner");
      }
      if (opts.all) {
        columns.push("STATUS");
        keys.push("status");
      }
      await outputList(cmd, rows, {
        columns,
        keys,
        hints: {
          name: { protected: true },
          id: { format: fmt.shortId, priority: 1 },
          created: { format: fmt.relativeTime, priority: 1 },
          last_used: { format: fmt.relativeTime },
          expires: { format: fmt.relativeTime },
        },
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

serviceAccountsCommand
  .command("revoke")
  .argument("[name|id]", "Account name or ID; omit it to choose in a terminal")
  .description("Revoke a service account: its token is refused from then on")
  .action(async (ref: string | undefined, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      let account: ServiceAccount;
      if (ref !== undefined) {
        account = await findActive(client, ref);
      } else {
        if (!canPick(cmd)) throw needArgument("an account name or ID", "ixora sa list");
        account = await pickActive(
          client,
          () => true,
          `No active service accounts on ${instanceLabel(cmd)}. Create one first: ixora sa create`,
        );
        if (!(await confirmAction(`Revoke ${account.name} (${account.principal})? Its token stops working.`))) {
          process.stderr.write("Nothing changed.\n");
          return;
        }
      }
      await client.request("DELETE", `/service-accounts/${encodeURIComponent(account.id)}`);
      reportMutation(
        cmd,
        { id: account.id, name: account.name, action: "revoked" },
        `Revoked ${account.name} (${account.principal}). Its token is refused from now on; schedules it created stop firing.`,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, urlContext(cmd));
    }
  });

serviceAccountsCommand
  .command("rotate")
  .argument("[name]", "Account name; omit it to choose one of yours in a terminal", parseAccountName)
  .description("Replace a service account's token: same name, scopes and lifetime; the old token stops working")
  .action(async (nameArg: string | undefined, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      let me: Me;
      let account: ServiceAccount;
      if (nameArg !== undefined) {
        [me, account] = await Promise.all([
          client.request<Me>("GET", "/auth/me"),
          findActive(client, nameArg),
        ]);
      } else {
        if (!canPick(cmd)) throw needArgument("an account name", "ixora sa list --mine");
        me = await client.request<Me>("GET", "/auth/me");
        const owner = me.name;
        account = await pickActive(
          client,
          (a) => a.user_id === owner,
          `You have no active service accounts on ${instanceLabel(cmd)}. Create one first: ixora sa create`,
        );
      }
      const name = account.name;
      // A re-mint belongs to whoever mints it, and a name stays with its first owner.
      if (account.user_id !== me.name) {
        throw new ConfigError(
          `Only ${account.user_id ?? "its owner"} can rotate ${name}. Revoke it with \`ixora sa revoke ${name}\` instead.`,
        );
      }
      const scopes = account.scopes.map((s) => s.raw);
      const body: JsonObject = {
        name,
        scopes: scopes.map((scope) => ({ scope, effect: "allow" })),
      };
      const flags = scopes.map((s) => `--scope ${s}`);
      if (scopes.some(isPrivileged)) {
        body.allow_privileged_scopes = true;
        flags.push("--allow-privileged");
      }
      if (account.expires_at === null) {
        body.never_expires = true;
        flags.push("--never-expires");
      } else {
        const days = Math.round((account.expires_at - account.created_at) / 86400);
        body.expires_in_days = Math.min(3650, Math.max(1, days));
        flags.push(`--expires-in-days ${body.expires_in_days}`);
      }

      await client.request("DELETE", `/service-accounts/${encodeURIComponent(account.id)}`);
      let created: CreatedServiceAccount;
      try {
        created = await client.request<CreatedServiceAccount>("POST", "/service-accounts", jsonBody(body));
      } catch (err) {
        writeError(
          `Revoked ${name}, but minting its replacement failed. Mint it again with: ixora sa create ${name} ${flags.join(" ")}`,
        );
        throw err;
      }
      if (getOutputFormat(cmd) !== "table") {
        printJson(created);
        return;
      }
      printToken(
        `Rotated ${name} (still ${created.principal}, owner ${created.user_id ?? "none"}), ${expiresText(created.expires_at)}.`,
        "Token (shown once):",
        created,
        [],
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, urlContext(cmd));
    }
  });
