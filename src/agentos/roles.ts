import type { AgentOSClient } from "@ibm/agentos-sdk";
import chalk from "chalk";
import { Argument, Command, InvalidArgumentError, Option } from "commander";
import { confirmPrompt, isPromptCancellation, jsonBody } from "../lib/agentos-admin.js";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { ConfigError, describeError, handleError } from "../lib/agentos-errors.js";
import {
  getOutputFormat,
  outputDetail,
  outputList,
  printJson,
  reportMutation,
  writeError,
} from "../lib/agentos-output.js";
import { canPick, needArgument, pickOne } from "../lib/agentos-pick.js";
import { checkbox } from "../lib/lazy-deps.js";
import { CLI_NAME } from "../lib/constants.js";

// `ixora roles`: the named scope sets a user or a service account holds. A
// role is live: an edit applies to everyone who holds it on their next
// request. Anyone can read roles and the scope catalog; changing a role takes
// the admin role. `GET /auth/scopes` lists every scope the instance knows,
// `/auth/roles` reads and writes the roles.

export const ADMIN_SCOPE = "agent_os:admin";
const ACTIONS = ["read", "write", "delete", "run"] as const;
/** Resources agno scopes per id: `agents:<agent-id>:run`. */
const PER_RESOURCE = new Set(["agents", "teams", "workflows"]);
/** The built-in roles `reset` restores. */
const BUILTIN_ROLES = ["admin", "member", "scheduler"];
/** The built-in role the instance's scheduler-worker account holds; it is locked. */
export const SCHEDULER_ROLE = "scheduler";
const ROLE_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

type Action = (typeof ACTIONS)[number];
type JsonObject = Record<string, unknown>;

interface ScopeCell {
  scope: string;
  privileged: boolean;
  /** Only the admin role may hold it: it cannot be put in a role. */
  reserved: boolean;
  held: boolean;
}

/** `GET /auth/scopes`: the scope matrix, rows in display order. */
interface ScopeCatalog {
  resources: { resource: string; actions: Partial<Record<Action, ScopeCell>> }[];
}

/** A role as `/auth/roles` returns it. `users` and `service_accounts` are null for a non-admin. */
export interface Role {
  name: string;
  description: string | null;
  builtin: boolean;
  locked: boolean;
  default: boolean;
  privileged: boolean;
  scopes: string[];
  users: number | null;
  service_accounts: number | null;
  /** The caller may give this role to their service accounts. */
  grantable: boolean;
}

/** `PATCH /auth/roles/{name}` and `POST /auth/roles/{name}:reset`. */
interface RoleChange {
  role: Role;
  resynced_service_accounts: string[];
}

interface EditOptions {
  add: string[];
  remove: string[];
  scope: string[];
  description?: string;
  default?: boolean;
  yes?: boolean;
}

