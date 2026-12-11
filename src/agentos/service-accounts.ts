import type { AgentOSClient } from "@ibm/agentos-sdk";
import chalk from "chalk";
import { Command, InvalidArgumentError, Option } from "commander";
import { confirmPrompt, formatMinute, isPromptCancellation, jsonBody } from "../lib/agentos-admin.js";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { ConfigError, describeError, handleError, isNotFoundError } from "../lib/agentos-errors.js";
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
import { CLI_NAME } from "../lib/constants.js";
import { ADMIN_SCOPE, isPrivileged, listRoles, pickRole, SCHEDULER_ROLE, type Role } from "./roles.js";

// `ixora service-accounts` (alias `sa`): service accounts, the machine
// identities a product, CI job, or business process calls the instance with.
// A person mints one holding a role they can grant; its token (`agno_pat_…`)
// is shown once. Its scopes are its role's, bounded by its owner's role, and
// follow edits to either. It runs as `sa:<name>` with its own sessions,
// memories and traces, and its IBM i tools use its owner's connections.
// ixora's `/auth/service-accounts` mints, lists and sets roles; agno's
// `DELETE /service-accounts/{id}` revokes.

/** agno's name rule: a lowercase slug, so `sa:<name>` cannot spoof another principal. */
const ACCOUNT_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const NAME_RULE = "Use up to 63 lowercase letters, digits, '_' or '-', starting with a letter or digit.";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type JsonObject = Record<string, unknown>;

/** A `/auth/service-accounts` row. Times are epoch seconds. */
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
  /** The role it holds; null for an account minted before roles. */
  role: string | null;
  /** Its owner's role narrows it below its role's scopes. */
  clamped: boolean;
  /**
   * The instance's own account, such as scheduler-worker: nobody owns it, and
   * the instance refuses to revoke, re-role or rotate it.
   */
  system?: boolean;
}

export interface CreatedServiceAccount extends ServiceAccount {
  token: string;
}

interface Me {
  name: string;
  scopes: string[];
}

interface CreateOptions {
  role?: string;
  allowPrivileged?: boolean;
  expiresInDays?: number;
  neverExpires?: boolean;
}

export function parseAccountName(value: string): string {
  if (!ACCOUNT_NAME.test(value)) throw new InvalidArgumentError(NAME_RULE);
  return value;
}

export function parseDays(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 3650) {
    throw new InvalidArgumentError("Use a whole number of days from 1 to 3650.");
  }
  return n;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

export function expiresText(expiresAt: number | null): string {
  return expiresAt === null ? "never expires" : `expires ${formatMinute(expiresAt)} UTC`;
}

function status(account: ServiceAccount, now: number): string {
  if (account.revoked_at !== null) return "revoked";
  if (account.expires_at !== null && account.expires_at <= now) return "expired";
  return "active";
}

/** Every service account the caller may see: an admin's, everyone's; a member's, their own. */
export async function listServiceAccounts(
  client: AgentOSClient,
  opts: { includeRevoked: boolean },
): Promise<ServiceAccount[]> {
  return client.request<ServiceAccount[]>("GET", `/auth/service-accounts?include_revoked=${opts.includeRevoked}`);
}

/**
 * The unrevoked account named (or with the ID) `ref`. An expired one counts
 * only with `expired`: revoking it is the one thing an expired account allows.
 */
