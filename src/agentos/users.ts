import chalk from "chalk";
import { Command, InvalidArgumentError } from "commander";
import {
  confirmPrompt,
  formatMinute,
  isPromptCancellation,
  jsonBody,
} from "../lib/agentos-admin.js";
import type { Connection } from "../lib/agent-runtime.js";
import { getBaseUrl, getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { ConfigError, handleError } from "../lib/agentos-errors.js";
import {
  fmt,
  getOutputFormat,
  outputList,
  printJson,
  reportMutation,
  writeSuccess,
} from "../lib/agentos-output.js";
import { askText, canPick, confirmAction, needArgument, pickOne } from "../lib/agentos-pick.js";
import { CLI_NAME } from "../lib/constants.js";
import { listRoles, pickRole, SCHEDULER_ROLE } from "./roles.js";
import { listServiceAccounts, type ServiceAccount } from "./service-accounts.js";

// `ixora users` (admin: users:read / users:write / users:delete): the people
// who sign in to the instance. An admin invites a user with a role (any role
// from `ixora roles`; the default role when none is given) and hands them the
// one-time code; the user redeems it with a new password (`ixora login
// --invite`, `ixora instances add --invite`, or the UI sign-in page). `users
// remove` deletes a user and all their data for good. Service accounts are not
// users: see `ixora service-accounts`.

const PRINCIPAL_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const NAME_RULE =
  "Use up to 64 lowercase letters, digits, '.', '_' or '-', starting with a letter or digit.";

type JsonObject = Record<string, unknown>;

/** A `GET /auth/users` row. */
interface UserRow {
  name: string;
  /** null for a user who holds no role. */
  role: string | null;
  status: "invited" | "active" | "disabled";
  created_at: string;
  activated_at: string | null;
  last_sign_in_at: string | null;
  /** The user's active service accounts. */
  service_accounts: number;
  invited_by: string | null;
  /** The os.agno.com account (by email) the user signs in as. */
  email: string | null;
  /** Whether an admin may sign in through os.agno.com. */
  control_plane_allowed: boolean;
  /** The last os.agno.com sign-in; null: not seen yet. */
  control_plane_seen_at: string | null;
}

/** `POST /auth/users` 201 and `POST /auth/users/{name}:reset` 201. */
interface IssuedCode {
  name: string;
  role?: string;
  purpose?: "invite" | "reset";
  code: string;
  expires_at: string;
}

/** `POST /auth/users/{name}:disable` 200. */
interface DisableResult {
  user: JsonObject;
  revoked_sign_in_keys: number;
  revoked_service_accounts: string[];
  bindings: { agent_id: string; slot: string; connection: string }[];
  connections: string[];
  schedule_owners: string[];
}

/** `DELETE /auth/users/{name}` 200, for a dry run or a removal. */
interface RemoveResult {
  name: string;
  role: string | null;
  status: string;
  dry_run: boolean;
  connections: string[];
  service_accounts: string[];
  toolkits: string[];
  agents: string[];
  bindings: { agent_id: string; slot: string; connection: string }[];
  /** Instance toolkits the user added, recorded as the caller's from now on. */
  reassigned_toolkits: string[];
  /** Other users' schedules aimed at the user's agents, disabled. */
  disabled_schedules: number;
  /** Rows per table (`schema.table`). */
  rows: Record<string, number>;
}

// The server normalizes and checks it too; this catches typos before a request.
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function parseEmail(value: string): string {
  const email = value.trim().toLowerCase();
  if (!EMAIL.test(email)) throw new InvalidArgumentError("Use one email address, such as william.smith@ibm.com.");
  return email;
}

/** A user name, or an email to name the user from (the server derives the name). */
function parseNameOrEmail(value: string): string {
  return value.includes("@") ? parseEmail(value) : parseUserName(value);
}

/** `os.agno.com` column: whether the user can sign in there, and when they last did. */
function controlPlaneCell(u: UserRow): string {
  if (!u.email) return "-";
  if (u.role === "admin" && !u.control_plane_allowed) return "not allowed (admin)";
  return u.control_plane_seen_at ?? "not seen yet";
}

function parseUserName(value: string): string {
  if (!PRINCIPAL_NAME.test(value)) throw new InvalidArgumentError(NAME_RULE);
  return value;
}

function parseHours(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 720) {
    throw new InvalidArgumentError("Use a whole number of hours from 1 to 720.");
  }
  return n;
}