function parseRoleName(value: string): string {
  if (value === SCHEDULER_ROLE) {
    throw new InvalidArgumentError(`${value} is built in: the instance's scheduler-worker account holds it.`);
  }
  if (BUILTIN_ROLES.includes(value)) {
    throw new InvalidArgumentError(
      `${value} is built in. Restore a deleted member with \`${CLI_NAME} roles reset member\`.`,
    );
  }
  if (!ROLE_NAME.test(value)) {
    throw new InvalidArgumentError("Use 1-32 lowercase letters, digits, '_' or '-', starting with a letter.");
  }
  return value;
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function unique(items: string[]): string[] {
  return [...new Set(items)];
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function rolePath(name: string, action = ""): string {
  return `/auth/roles/${encodeURIComponent(name)}${action}`;
}

/** agno's `get_privileged_scopes`: write or delete, the admin scope, or any service_accounts scope. */
export function isPrivileged(scope: string): boolean {
  const parts = scope.split(":");
  const action = parts[parts.length - 1];
  return scope === ADMIN_SCOPE || action === "write" || action === "delete" || parts[0] === "service_accounts";
}

/** The catalog cell a scope names: `resource:action`, or `agents|teams|workflows:<id>:action`. */
function cellOf(catalog: ScopeCatalog, scope: string): ScopeCell | undefined {
  const parts = scope.split(":");
  let resource: string | undefined;
  let action: string | undefined;
  if (parts.length === 2) [resource, action] = parts;
  else if (parts.length === 3 && parts[1] && !/\s/.test(parts[1]) && PER_RESOURCE.has(parts[0] ?? "")) {
    [resource, , action] = parts;
  }
  const actions = catalog.resources.find((r) => r.resource === resource)?.actions;
  return actions && action !== undefined && Object.hasOwn(actions, action) ? actions[action as Action] : undefined;
}

/** A scope the catalog lists, or its per-agent/team/workflow form (`agents:<id>:run`). */
function isKnownScope(catalog: ScopeCatalog, scope: string): boolean {
  return scope === ADMIN_SCOPE || cellOf(catalog, scope) !== undefined;
}

/** The store keeps `agents:*:run` as `agents:run`; the CLI compares in that form. */
function normalizeScope(scope: string): string {
  const [resource, id, action, ...rest] = scope.split(":");
  return id === "*" && action !== undefined && rest.length === 0 ? `${resource}:${action}` : scope;
}

/** Refuse a scope no role can hold: reserved for the admin role, or not in the catalog. */
function checkGrantable(catalog: ScopeCatalog, scopes: string[]): void {
  for (const scope of scopes) {
    if (scope === ADMIN_SCOPE || cellOf(catalog, scope)?.reserved) {
      throw new ConfigError(`${scope} belongs to the admin role only.`);
    }
    if (!isKnownScope(catalog, scope)) {
      throw new ConfigError(`Unknown scope '${scope}'. List the scopes with: ${CLI_NAME} roles scopes`);
    }
  }
}

/** Every scope a role may hold, as checkbox choices: the catalog's cells except the reserved ones. */
function scopeChoices(catalog: ScopeCatalog): { name: string; value: string; checked?: boolean }[] {
  return catalog.resources.flatMap((r) =>
    ACTIONS.flatMap((a) => {
      const cell = r.actions[a];
      return cell && !cell.reserved ? [{ name: cell.scope, value: cell.scope }] : [];
    }),
  );
}

export async function listRoles(client: AgentOSClient): Promise<Role[]> {
  return client.request<Role[]>("GET", "/auth/roles");
}

/**
 * Choose one of `roles`, each shown with its description (else its scope
 * count) and starting on the default role. `disable` gives the reason a role
 * cannot be taken, shown beside it; `empty` is the error when none can.
 */
export async function pickRole(
  roles: Role[],
  opts: {
    empty: string;
    message?: string;
    disable?: (role: Role) => string | false;
    /** The text beside a role's name, in place of its description. */
    detail?: (role: Role) => string;
  },
): Promise<Role> {
  const choices = roles.map((r) => ({
    name: `${r.name}  ${chalk.dim(opts.detail?.(r) ?? r.description ?? plural(r.scopes.length, "scope"))}`,
    value: r,
    disabled: opts.disable?.(r) ?? false,
  }));
  const start = choices.find((c) => c.value.default && !c.disabled)?.value;
  return pickOne(opts.message ?? "Role", choices, { empty: opts.empty, default: start });
}

/** The named role, else one chosen in a terminal among those `disable` admits. */
async function resolveRole(
  cmd: Command,
  name: string | undefined,
  opts: { disable?: (role: Role) => string | false; empty: string },
): Promise<string> {
  if (name !== undefined) return name;
  if (!canPick(cmd)) throw needArgument("a role name", `${CLI_NAME} roles list`);
  return (await pickRole(await listRoles(getClient(cmd)), opts)).name;
}

/** True when a write may go ahead: `--yes`, or the user's yes at a prompt. */
export async function confirmed(yes: boolean | undefined, message: string, verb: string): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) {
    throw new ConfigError(`No terminal to confirm in. Pass --yes to ${verb} without a prompt.`);
  }
  if (await confirmPrompt(message)) return true;
  process.stderr.write("Nothing changed.\n");
  return false;
}

function rescoped(accounts: string[]): string[] {
  return accounts.length ? [`Re-scoped ${plural(accounts.length, "service account")}: ${accounts.join(", ")}.`] : [];
}