async function findAccount(
  client: AgentOSClient,
  ref: string,
  { expired }: { expired: boolean },
): Promise<ServiceAccount> {
  const now = Date.now() / 1000;
  const match = (await listServiceAccounts(client, { includeRevoked: false })).find(
    (a) => (a.name === ref || (UUID.test(ref) && a.id === ref)) && (expired || status(a, now) === "active"),
  );
  if (!match) {
    throw new ConfigError(
      `No ${expired ? "unrevoked" : "active"} service account '${ref}'. Run \`ixora sa list\` to see your service accounts.`,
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
    (a) => status(a, now) === "active" && !a.system && keep(a),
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

/**
 * A role for `account`, chosen in a terminal among those the caller can grant.
 * A privileged role without --allow-privileged asks first; undefined when the
 * answer is no.
 */
async function chooseRole(
  cmd: Command,
  account: string,
  allowPrivileged: boolean,
): Promise<{ role: string; allowPrivileged: boolean } | undefined> {
  const role = await pickRole(await listRoles(getClient(cmd)), {
    disable: (r) =>
      (r.name === SCHEDULER_ROLE && "reserved for scheduler-worker") || (!r.grantable && "exceeds your role"),
    empty: `No role on ${instanceLabel(cmd)} is within yours. \`${CLI_NAME} roles list\` shows the roles.`,
  });
  if (!role.privileged || allowPrivileged) return { role: role.name, allowPrivileged };
  const n = role.scopes.filter(isPrivileged).length;
  if (!(await confirmPrompt(`Role ${role.name} grants write or delete scopes (${n}). Grant them to ${account}?`))) {
    process.stderr.write("Nothing changed.\n");
    return undefined;
  }
  return { role: role.name, allowPrivileged: true };
}

/** Print a new token: alone on stdout, what it is on stderr. */
function printToken(headline: string, intro: string, account: CreatedServiceAccount, after: string[]): void {
  writeSuccess(headline);
  process.stderr.write(`${intro}\n`);
  process.stdout.write(`  ${account.token}\n`);
  if (after.length) process.stderr.write(`${after.join("\n")}\n`);
}

/**
 * The server's `privileged_scopes` refusal with the flag that allows it: its
 * list of scopes can run past the print cap, and the flag with it.
 */
export function privilegedRefusal(cmd: Command, err: unknown): boolean {
  if ((err as { errorId?: unknown } | null)?.errorId !== "privileged_scopes") return false;
  writeError(`${describeError(err, urlContext(cmd)).message}\n  Re-run with --allow-privileged.`);
  process.exitCode = 1;
  return true;
}

export const allowPrivilegedHelp = "Allow a role that grants write, delete or service_accounts scopes";

export const serviceAccountsCommand = new Command("service-accounts")
  .alias("sa")
  .description("Mint and manage service accounts: role-bound tokens for products, CI and other machines");

serviceAccountsCommand
  .command("create")
  .argument(
    "[name]",
    "Account name (a lowercase slug); it runs as sa:<name>; omit it to type it in a terminal",
    parseAccountName,
  )
  .description("Mint a service account holding a role; its token is shown once")
  .option("--role <role>", `Role the account holds (see \`${CLI_NAME} roles list\`); omit it to choose in a terminal`)
  .option("--allow-privileged", allowPrivilegedHelp)
  .addOption(
    new Option("--expires-in-days <n>", "Days until the token expires (1-3650; default 90)")
      .argParser(parseDays)
      .conflicts("neverExpires"),
  )
  .option("--never-expires", "The token never expires")
  .action(async (nameArg: string | undefined, _options, cmd: Command) => {
    try {
      const opts = cmd.opts<CreateOptions>();
      let name = nameArg;
      if (name === undefined) {
        if (!canPick(cmd)) throw needArgument("an account name");
        name = await askText("Account name (it runs as sa:<name>)", {
          validate: (v) => ACCOUNT_NAME.test(v) || NAME_RULE,
        });
      }
      let role = opts.role;
      let allowPrivileged = Boolean(opts.allowPrivileged);
      if (role === undefined) {
        if (!canPick(cmd)) {
          throw new ConfigError(`Pass --role <role>. List roles with \`${CLI_NAME} roles list\`.`);
        }
        const chosen = await chooseRole(cmd, name, allowPrivileged);
        if (!chosen) return;
        ({ role, allowPrivileged } = chosen);
      }
      const body: JsonObject = { name, role };
      if (allowPrivileged) body.allow_privileged = true;
      if (opts.neverExpires) body.never_expires = true;
      else if (opts.expiresInDays !== undefined) body.expires_in_days = opts.expiresInDays;

      const account = await getClient(cmd).request<CreatedServiceAccount>(
        "POST",
        "/auth/service-accounts",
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
          `Role: ${role} (${plural(account.scopes.length, "scope")})`,
          `Runs as ${account.principal}. IBM i tools use ${owner}'s connections: the agent's bindings, or ${owner}'s`,
          `default connection for agents ${owner} applied.`,
        ],
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      if (privilegedRefusal(cmd, err)) return;
      handleError(err, urlContext(cmd));
    }
  });

serviceAccountsCommand
  .command("role")
  .argument("[name]", "Account name; omit it to choose in a terminal", parseAccountName)
  .argument("[role]", "Role to hold; omit it to choose in a terminal")
  .description("Set the role a service account holds; its scopes follow that role from then on")
  .option("--allow-privileged", allowPrivilegedHelp)
  .action(async (nameArg: string | undefined, roleArg: string | undefined, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      let name = nameArg;
      let role = roleArg;
      let allowPrivileged = Boolean(cmd.opts<{ allowPrivileged?: boolean }>().allowPrivileged);
      if (name === undefined || role === undefined) {
        if (!canPick(cmd)) {
          throw name === undefined
            ? needArgument("an account name and a role", `${CLI_NAME} sa list`)
            : needArgument("a role", `${CLI_NAME} roles list`);
        }
        if (name === undefined) {
          name = (
            await pickActive(
              client,
              () => true,
              `No active service accounts on ${instanceLabel(cmd)}. Create one first: ${CLI_NAME} sa create`,
            )
          ).name;
        }
        const chosen = await chooseRole(cmd, name, allowPrivileged);
        if (!chosen) return;
        ({ role, allowPrivileged } = chosen);
      }
      const body: JsonObject = { role };
      if (allowPrivileged) body.allow_privileged = true;
      const account = await client.request<ServiceAccount>(
        "PATCH",
        `/auth/service-accounts/${encodeURIComponent(name)}`,
        jsonBody(body),
      );
      reportMutation(
        cmd,
        account as unknown as JsonObject,
        `${name} now holds role ${role}: ${plural(account.scopes.length, "scope")}.`,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      if (privilegedRefusal(cmd, err)) return;
      handleError(err, urlContext(cmd));
    }
  });

serviceAccountsCommand
  .command("list")
  .description("List service accounts with their role (admins: every owner's)")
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
              name: a.system ? `${a.name} (system)` : a.name,
              role: a.role === null ? "-" : a.clamped ? `${a.role} (clamped)` : a.role,
              scopes: String(a.scopes.length),
              token: a.token_prefix,
              id: a.id,
              created: a.created_at ?? "-",
              last_used: a.last_used_at ?? "-",
              expires: a.expires_at ?? "never",
              status: status(a, now),
            }))
          : (shown as unknown as JsonObject[]);
      const columns = ["NAME", "ROLE", "SCOPES", "TOKEN", "ACCOUNT-ID", "CREATED AT", "LAST USED", "EXPIRES"];
      const keys = ["name", "role", "scopes", "token", "id", "created", "last_used", "expires"];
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
        account = await findAccount(client, ref, { expired: true });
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