function userPath(name: string, action = ""): string {
  return `/auth/users/${encodeURIComponent(name)}${action}`;
}

/** `2026-09-26 14:02 UTC`. */
function utc(value: unknown): string {
  return `${formatMinute(value)} UTC`;
}

async function listUsers(cmd: Command): Promise<UserRow[]> {
  return getClient(cmd).request<UserRow[]>("GET", "/auth/users");
}

function notFound(name: string): ConfigError {
  return new ConfigError(`User '${name}' not found. Run \`ixora users list\` to see the users.`);
}

/** Choose one of `users`, each shown with its role and status. */
async function pickUser(users: UserRow[], empty: string): Promise<UserRow> {
  return pickOne(
    "User",
    users.map((u) => ({ name: `${u.name}  ${chalk.dim(`${u.role ?? "-"}, ${u.status}`)}`, value: u })),
    { empty },
  );
}

/**
 * The named user, else one chosen in a terminal among those `keep` admits;
 * `empty` is the error when there are none.
 */
async function resolveUser(
  cmd: Command,
  name: string | undefined,
  keep: (u: UserRow) => boolean,
  empty: string,
): Promise<string> {
  if (name !== undefined) return name;
  if (!canPick(cmd)) throw needArgument("a user name", "ixora users list");
  return (await pickUser((await listUsers(cmd)).filter(keep), empty)).name;
}

/** Choose a role for `name`, the default role first; their `current` role shows, disabled. */
async function chooseRole(cmd: Command, name: string, current?: string | null): Promise<string> {
  const roles = [...(await listRoles(getClient(cmd)))].sort((a, b) => Number(b.default) - Number(a.default));
  const role = await pickRole(roles, {
    message: current ? `Role (now ${current})` : "Role",
    disable: (r) =>
      (r.name === SCHEDULER_ROLE && "reserved for scheduler-worker") || (r.name === current && "current role"),
    empty: `No other role to give ${name}. \`${CLI_NAME} roles list\` shows the roles.`,
  });
  return role.name;
}

/** The code alone on stdout (scriptable); what it is for on stderr. */
function printCode(headline: string, code: string, after: string[] = []): void {
  writeSuccess(headline);
  process.stdout.write(`    ${code}\n`);
  if (after.length) process.stderr.write(`${after.join("\n")}\n`);
}

export const usersCommand = new Command("users").description(
  "Invite and manage the people who sign in to the instance (admin)",
);