/** The first line, then each further line indented under it. */
function report(lines: string[]): string {
  return lines.map((line, i) => (i === 0 ? line : `  ${line}`)).join("\n");
}

/** One row per resource, ✓ where `mark` says the cell is covered, · where it is not, - where it is no scope. */
function matrix(catalog: ScopeCatalog, mark: (cell: ScopeCell) => boolean): string[] {
  const width = Math.max(18, ...catalog.resources.map((r) => r.resource.length + 2));
  const widths: Record<Action, number> = { read: 6, write: 7, delete: 8, run: 3 };
  const line = (first: string, cells: string[]) =>
    `${first.padEnd(width)}${cells.map((c, i) => c.padEnd(widths[ACTIONS[i] as Action])).join("")}`.trimEnd();
  return [
    line("RESOURCE", ACTIONS.map((a) => a.toUpperCase())),
    ...catalog.resources.map((row) =>
      line(
        row.resource,
        ACTIONS.map((a) => {
          const cell = row.actions[a];
          return cell ? (mark(cell) ? "✓" : "·") : "-";
        }),
      ),
    ),
  ];
}

/** What a role grants as a matrix cell test: the cell's scope, or the admin scope. */
function grants(role: Role): (cell: ScopeCell) => boolean {
  const scopes = new Set(role.scopes);
  return (cell) => scopes.has(ADMIN_SCOPE) || scopes.has(cell.scope);
}

/** The role's per-agent, per-team and per-workflow scopes, which no matrix cell shows. */
function perResourceLine(role: Role): string[] {
  const scoped = role.scopes.filter((s) => s.split(":").length === 3);
  return scoped.length ? [`Per resource: ${scoped.join(", ")}`] : [];
}

export const rolesCommand = new Command("roles").description(
  "Define roles: named scope sets that users and service accounts hold (admin to change)",
);