/** The role as the caller sees it; undefined when they may not see it (it is outside theirs). */
async function readRole(client: AgentOSClient, name: string): Promise<Role | undefined> {
  try {
    return await client.request<Role>("GET", `/auth/roles/${encodeURIComponent(name)}`);
  } catch (err) {
    if (isNotFoundError(err)) return undefined;
    throw err;
  }
}

serviceAccountsCommand
  .command("rotate")
  .argument("[name]", "Account name; omit it to choose one of yours in a terminal", parseAccountName)
  .description("Replace a service account's token: same name, role and lifetime; the old token stops working")
  .action(async (nameArg: string | undefined, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      let me: Me;
      let account: ServiceAccount;
      if (nameArg !== undefined) {
        [me, account] = await Promise.all([
          client.request<Me>("GET", "/auth/me"),
          findAccount(client, nameArg, { expired: false }),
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
      if (account.system) {
        throw new ConfigError(`${name} is a system account: the instance manages it, so its token cannot be rotated.`);
      }
      // A re-mint belongs to whoever mints it, and a name stays with its first owner.
      if (account.user_id !== me.name) {
        throw new ConfigError(
          `Only ${account.user_id ?? "its owner"} can rotate ${name}. Revoke it with \`ixora sa revoke ${name}\` instead.`,
        );
      }
      // Both checks come before the revoke: a refused re-mint would leave no token at all.
      if (account.role === null) {
        throw new ConfigError(
          `${name} has no role (minted before roles). Set one first: \`${CLI_NAME} sa role ${name} <role>\`.`,
        );
      }
      const role = await readRole(client, account.role);
      if (!role?.grantable) {
        throw new ConfigError(
          `Your role no longer covers role ${account.role}, so a new token cannot be minted. Pick another: \`${CLI_NAME} sa role ${name} <role>\`.`,
        );
      }
      const body: JsonObject = { name, role: role.name };
      const flags = [`--role ${role.name}`];
      if (role.privileged) {
        body.allow_privileged = true;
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
        created = await client.request<CreatedServiceAccount>("POST", "/auth/service-accounts", jsonBody(body));
      } catch (err) {
        writeError(
          `Revoked ${name}, but minting its replacement failed. Mint it again with: ${CLI_NAME} sa create ${name} ${flags.join(" ")}`,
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