usersCommand
  .command("list")
  .description("List users with their role, status, last sign-in, service accounts, and os.agno.com email")
  .action(async (_options, cmd: Command) => {
    try {
      const users = await getClient(cmd).request<UserRow[]>("GET", "/auth/users");
      const rows =
        getOutputFormat(cmd) === "table"
          ? users.map((u) => ({
              name: u.name,
              role: u.role ?? "-",
              status: u.status,
              last_sign_in: u.last_sign_in_at ?? "-",
              service_accounts: String(u.service_accounts),
              invited_by: u.invited_by ?? "-",
              email: u.email ?? "-",
              os_agno: controlPlaneCell(u),
            }))
          : (users as unknown as JsonObject[]);
      await outputList(cmd, rows, {
        columns: ["NAME", "ROLE", "STATUS", "LAST SIGN-IN", "SERVICE ACCOUNTS", "INVITED BY", "EMAIL", "OS.AGNO.COM"],
        keys: ["name", "role", "status", "last_sign_in", "service_accounts", "invited_by", "email", "os_agno"],
        hints: {
          name: { protected: true },
          last_sign_in: { format: fmt.relativeTime },
          invited_by: { priority: 1 },
          email: { priority: 2 },
          os_agno: { priority: 2 },
        },
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

usersCommand
  .command("invite")
  .argument(
    "[name-or-email]",
    "User name, or an email to name the user from (william.smith@ibm.com → william.smith); omit it to type it and choose the role in a terminal",
    parseNameOrEmail,
  )
  .description(
    "Invite a user; prints a one-time code they redeem with a new password. With an email, they can also sign in from os.agno.com",
  )
  .option("--role <role>", `Role (see \`${CLI_NAME} roles list\`; default: the instance's default role)`)
  .option("--email <email>", "The os.agno.com account (email) the user signs in as, with a user name", parseEmail)
  .option("--expires-in-hours <n>", "Hours until the code expires (1-720; default 72)", parseHours)
  .action(async (nameArg: string | undefined, _options, cmd: Command) => {
    try {
      const opts = cmd.opts<{ role?: string; email?: string; expiresInHours?: number }>();
      let name = nameArg;
      let email = opts.email;
      if (name?.includes("@")) {
        if (email !== undefined) throw new ConfigError("Give the email once: as the argument or with --email.");
        email = name;
        name = undefined;
      }
      let role = opts.role;
      if (name === undefined && email === undefined) {
        if (!canPick(cmd)) throw needArgument("a user name");
        name = await askText("User name", {
          validate: (v) => PRINCIPAL_NAME.test(v) || NAME_RULE,
        });
        if (role === undefined) role = await chooseRole(cmd, name);
      }
      // No role: the server gives the instance's default role. No name: the
      // server makes one from the email.
      const body: JsonObject = {};
      if (name !== undefined) body.name = name;
      if (email !== undefined) body.email = email;
      if (role !== undefined) body.role = role;
      if (opts.expiresInHours !== undefined) body.expires_in_hours = opts.expiresInHours;
      const issued = await getClient(cmd).request<IssuedCode>("POST", "/auth/users", jsonBody(body));
      if (getOutputFormat(cmd) !== "table") {
        printJson(issued);
        return;
      }
      const instance = instanceLabel(cmd);
      const api = getBaseUrl(cmd);
      printCode(
        `Invited ${issued.name} (${issued.role}) to ${instance}. One-time code, expires ${utc(issued.expires_at)}:`,
        issued.code,
        [
          `  Send ${issued.name} the code and the API URL (${api}). ${issued.name} redeems it with`,
          `    ixora instances add --id ${instance} --agentos-url ${api} --invite   (asks for the code)`,
          `  or on the UI sign-in page under "Have an invite code?".`,
          ...(email === undefined
            ? []
            : [
                `  ${issued.name} can also open the instance in os.agno.com signed in as ${email}`,
                `  (once an admin has run \`${CLI_NAME} control-plane connect\`).`,
              ]),
        ],
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, urlContext(cmd));
    }
  });

usersCommand
  .command("role")
  .argument("[name]", "User name; omit it to choose in a terminal", parseUserName)
  .argument("[role]", `New role (see \`${CLI_NAME} roles list\`); omit it to choose in a terminal`)
  .description("Change a user's role; their service accounts are re-scoped to fit it")
  .action(async (nameArg: string | undefined, roleArg: string | undefined, _options, cmd: Command) => {
    try {
      let name = nameArg;
      let role = roleArg;
      if (name === undefined || role === undefined) {
        if (!canPick(cmd)) {
          throw name === undefined
            ? needArgument("a user name and a role", "ixora users list")
            : needArgument("a role", `${CLI_NAME} roles list`);
        }
        const users = await listUsers(cmd);
        const user =
          name === undefined
            ? await pickUser(users, `No users on ${instanceLabel(cmd)}. Invite one first: ixora users invite`)
            : users.find((u) => u.name === name);
        if (!user) throw notFound(name as string);
        name = user.name;
        role = await chooseRole(cmd, name, user.role);
      }
      const result = await getClient(cmd).request<{
        user: JsonObject;
        resynced_service_accounts: string[];
      }>("PATCH", userPath(name), jsonBody({ role }));
      const resynced = result.resynced_service_accounts;
      const lines = [`${name} is now ${role}.`];
      if (resynced.length) {
        lines.push(
          `  Re-scoped ${plural(resynced.length, "service account")} to ${name}'s new role: ${resynced.join(", ")}.`,
        );
      }
      lines.push(`  ${name}'s open sessions pick up the new role on their next request.`);
      reportMutation(cmd, result, lines.join("\n"));
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, urlContext(cmd));
    }
  });

usersCommand
  .command("edit")
  .argument("<name>", "User name", parseUserName)
  .description("Set a user's os.agno.com email, or let an admin sign in from os.agno.com")
  .option("--email <email>", "The os.agno.com account (email) the user signs in as", parseEmail)
  .option("--no-email", "Remove the email: the user can no longer sign in from os.agno.com")
  .option("--allow-control-plane", "Let an admin sign in from os.agno.com (members need no allowance)")
  .option("--no-allow-control-plane", "Stop an admin signing in from os.agno.com")
  .action(async (name: string, _options, cmd: Command) => {
    try {
      const opts = cmd.opts<{ email?: string | false; allowControlPlane?: boolean }>();
      const body: JsonObject = {};
      if (opts.email !== undefined) body.email = opts.email === false ? null : opts.email;
      if (opts.allowControlPlane !== undefined) body.allow_control_plane = opts.allowControlPlane;
      if (Object.keys(body).length === 0) {
        throw new ConfigError("Give --email, --no-email, --allow-control-plane or --no-allow-control-plane.");
      }
      const result = await getClient(cmd).request<{ user: UserRow }>("PATCH", userPath(name), jsonBody(body));
      const u = result.user;
      const lines: string[] = [];
      if ("email" in body) {
        lines.push(
          u.email === null
            ? `${name} has no email: they can no longer sign in from os.agno.com.`
            : `${name} signs in from os.agno.com as ${u.email}.`,
        );
      }
      if ("allow_control_plane" in body) {
        lines.push(
          u.control_plane_allowed
            ? `${name} may sign in from os.agno.com, also as an admin.`
            : `${name} may not sign in from os.agno.com while an admin.`,
        );
      }
      if (u.role === "admin" && u.email !== null && !u.control_plane_allowed) {
        lines.push(
          `  ${name} is an admin: allow os.agno.com sign-in with \`${CLI_NAME} users edit ${name} --allow-control-plane\`.`,
        );
      }
      reportMutation(cmd, result, lines.join("\n"));
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

/** What disabling `name` will do, from a read of the users, service accounts and connections. */
async function disablePlan(cmd: Command, name: string): Promise<string[]> {
  const client = getClient(cmd);
  const [users, accounts, connections] = await Promise.all([
    client.request<UserRow[]>("GET", "/auth/users"),
    listServiceAccounts(client, { includeRevoked: false }),
    client.request<Connection[]>("GET", "/connections?all=true"),
  ]);
  if (!users.some((u) => u.name === name)) throw notFound(name);
  const now = Date.now() / 1000;
  const owned = accounts
    .filter((a: ServiceAccount) => a.user_id === name && (a.expires_at === null || a.expires_at > now))
    .map((a) => a.name);
  const bound = connections
    .filter((c) => c.owner === name)
    .flatMap((c) => (c.bound_agents ?? []).map((agent) => `${agent} → ${name}/${c.name}`));
  const plan = [`  - sign ${name} out everywhere`];
  if (owned.length) {
    plan.push(
      `  - revoke ${name}'s ${owned.length} active service account${owned.length === 1 ? "" : "s"}: ${owned.join(", ")}`,
    );
  }
  if (bound.length) {
    plan.push(
      `  - make ${bound.length} binding${bound.length === 1 ? "" : "s"} on ${name}'s connections refuse at the next tool call: ${bound.join(", ")}`,
    );
  }
  const owners = [name, ...owned.map((n) => `sa:${n}`)];
  plan.push(`  - refuse schedules owned by ${owners.join(" or ")} when they fire`);
  return plan;
}

function disableReport(name: string, result: DisableResult): string {
  const pad = (label: string) => `  ${label.padEnd(19)}`;
  const cont = " ".repeat(21);
  const lines = [`Disabled ${name}.`, `${pad("Sign-in keys:")}${result.revoked_sign_in_keys} revoked`];
  lines.push(
    `${pad("Service accounts:")}${result.revoked_service_accounts.length ? `revoked ${result.revoked_service_accounts.join(", ")}` : "none"}`,
  );
  result.bindings.forEach((b, i) => {
    lines.push(
      `${i === 0 ? pad("Bindings:") : cont}${b.agent_id}/${b.slot} (${name}/${b.connection}) refuses with connection_owner_disabled.`,
      `${cont}Rebind: ixora agents bind ${b.agent_id} ${b.slot}=<connection>`,
    );
  });
  // The owners, among the user and their service accounts, that own a schedule.
  lines.push(
    `${pad("Schedules:")}${result.schedule_owners.length ? `owners ${result.schedule_owners.join(", ")} are refused when they fire` : "none"}`,
  );
  if (result.connections.length) {
    lines.push(
      `${pad("Kept:")}${name}'s connections ${result.connections.join(", ")} and their sealed passwords.`,
      `${cont}Remove them with: ixora connections remove ${name}/${result.connections[0]}`,
    );
  }
  return lines.join("\n");
}

usersCommand
  .command("disable")
  .argument("[name]", "User name; omit it to choose in a terminal", parseUserName)
  .description("Disable a user: sign them out everywhere and revoke their service accounts")
  .option("--yes", "Disable without the confirmation prompt")
  .action(async (nameArg: string | undefined, _options, cmd: Command) => {
    try {
      // The picker leaves out the caller: disabling yourself signs you out everywhere.
      const me =
        nameArg === undefined && canPick(cmd)
          ? (await getClient(cmd).request<{ name?: string }>("GET", "/auth/me")).name
          : undefined;
      const name = await resolveUser(
        cmd,
        nameArg,
        (u) => u.status !== "disabled" && u.name !== me,
        `No users on ${instanceLabel(cmd)} to disable. Invite one first: ixora users invite`,
      );
      if (!cmd.opts().yes) {
        if (!process.stdin.isTTY) {
          throw new ConfigError("No terminal to confirm in. Pass --yes to disable without a prompt.");
        }
        const plan = await disablePlan(cmd, name);
        process.stderr.write(`Disable ${name} on ${instanceLabel(cmd)}? This will:\n${plan.join("\n")}\n`);
        if (!(await confirmPrompt("Continue?"))) {
          process.stderr.write("Nothing changed.\n");
          return;
        }
      }
      const result = await getClient(cmd).request<DisableResult>("POST", userPath(name, ":disable"));
      reportMutation(cmd, result as unknown as JsonObject, disableReport(name, result));
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, urlContext(cmd));
    }
  });

usersCommand
  .command("enable")
  .argument("[name]", "User name; omit it to choose a disabled user in a terminal", parseUserName)
  .description("Enable a disabled user (restores no credential: follow with `users reset`)")
  .action(async (nameArg: string | undefined, _options, cmd: Command) => {
    try {
      const name = await resolveUser(
        cmd,
        nameArg,
        (u) => u.status === "disabled",
        `No disabled users on ${instanceLabel(cmd)}. \`ixora users list\` shows each user's status.`,
      );
      const result = await getClient(cmd).request<JsonObject>("POST", userPath(name, ":enable"));
      reportMutation(cmd, result, `Enabled ${name}.`);
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, urlContext(cmd));
    }
  });

usersCommand
  .command("reset")
  .argument("[name]", "User name; omit it to choose in a terminal", parseUserName)
  .description("Issue a new one-time code: an invite code for an invited user, else a reset code")
  .option(
    "--expires-in-hours <n>",
    "Hours until the code expires (1-720; default 72 for an invite, 24 for a reset)",
    parseHours,
  )
  .action(async (nameArg: string | undefined, _options, cmd: Command) => {
    try {
      const name = await resolveUser(
        cmd,
        nameArg,
        (u) => u.status !== "disabled",
        `No users on ${instanceLabel(cmd)} to reset. Invite one first: ixora users invite`,
      );
      const hours = cmd.opts<{ expiresInHours?: number }>().expiresInHours;
      const issued = await getClient(cmd).request<IssuedCode>(
        "POST",
        userPath(name, ":reset"),
        jsonBody(hours === undefined ? {} : { expires_in_hours: hours }),
      );
      if (getOutputFormat(cmd) !== "table") {
        printJson(issued);
        return;
      }
      printCode(
        issued.purpose === "invite"
          ? `New invite code for ${issued.name}; the previous code no longer works. Expires ${utc(issued.expires_at)}:`
          : `Reset code for ${issued.name}, expires ${utc(issued.expires_at)}:`,
        issued.code,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, urlContext(cmd));
    }
  });

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** What a removal deletes (or deleted), one line per kind, then the rows per table. */
function removalLines(result: RemoveResult): string[] {
  const pad = (label: string) => `  ${label.padEnd(19)}`;
  const list = (items: string[]) => (items.length ? items.join(", ") : "none");
  const lines = [
    `${pad("Connections:")}${list(result.connections)}`,
    `${pad("Service accounts:")}${list(result.service_accounts)}`,
    `${pad("Toolkits:")}${list(result.toolkits)}`,
    `${pad("Agents:")}${list(result.agents)}`,
    `${pad("Bindings:")}${list(result.bindings.map((b) => `${b.agent_id}/${b.slot} (${b.connection})`))}`,
  ];
  if (result.reassigned_toolkits.length) {
    lines.push(`${pad("Kept as yours:")}instance toolkits ${result.reassigned_toolkits.join(", ")}`);
  }
  if (result.disabled_schedules) {
    lines.push(
      `${pad("Schedules:")}${plural(result.disabled_schedules, "schedule")} of other users aimed at these agents ${result.disabled_schedules === 1 ? "is" : "are"} disabled`,
    );
  }
  const tables = Object.entries(result.rows);
  const width = Math.max(0, ...tables.map(([table]) => table.length));
  lines.push(`${pad("Rows:")}${plural(tables.reduce((n, [, rows]) => n + rows, 0), "row")} in ${plural(tables.length, "table")}`);
  for (const [table, rows] of tables) lines.push(`    ${table.padEnd(width)}  ${rows}`);
  return lines;
}

usersCommand
  .command("remove")
  .argument("[name]", "User name; omit it to choose in a terminal", parseUserName)
  .description(
    "Remove a user and all their data for good: keys, service accounts, connections, agents, sessions, memories",
  )
  .option("--yes", "Remove without the preview and confirmation prompt")
  .action(async (nameArg: string | undefined, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      // The picker leaves out the caller: nobody removes themselves.
      const me =
        nameArg === undefined && canPick(cmd)
          ? (await client.request<{ name?: string }>("GET", "/auth/me")).name
          : undefined;
      const name = await resolveUser(
        cmd,
        nameArg,
        (u) => u.name !== me,
        `No other users on ${instanceLabel(cmd)}. \`${CLI_NAME} users list\` shows the users.`,
      );
      if (!cmd.opts().yes) {
        if (!process.stdin.isTTY) {
          throw new ConfigError("No terminal to confirm in. Pass --yes to remove without a prompt.");
        }
        const preview = await client.request<RemoveResult>("DELETE", `${userPath(name)}?dry_run=true`);
        process.stderr.write(
          `Remove ${name} (${preview.role ?? "-"}, ${preview.status}) from ${instanceLabel(cmd)}? This deletes, for good:\n${removalLines(preview).join("\n")}\n`,
        );
        if (!(await confirmAction("Continue?"))) {
          process.stderr.write("Nothing changed.\n");
          return;
        }
      }
      const result = await client.request<RemoveResult>("DELETE", userPath(name));
      const report = [`Removed ${name}. The name is free for a new invite.`, ...removalLines(result)];
      if (result.bindings.length) {
        report.push(`  Slots those bindings filled are unbound: ${CLI_NAME} agents bind <agent> <slot>=<connection>`);
      }
      reportMutation(cmd, result as unknown as JsonObject, report.join("\n"));
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, urlContext(cmd));
    }
  });