rolesCommand
  .command("list")
  .description("List roles with their scope count, holders, and whether you can grant them")
  .action(async (_options, cmd: Command) => {
    try {
      const roles = await listRoles(getClient(cmd));
      const count = (n: number | null) => (n === null ? "-" : String(n));
      const rows =
        getOutputFormat(cmd) === "table"
          ? roles.map((r) => ({
              name: r.locked ? `${r.name} (locked)` : r.name,
              default: r.default ? "✓" : "",
              scopes: String(r.scopes.length),
              users: count(r.users),
              service_accounts: count(r.service_accounts),
              grantable: r.grantable ? "✓" : "",
              description: r.description ?? "-",
            }))
          : (roles as unknown as JsonObject[]);
      await outputList(cmd, rows, {
        columns: ["NAME", "DEFAULT", "SCOPES", "USERS", "SERVICE ACCOUNTS", "GRANTABLE", "DESCRIPTION"],
        keys: ["name", "default", "scopes", "users", "service_accounts", "grantable", "description"],
        hints: { name: { protected: true }, description: { priority: 1 } },
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

rolesCommand
  .command("show")
  .argument("[name]", "Role name; omit it to choose in a terminal")
  .description("Show a role: who holds it, what it grants, and whether you can grant it")
  .action(async (nameArg: string | undefined, _options, cmd: Command) => {
    try {
      const name = await resolveRole(cmd, nameArg, {
        empty: `No roles on ${instanceLabel(cmd)}. \`${CLI_NAME} roles list\` shows the roles.`,
      });
      const client = getClient(cmd);
      const role = await client.request<Role>("GET", rolePath(name));
      if (getOutputFormat(cmd) !== "table") {
        outputDetail(cmd, role as unknown as JsonObject, { labels: [], keys: [] });
        return;
      }
      const count = (n: number | null) => (n === null ? "-" : String(n));
      outputDetail(
        cmd,
        {
          name: role.name,
          description: role.description ?? "-",
          builtin: role.builtin ? (role.locked ? "yes (locked)" : "yes") : "no",
          default: role.default ? "yes" : "no",
          users: count(role.users),
          service_accounts: count(role.service_accounts),
          grantable: role.grantable ? "yes" : "no",
        },
        {
          labels: ["Name", "Description", "Built in", "Default", "Users", "Service accounts", "You can grant"],
          keys: ["name", "description", "builtin", "default", "users", "service_accounts", "grantable"],
        },
      );
      const catalog = await client.request<ScopeCatalog>("GET", "/auth/scopes");
      process.stdout.write(
        `\n${[
          ...matrix(catalog, grants(role)),
          "✓ granted   · not granted   - not a scope",
          ...perResourceLine(role),
        ].join("\n")}\n`,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, urlContext(cmd));
    }
  });

rolesCommand
  .command("create")
  .argument("<name>", "Role name: 1-32 lowercase letters, digits, '_' or '-', starting with a letter", parseRoleName)
  .description("Create a role (admin); then give it to users and service accounts")
  .option("--scope <scope>", `Scope to grant, repeatable (see \`${CLI_NAME} roles scopes\`)`, collect, [])
  .option("--description <text>", "What the role is for")
  .action(async (name: string, _options, cmd: Command) => {
    try {
      const opts = cmd.opts<{ scope: string[]; description?: string }>();
      let scopes = unique(opts.scope.map(normalizeScope));
      if (scopes.length === 0 && !canPick(cmd)) {
        throw new ConfigError(
          `Pass --scope <scope>, repeatable. List them with \`${CLI_NAME} roles scopes\`.`,
        );
      }
      const client = getClient(cmd);
      const catalog = await client.request<ScopeCatalog>("GET", "/auth/scopes");
      checkGrantable(catalog, scopes);
      if (scopes.length === 0) {
        scopes = await checkbox(
          { message: "Scopes for the role", choices: scopeChoices(catalog), required: true, pageSize: 15 },
          { output: process.stderr },
        );
      }
      const body: JsonObject = { name, scopes };
      if (opts.description !== undefined) body.description = opts.description;
      const role = await client.request<Role>("POST", "/auth/roles", jsonBody(body));
      reportMutation(
        cmd,
        role as unknown as JsonObject,
        `Created role ${role.name} with ${plural(role.scopes.length, "scope")}. Assign it: \`${CLI_NAME} users role <user> ${role.name}\` or \`${CLI_NAME} sa create <account> --role ${role.name}\`.`,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, urlContext(cmd));
    }
  });

rolesCommand
  .command("edit")
  .argument("[name]", "Role name; omit it to choose in a terminal")
  .description("Change a role's scopes, description or default status (admin); holders pick it up on their next request")
  .option("--add <scope>", "Scope to add, repeatable", collect, [])
  .option("--remove <scope>", "Scope to remove, repeatable", collect, [])
  .addOption(
    new Option("--scope <scope>", "Replace the role's scopes with this list, repeatable")
      .argParser(collect)
      .default([])
      .conflicts(["add", "remove"]),
  )
  .option("--description <text>", "New description; '' clears it")
  .option("--default", "Make this the role invites get when none is given")
  .option("--yes", "Add privileged scopes to a role that service accounts hold without asking")
  .action(async (nameArg: string | undefined, _options, cmd: Command) => {
    try {
      const opts = cmd.opts<EditOptions>();
      const scopeFlags = opts.add.length + opts.remove.length + opts.scope.length > 0;
      // No flag at all: edit the scopes as a checklist.
      const interactive = !scopeFlags && opts.description === undefined && !opts.default;
      if (interactive && !canPick(cmd)) {
        throw new ConfigError("Pass --add, --remove, --scope, --description or --default.");
      }
      const name = await resolveRole(cmd, nameArg, {
        disable: (r) => r.locked && "locked",
        empty: `No roles on ${instanceLabel(cmd)} to edit. \`${CLI_NAME} roles list\` shows the roles.`,
      });
      const client = getClient(cmd);
      const role = await client.request<Role>("GET", rolePath(name));
      if (role.locked) {
        throw new ConfigError(
          role.name === "admin"
            ? `The admin role is locked: it always holds ${ADMIN_SCOPE}.`
            : `The ${role.name} role is locked: the instance sets its scopes.`,
        );
      }

      // The full list to send, or undefined when the edit leaves the scopes alone.
      let next: string[] | undefined;
      const catalog =
        opts.scope.length > 0 || opts.add.length > 0 || interactive
          ? await client.request<ScopeCatalog>("GET", "/auth/scopes")
          : undefined;
      if (opts.scope.length > 0) {
        next = unique(opts.scope.map(normalizeScope));
      } else if (scopeFlags) {
        const remove = opts.remove.map(normalizeScope);
        const absent = remove.find((s) => !role.scopes.includes(s));
        if (absent) {
          throw new ConfigError(
            `${role.name} does not grant ${absent}. \`${CLI_NAME} roles show ${role.name}\` lists its scopes.`,
          );
        }
        next = unique([...role.scopes.filter((s) => !remove.includes(s)), ...opts.add.map(normalizeScope)]);
      } else if (interactive && catalog) {
        const cells = scopeChoices(catalog);
        const known = new Set(cells.map((c) => c.value));
        // The role's per-agent scopes are no catalog cell; keep them on offer so they are not dropped.
        const kept = role.scopes.filter((s) => !known.has(s)).map((s) => ({ name: s, value: s }));
        next = await checkbox(
          {
            message: `Scopes for ${role.name}`,
            choices: [...cells, ...kept].map((c) => ({ ...c, checked: role.scopes.includes(c.value) })),
            required: true,
            pageSize: 15,
          },
          { output: process.stderr },
        );
      }

      const added = next?.filter((s) => !role.scopes.includes(s)) ?? [];
      if (catalog) checkGrantable(catalog, added);
      if (next?.length === 0) {
        throw new ConfigError(
          `A role needs at least one scope. Delete it with \`${CLI_NAME} roles delete ${role.name}\` instead.`,
        );
      }
      const privileged = added.filter(isPrivileged);
      const reach = role.service_accounts ?? 0;
      if (privileged.length > 0 && reach > 0) {
        const list = privileged.join(", ");
        if (
          !(await confirmed(
            opts.yes,
            `Adding ${list} to ${role.name} reaches its ${plural(reach, "service account")}. Continue?`,
            `add ${list} to ${role.name}`,
          ))
        ) {
          return;
        }
      }

      const body: JsonObject = {};
      if (next) body.scopes = next;
      if (opts.description !== undefined) body.description = opts.description;
      if (opts.default) body.default = true;
      const result = await client.request<RoleChange>("PATCH", rolePath(role.name), jsonBody(body));

      const after = new Set(result.role.scopes);
      const before = new Set(role.scopes);
      const plus = result.role.scopes.filter((s) => !before.has(s)).length;
      const minus = role.scopes.filter((s) => !after.has(s)).length;
      const lines = [
        `Updated ${role.name}: ${plural(result.role.scopes.length, "scope")}${plus + minus > 0 ? ` (+${plus} −${minus})` : ""}.`,
      ];
      if (next && plus + minus === 0 && opts.description === undefined && !opts.default) {
        lines.push("No scope changed; its service accounts were re-checked.");
      }
      lines.push(...rescoped(result.resynced_service_accounts));
      if (opts.default) lines.push(`${role.name} is now the default role for invites.`);
      reportMutation(cmd, result as unknown as JsonObject, report(lines));
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, urlContext(cmd));
    }
  });

/** Print a `role_in_use` refusal with the users and service accounts that hold the role. */
async function printRoleInUse(cmd: Command, err: unknown, name: string): Promise<boolean> {
  if ((err as { errorId?: unknown } | null)?.errorId !== "role_in_use") return false;
  const lines = [describeError(err, urlContext(cmd)).message];
  try {
    const client = getClient(cmd);
    const [users, accounts] = await Promise.all([
      client.request<{ name: string; role: string | null }[]>("GET", "/auth/users"),
      client.request<{ name: string; role: string | null }[]>("GET", "/auth/service-accounts?include_revoked=false"),
    ]);
    const held = (rows: { name: string; role: string | null }[]) =>
      rows.filter((r) => r.role === name).map((r) => r.name);
    if (held(users).length) lines.push(`  Users: ${held(users).join(", ")}`);
    if (held(accounts).length) lines.push(`  Service accounts: ${held(accounts).join(", ")}`);
  } catch {
    // The refusal already says how many hold it; the lists are a courtesy.
  }
  writeError(lines.join("\n"));
  process.exitCode = 1;
  return true;
}

rolesCommand
  .command("delete")
  .argument("[name]", "Role name; omit it to choose in a terminal")
  .description("Delete a role (admin): nobody may hold it, and it is not the default for invites")
  .option("--yes", "Delete without the confirmation prompt")
  .action(async (nameArg: string | undefined, _options, cmd: Command) => {
    let name = nameArg;
    try {
      name = await resolveRole(cmd, nameArg, {
        disable: (r) => (r.locked && "locked") || (r.default && "default for invites"),
        empty: `No roles on ${instanceLabel(cmd)} to delete. \`${CLI_NAME} roles list\` shows the roles.`,
      });
      if (!(await confirmed(cmd.opts().yes, `Delete role ${name}?`, "delete"))) return;
      await getClient(cmd).request("DELETE", rolePath(name));
      reportMutation(cmd, { name, action: "deleted" }, `Deleted role ${name}.`);
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      if (name !== undefined && (await printRoleInUse(cmd, err, name))) return;
      handleError(err, urlContext(cmd));
    }
  });

rolesCommand
  .command("reset")
  .addArgument(new Argument("[name]", "Built-in role to restore; omit it to choose in a terminal").choices(BUILTIN_ROLES))
  .description("Restore a built-in role (admin, member or scheduler) to its shipped scopes (admin); a deleted member comes back")
  .option("--yes", "Reset without the confirmation prompt")
  .action(async (nameArg: string | undefined, _options, cmd: Command) => {
    try {
      let name = nameArg;
      if (name === undefined) {
        if (!canPick(cmd)) throw needArgument("a role name (admin, member or scheduler)");
        name = await pickOne(
          "Role to reset",
          BUILTIN_ROLES.map((r) => ({ name: r, value: r })),
          { empty: "No built-in roles." },
        );
      }
      if (
        !(await confirmed(
          cmd.opts().yes,
          `Reset ${name} to its shipped scopes? Changes made to it since are lost.`,
          "reset",
        ))
      ) {
        return;
      }
      const result = await getClient(cmd).request<RoleChange>("POST", rolePath(name, ":reset"));
      reportMutation(
        cmd,
        result as unknown as JsonObject,
        report([
          `Reset ${name} to the shipped template: ${plural(result.role.scopes.length, "scope")}.`,
          ...rescoped(result.resynced_service_accounts),
        ]),
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, urlContext(cmd));
    }
  });

rolesCommand
  .command("scopes")
  .description("Show every scope: which you hold, or with --role which a role grants")
  .option("--role <name>", "Show what this role grants instead of what you hold")
  .action(async (_options, cmd: Command) => {
    try {
      const roleName = cmd.opts<{ role?: string }>().role;
      const client = getClient(cmd);
      const [catalog, role] = await Promise.all([
        client.request<ScopeCatalog>("GET", "/auth/scopes"),
        roleName === undefined ? undefined : client.request<Role>("GET", rolePath(roleName)),
      ]);
      if (getOutputFormat(cmd) !== "table") {
        if (!role) {
          printJson(catalog);
          return;
        }
        // With --role, each cell says whether the role grants it, in place of
        // the caller's own `held`.
        const granted = grants(role);
        printJson({
          role: role.name,
          resources: catalog.resources.map((row) => ({
            resource: row.resource,
            actions: Object.fromEntries(
              Object.entries(row.actions).map(([action, cell]) => {
                const { held: _held, ...rest } = cell as ScopeCell;
                return [action, { ...rest, granted: granted(cell as ScopeCell) }];
              }),
            ),
          })),
          per_resource: role.scopes.filter((s) => s.split(":").length === 3),
        });
        return;
      }
      const lines = [
        ...matrix(catalog, role ? grants(role) : (cell) => cell.held),
        role ? `✓ ${role.name} grants it   · it does not   - not a scope` : "✓ you hold it   · you do not   - not a scope",
        ...(role ? perResourceLine(role) : []),
        "WRITE, DELETE and every service_accounts scope are privileged: a service account gets them only with --allow-privileged.",
        "users:write, users:delete, config:write, vault:write and vault:delete belong to the admin role only.",
        "One agent: agents:<agent-id>:run (teams and workflows take the same form).",
      ];
      process.stdout.write(`${lines.join("\n")}\n`);
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });
