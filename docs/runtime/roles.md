# `ixora roles`

A role is a named set of scopes. Every user and every service account holds one role. The role decides what the holder may do on the instance.

```bash
ixora roles list
ixora roles show [name]
ixora roles create <name> [--scope <scope>]... [--description <text>]
ixora roles edit [name] [--add <scope>]... [--remove <scope>]... [--scope <scope>]... [--description <text>] [--default] [--yes]
ixora roles delete [name] [--yes]
ixora roles reset [name] [--yes]
ixora roles scopes [--role <name>]
```

- Anyone signed in can run `list`, `show`, and `scopes`.
- `create`, `edit`, `delete`, and `reset` need the admin role. A service account cannot run them, even one that holds the admin role (`403 people_only`).
- Roles are live. An edit applies to every holder on their next request, with no new sign-in and no new token. The instance reads the holder's role on each request.
- An access token carries no scopes, except an admin's, which carries `agent_os:admin`. Only the role grants access.
- Role scopes only allow. A role cannot deny a scope.
- A user or service account holds one role.
- Every change to a role or to who holds it is recorded in the [audit trail](audit.md).

**Omitted arguments.** In a terminal with table output, omit the role name and the CLI asks you to choose from the roles the command applies to. Without a terminal, or with `-o json` or `-o compact`, the name is required and the command fails with `Give <argument>, or run in a terminal to be asked`.

---

## Built-in roles

The instance ships three roles. Nothing else is predefined.

| Role | Scopes | Notes |
|---|---|---|
| `admin` | `agent_os:admin` | Locked: it cannot be edited or deleted. It covers every scope. |
| `member` | The shipped member set: what a person needs to build and run agents on their own connections. `ixora roles show member` lists it | The default role for `users invite`. You can edit it. It cannot be deleted while it is the default. |
| `scheduler` | agno's scheduler scopes (read and run on agents, teams, workflows and Mini Agent, `schedules:read` and `:run`, read on Goals and the wiki, and read and write on Projects and Tasks), plus read and run on Ixora Assistant and Platform Builder | Locked: it cannot be edited or deleted. Only the instance's system service account `scheduler-worker` holds it, which fires schedules and Routines. Nobody can give it to a person or a minted account (`409 role_reserved`). |

- A release that adds scopes to the shipped `member` set adds only the new scopes to your instance's `member` role at the next start. A scope you removed stays removed.
- `ixora roles reset member` puts the shipped scopes back. It also brings back a deleted `member`.
- `ixora roles reset admin` re-applies `agent_os:admin`. It repairs a damaged `admin` role. `ixora roles reset scheduler` does the same for the `scheduler` role.
- Other roles are yours: `create` them for a product, a client, or a kind of user.

---

## Scopes

A scope is `<resource>:<action>`. The actions are `read`, `write`, `delete`, and `run`. `ixora roles scopes` lists every scope the instance knows.

```text
$ ixora roles scopes -i prod
RESOURCE          READ  WRITE  DELETE  RUN
agents            ✓     ·      ✓       ✓
approvals         ✓     ✓      ·       -
components        ✓     ✓      ✓       -
config            ✓     ·      -       -
evals             ✓     ✓      ✓       -
knowledge         ✓     ✓      ✓       -
learnings         ✓     ✓      ✓       -
memories          ✓     ✓      ✓       -
metrics           ✓     ·      -       -
registry          ·     -      -       -
schedules         ✓     ✓      ✓       -
service_accounts  ✓     ✓      ✓       -
sessions          ✓     ✓      ✓       -
teams             ✓     ·      ·       ✓
traces            ✓     -      -       -
workflows         ✓     ·      ·       ✓
connections       ✓     ✓      ✓       ✓
skills            ✓     ✓      ✓       -
toolkits          ✓     ✓      ✓       -
users             ·     ·      ·       -
vault             ·     ·      ·       -
✓ you hold it   · you do not   - not a scope
WRITE, DELETE and every service_accounts scope are privileged: a service account gets them only with --allow-privileged.
users:write, users:delete, config:write, vault:write and vault:delete belong to the admin role only.
One agent: agents:<agent-id>:run (teams and workflows take the same form).
```

- Without `--role`, `✓` marks the scopes you hold.
- With `--role <name>`, `✓` marks the scopes that role grants, and a `Per resource:` line lists the role's one-agent scopes, which no matrix cell can show.
- `-o json` prints the catalog the matrix is drawn from.
- **One agent.** `agents:<agent-id>:run` grants one agent only. `teams:<team-id>:run`, `workflows:<workflow-id>:run`, and the `:read` forms work the same way. `agents:*:run` means every agent and is stored as `agents:run`. A role with one-agent scopes needs no global `agents` scope: `ixora agents list` shows the agents it can read.
- **Privileged scopes** are every `write` and `delete` scope and every `service_accounts` scope. A service account gets a role that holds one only when its minter passes `--allow-privileged`.
- **Admin-only scopes** cannot be put in any role: `users:write`, `users:delete`, `config:write`, `vault:write`, `vault:delete`, and `agent_os:admin`. Only the `admin` role holds them, through `agent_os:admin`. Each one lets its holder act as an admin.

---

## `list`

```text
$ ixora roles list -i prod
  NAME             DEFAULT   SCOPES   USERS   SERVICE ACCOUNTS   GRANTABLE   DESCRIPTION
 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  admin (locked)             1        1       0                  ✓           Administers the instance: every scope.
  member           ✓         46       3       1                  ✓           Builds and runs agents on their own connections.
  scheduler (locked)         20       0       0                              Runs schedules and Routines for their owners. Held only by the scheduler's service account, scheduler-worker.
  orders-portal              2        0       1                  ✓           The orders portal runs one agent.
```

- `DEFAULT` marks the role `users invite` gives when you name none.
- `SCOPES` counts the role's scopes.
- `USERS` and `SERVICE ACCOUNTS` count the holders. A member sees `-`.
- `GRANTABLE` marks the roles you can give to your own service accounts: you hold every scope in them. `scheduler` is never grantable.
- An admin sees every role. A member sees the roles they can grant, and their own.
- `-o json` prints `{data: [role]}`, where a role is `{name, description, builtin, locked, default, privileged, scopes, users, service_accounts, grantable}`.

---

## `show [name]`

```text
$ ixora roles show orders-portal -i prod
Name:              orders-portal
Description:       The orders portal runs one agent.
Built in:          no
Default:           no
Users:             0
Service accounts:  1
You can grant:     yes

RESOURCE          READ  WRITE  DELETE  RUN
agents            ·     ·      ·       ·
approvals         ·     ·      ·       -
components        ·     ·      ·       -
config            ·     ·      -       -
evals             ·     ·      ·       -
knowledge         ·     ·      ·       -
learnings         ·     ·      ·       -
memories          ·     ·      ·       -
metrics           ·     ·      -       -
registry          ·     -      -       -
schedules         ·     ·      ·       -
service_accounts  ·     ·      ·       -
sessions          ·     ·      ·       -
teams             ·     ·      ·       ·
traces            ·     -      -       -
workflows         ·     ·      ·       ·
connections       ·     ·      ·       ·
skills            ·     ·      ·       -
toolkits          ·     ·      ·       -
users             ·     ·      ·       -
vault             ·     ·      ·       -
✓ granted   · not granted   - not a scope
Per resource: agents:order-holds:read, agents:order-holds:run
```

- Shows who holds the role and what it grants. `Built in` reads `yes (locked)` for `admin` and `scheduler`.
- With no name, a terminal asks you to choose a role, starting on the default.
- `-o json` prints the role object.
- A member who asks for a role they cannot see gets `404 role_not_found`.

---

## `create <name>`

```bash
ixora roles create orders-portal --scope agents:order-holds:read --scope agents:order-holds:run -i prod
ixora roles create analyst --scope agents:read --scope agents:run --scope sessions:read \
  --description 'Runs agents and reads sessions' -i prod
ixora roles create viewer -i prod          # in a terminal: choose the scopes
```

```text
Success: Created role analyst with 3 scopes. Assign it: `ixora users role <user> analyst` or `ixora sa create <account> --role analyst`.
```

| Flag | Purpose |
|---|---|
| `--scope <scope>` | Scope to grant; repeatable. Checked against `roles scopes` before the request |
| `--description <text>` | What the role is for |

- The name is 1 to 32 lowercase letters, digits, `_`, or `-`, starting with a letter. `admin`, `member` and `scheduler` are built in and always refused; restore a deleted `member` with `roles reset member`.
- A role needs at least one scope.
- With no `--scope`, a terminal shows a checklist of every scope a role can hold. Without a terminal, the command fails before any request: ``Pass --scope <scope>, repeatable. List them with `ixora roles scopes`.``
- Before the request, the CLI refuses a scope that does not exist and a scope reserved for the admin role. The instance checks again.
- `-o json` prints the role object.

---

## `edit [name]`

```bash
ixora roles edit analyst --add agents:write --remove sessions:read -i prod
ixora roles edit analyst --scope agents:read --scope agents:run -i prod   # replace the whole list
ixora roles edit analyst --description 'Runs agents' -i prod
ixora roles edit analyst --default -i prod                                # invites get this role
ixora roles edit -i prod                                                  # choose the role, then edit its scopes
```

```text
Success: Updated analyst: 3 scopes (+1 −1).
  Re-scoped 1 service account: ci-nightly.
```

| Flag | Purpose |
|---|---|
| `--add <scope>` | Scope to add; repeatable |
| `--remove <scope>` | Scope to remove; repeatable. The role must hold it |
| `--scope <scope>` | Replace the role's scopes with this list; repeatable. Conflicts with `--add` and `--remove` |
| `--description <text>` | New description; `''` clears it |
| `--default` | Make this the role that `users invite` gives when no role is named |
| `--yes` | Add privileged scopes to a role that service accounts hold, without asking |

- With no flag, a terminal shows a checklist with the role's current scopes checked. Without a terminal, the command fails: `Pass --add, --remove, --scope, --description or --default.`
- The `admin` and `scheduler` roles are locked. The CLI refuses an edit with `The admin role is locked: it always holds agent_os:admin.` or `The scheduler role is locked: the instance sets its scopes.`, and the instance refuses an edit or a delete with `409 role_locked`.
- The edit leaves the role with at least one scope.
- **Service accounts follow the role.** Every service account that holds the role is re-scoped at once: it gets the role's scopes that its owner's role also grants. The command lists the accounts it re-scoped. A scope you add reaches them too, privileged scopes included, so when an edit adds a privileged scope to a role that service accounts hold, a terminal asks `Adding <scopes> to <role> reaches its <n> service account(s). Continue?`. Without a terminal, pass `--yes`.
- An edit that changes no scope but sends a scope flag still re-checks the role's service accounts, and says so: `No scope changed; its service accounts were re-checked.`
- `--default` prints `<role> is now the default role for invites.` The previous default stops being the default.
- `-o json` prints `{role, resynced_service_accounts}`.

---

## `delete [name]`

```text
$ ixora roles delete viewer -i prod
Delete role viewer? (y/N) y
Success: Deleted role viewer.
```

- A terminal confirms (default no). `--yes` skips the confirmation and is required without a terminal.
- A role is deleted only when nobody holds it and it is not the default. Otherwise the command refuses and names the holders:

  ```text
  Error: Role 'analyst' is held by 1 user(s) and 1 service account(s). Move them to another role, or revoke the accounts (`ixora sa revoke <name>`; an expired account can only be revoked), first. (409 role_in_use)
    Users: devuser
    Service accounts: ci-nightly
  ```

  Move users with `ixora users role`, and accounts with `ixora sa role`. An expired account cannot be moved: revoke it with `ixora sa revoke <name>`.
- Refusals: `409 role_locked` for `admin` and `scheduler`, `409 role_default` for the default role. Make another role the default first: `ixora roles edit <role> --default`.
- `-o json` prints `{name, action: "deleted"}`.

---

## `reset [name]`

```text
$ ixora roles reset admin -i prod
Reset admin to its shipped scopes? Changes made to it since are lost. (y/N) y
Success: Reset admin to the shipped template: 1 scope.
```

- Restores `admin`, `member` or `scheduler` to the scopes the instance ships. Other roles have no shipped form: `Allowed choices are admin, member, scheduler`.
- A terminal confirms (default no). `--yes` skips the confirmation and is required without a terminal.
- A deleted `member` comes back, and becomes the default role if no role is.
- Service accounts that hold the role are re-scoped. The command lists them.
- `-o json` prints `{role, resynced_service_accounts}`.

---

## Roles and service accounts

A service account holds one role, chosen when it is minted (`ixora sa create --role`) and changed with `ixora sa role`.

- The account's scopes are its role's scopes, narrowed to what its owner's role grants. `sa list` marks a narrowed account `(clamped)`.
- A role edit, a change to the owner's role, and `roles reset` re-scope every account they touch. A re-scope narrows or widens the account. It never revokes it. If the owner's role no longer covers anything the account's role grants, the account keeps working as a token with no scopes.
- A role bounds what the account reaches. The account sees and runs every published agent, team, and workflow the role covers, its owner's included, and changes only what it created. See [What it reaches](access.md#service-accounts-sa).
- A member can give their service accounts only roles whose scopes their own role holds (`403 role_exceeds_owner`). An admin holds every scope, so an admin can give any role. A role with privileged scopes, `admin` included, also needs `--allow-privileged`.
- Service accounts minted before roles have no role. They keep their stored scopes until `ixora sa role` gives them one.

See [Service accounts](access.md#service-accounts-sa).

---

## Recipes

One role per product. An admin defines what the product may do, then anyone who holds those scopes mints its account:

```bash
ixora roles create orders-portal --scope agents:order-holds:read --scope agents:order-holds:run -i prod
ixora sa create orders-portal --role orders-portal -i prod
```

Narrow what a kind of user may do:

```bash
ixora roles create analyst --scope agents:read --scope agents:run --scope sessions:read \
  --scope config:read -i prod
ixora users role devuser analyst -i prod
```

Change who invites become when no role is named:

```bash
ixora roles edit analyst --default -i prod
```

An MCP client's role is in [`mcp`](mcp.md#roles-for-mcp-clients).

---

## Errors

| Message | Status and id | Fix |
|---|---|---|
| ``No role '<name>'. List roles with `ixora roles list`.`` | `404 role_not_found` | Check the name. A member cannot see roles beyond those they can grant and their own |
| ``Role '<name>' exists. Change it with `ixora roles edit <name>`.`` | `409 role_exists` | Edit it, or choose another name |
| `Invalid role name '<name>': …` | `400 invalid_role_name` | Use 1 to 32 of a-z, 0-9, `_` and `-`, starting with a letter. `admin`, `member` and `scheduler` are built in |
| ``Unknown scope(s): <list>. List the scopes with `ixora roles scopes`.`` | `400 invalid_scope` | Check the spelling. A role also needs at least one scope |
| `<list> belong to the admin role only: …` | `400 scope_reserved` | These scopes cannot be put in a role. Make the person an admin instead |
| `The <name> role is built in and locked: it cannot be edited or deleted.` | `409 role_locked` | `admin` and `scheduler` cannot be edited or deleted. `roles reset <name>` repairs them |
| `The scheduler role belongs to the scheduler's own service account and cannot be given to a user or another service account.` | `409 role_reserved` | `users role`, `users invite --role` and `sa create --role` cannot give `scheduler`. Choose another role |
| `'<name>' is the default role for invites. Make another role the default first: …` | `409 role_default` | `ixora roles edit <role> --default`, then delete |
| `Role '<name>' is held by <n> user(s) and <m> service account(s). Move them to another role, or revoke the accounts (`ixora sa revoke <name>`; an expired account can only be revoked), first.` | `409 role_in_use` | `users role` and `sa role` move the holders; `sa revoke` clears an account |
| `Only the built-in roles admin, member and scheduler can be reset.` | `409 role_not_builtin` | Only `admin`, `member` and `scheduler` have a shipped form |
| `No default role is set. Pass a role.` | `400 role_required` | `users invite` with no `--role` needs a default. Set one with `roles edit <role> --default` |
| `… (403 people_only)` | `403` | A service account tried to change a role. Use a person's sign-in |
| `Insufficient permissions. Required scope(s): agent_os:admin` | `403` | `create`, `edit`, `delete`, and `reset` need the admin role |
