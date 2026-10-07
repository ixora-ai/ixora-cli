# Instances

An **instance** is one AgentOS server the CLI can target. `~/.ixora/ixora-systems.yaml` lists them. Each instance's credential is one key in `~/.ixora/.env`, `SYSTEM_<ID>_AGENTOS_KEY`, whose value the CLI keeps in the OS keyring when one is usable.

| Kind | What it is | Added by | Started by |
|---|---|---|---|
| `stack` | A local stack the CLI runs in containers | `ixora stack install`, `ixora stack add` | `ixora stack start` |
| `external` | An AgentOS URL that runs elsewhere | `ixora instances add` | Its own operator |
| `workspace` | An AgentOS codebase you cloned and run (gated: `ixora features enable workspace`) | `ixora workspace create` | `ixora workspace up`, inside the workspace |

Two command groups work on the list:

```bash
# Every kind
ixora instances                          # same as `instances list`
ixora instances list
ixora instances info [id]                # one instance: URLs, health, sign-in, models, agents
ixora instances add                      # register an external AgentOS
ixora instances remove [id]
ixora instances default [id] [--clear]

# Stack instances only
ixora stack add
ixora stack remove <id>                  # a stack instance; same as `instances remove <id>`
ixora stack list
ixora stack start|stop|restart <id>
```

---

## `ixora instances list`

Lists every instance and who you are signed in as on each.

```text
$ ixora instances

  AgentOS instances

  ID        URL                             KIND        USER               NOTE        DEFAULT
 ──────────────────────────────────────────────────────────────────────────────────────────────
  default   http://localhost:18000          stack       admin · admin      all packs   *
  prod      http://localhost:18001          stack       devuser · member   1 pack
  ci        https://ixora-api.example.com   external    sa token           -
  myagent   (stopped)                       workspace   not signed in      myagent

  Add      ixora instances add              external
           ixora stack add                  stack
           ixora workspace create           workspace
  Use      ixora --instance <id> <command>  omit --instance to use the only one up (or the * default)
  Remove   ixora instances remove <id>
  Note     ixora workspace up               starts a stopped workspace (run in its workspace)
```

- `URL`: the local port for a stack instance, the registered URL for an external one, and the live port or `(stopped)` for a workspace.
- `USER`: `<user> · <role>` for a sign-in key, `sa token` for a service-account token, `signed in` when the CLI has not cached an access token for the key yet, or `not signed in`. The CLI reads it from its cached access token without a request. See [Who am I signed in as](../runtime/access.md#who-am-i-signed-in-as).
- `NOTE`: `all packs` or `N packs` for a stack instance, `-` for an external one, and the folder name for a workspace.
- `DEFAULT`: `*` marks the default instance set with `ixora instances default`. With none set, no row is marked.

Piped output, or `--json`, prints a flat array. `--json id,kind,url` keeps only those fields.

```json
[
  { "id": "default", "name": "Development", "kind": "stack", "url": "http://localhost:18000", "packs": "all",
    "user": { "name": "admin", "role": "admin", "kind": "user" } },
  { "id": "ci", "name": "ci", "kind": "external", "url": "https://ixora-api.example.com",
    "user": { "name": null, "role": null, "kind": "service_account" } },
  { "id": "myagent", "name": "myagent", "kind": "workspace", "url": null, "workspace": "/Users/devuser/myagent", "user": null }
]
```

`user` is `null` when the instance has no credential. `user.kind` is `user` for a sign-in key (`name` and `role` stay `null` until an access token is cached), `service_account` for a service-account token, or `null` for any other value.

---

## `ixora instances info [id]`

Shows one instance at a glance: its URLs, health and build, who you are signed in as, and what it holds. Agents, teams, and workflows are listed by ID, without descriptions.

```bash
ixora instances info prod
ixora -i prod instances info       # same
ixora instances info               # in a terminal: choose the instance
ixora instances info prod -o json
```

```text
$ ixora instances info prod

INSTANCE
  ID    prod
  Name  Prod
  Kind  external
  API   https://ixora-api.example.com
  MCP   https://ixora-api.example.com/mcp  streamable HTTP; clients need a service-account token (agno_pat_…)

HEALTH
  Status  ok  212 ms
  Uptime  2h 5m
  Build   1.0.0  (agno 3.1.0, CLI 1.0.0)
  Auth    jwt

SIGNED IN AS
  User                devuser (member)
  Default connection  devuser@acmedev

MODELS (2)
  Default  anthropic:claude-sonnet-4-6 (environment)
  MODEL                         SOURCE        PROVIDER      DEFAULT
 ───────────────────────────────────────────────────────────────────
  anthropic:claude-sonnet-4-6   environment   environment   *
  openai:gpt-5                  api           api

PROVIDERS
  admin only

USERS
  admin only

AGENTS (1)
  ID           MODEL
 ────────────────────────────────
  ibmi-agent   claude-sonnet-4-6

TEAMS (1)
  ID          MODEL
 ───────────────────────────────
  ibmi-team   claude-sonnet-4-6

WORKFLOWS (0)
  (none)

CONNECTIONS (1)
  NAME              HOST                  USER      DEFAULT
 ──────────────────────────────────────────────────────────
  devuser@acmedev   acmedev.example.com   DEVUSER   *

OTHER
  Toolkits          2 (builtin 1, personal 1)
  Schedules         0
  Service accounts  1 active
```

- **Choosing the instance**: the ID, else `-i, --instance`. With neither, a terminal with table output lists the configured instances. Without a terminal, or with `-o json` or `-o compact`, the ID is required: `Error: Give an instance ID, or run in a terminal to be asked (ixora instances list)`.
- **Instance**: `MCP` is the instance's MCP server (streamable HTTP). MCP clients authenticate with a service-account token. `ixora mcp add <client>` mints one and prints the client's configuration; see [`mcp`](../runtime/mcp.md). `UI` shows for a stack instance whose profile includes the web UI.
- **Health**: `GET /health` and its round trip, then the server build from `GET /info` beside the CLI's version. When the instance cannot be reached, the command prints the cause (for example `connect ECONNREFUSED 127.0.0.1:18000`, or the command that starts a stopped stack), skips the other sections, and exits `2`.
- **Users** and **Providers** are for admins. A member sees `admin only`.
- **Connections** are yours only: `ixora connections list --all` shows every owner's (admin).
- Each section is read on its own. One that fails shows a short note in place of its content (`admin only`, `not permitted`, `not available on this server`, `no answer within 15 s`), and the command still exits `0`. Requests time out after 15 seconds unless `--timeout` sets another value.

`-o json` prints one object. Each section holds its data, or `{"error": "…"}` when it failed.

```json
{
  "instance": { "id": "prod", "name": "Prod", "kind": "external", "url": "https://ixora-api.example.com",
                "mcp_url": "https://ixora-api.example.com/mcp", "ui_url": null },
  "health": { "ok": true, "reachable": true, "status": "ok", "latency_ms": 212, "uptime_seconds": 7500 },
  "cli_version": "1.0.0",
  "server": { "os_version": "1.0.0", "agno_version": "3.1.0", "auth_mode": "jwt", "mcp": { "enabled": true, "path": "/mcp" } },
  "signed_in_as": { "user_id": "devuser", "name": "devuser", "kind": "user", "role": "member", "default_connection": "devuser@acmedev" },
  "models": { "default": "anthropic:claude-sonnet-4-6", "default_source": "environment", "catalog": [ … ] },
  "providers": { "error": "admin only" },
  "users": { "error": "admin only" },
  "agents": [ { "id": "ibmi-agent", "model": "claude-sonnet-4-6" } ],
  "teams": [ { "id": "ibmi-team", "model": "claude-sonnet-4-6" } ],
  "workflows": [],
  "connections": [ { "name": "devuser@acmedev", "host": "acmedev.example.com", "port": 8076, "user": "DEVUSER", "default": true } ],
  "toolkits": { "count": 2, "by_scope": { "builtin": 1, "personal": 1 } },
  "schedules": { "count": 0 },
  "service_accounts": { "active": 1 }
}
```

`--json health,server` keeps only those sections.

---

## `ixora instances add` — register an external AgentOS

Registers an AgentOS URL as an `external` instance, then signs you in. In a terminal it asks for anything you did not pass, then asks `Sign in now?` and for an invite code at a masked prompt (leave it blank to sign in with a user name and password). The sign-in key is stored as `SYSTEM_<ID>_AGENTOS_KEY`.

```bash
ixora instances add                                   # interactive
ixora instances add --id prod --name Prod --agentos-url https://ixora-api.example.com --invite   # asks for the code
printf '%s\n%s\n' "$CODE" "$PASSWORD" | ixora instances add --id prod --name Prod \
  --agentos-url https://ixora-api.example.com --invite-stdin --password-stdin
printf '%s' "$IXORA_SA_TOKEN" | ixora instances add --id ci --agentos-url https://ixora-api.example.com --agentos-key-stdin
```

```text
==> Added instance prod (external) → https://ixora-api.example.com
✔ Sign in now? Yes
✔ Invite code (blank to sign in with a password): ************
Invited as devuser (member) on prod.
✔ Choose a password (12+ characters): ************
✔ Confirm password: ************
==> Signed in to prod as devuser (member). Sign-in key SYSTEM_PROD_AGENTOS_KEY (expires 2026-12-22) stored in the OS keyring.
```

| Flag | Meaning |
|---|---|
| `--id <id>` | Instance ID. Lowercased; characters other than letters, digits, and hyphens are dropped. |
| `--name <name>` | Display name. Defaults to the ID. |
| `--agentos-url <url>` | AgentOS URL. Must start with `https://`, or `http://` for this machine. A plain `http://` URL on another host is registered with a warning, and the CLI refuses to send it credentials unless you pass `--allow-insecure-http` ([Transport security](../global-options.md#transport-security)). |
| `--invite [code]` | Sign in with a one-time invite or reset code (`ixc_…`) from an admin, without the `Sign in now?` question. Without a value, a terminal prompts for the code, masked. |
| `--invite-stdin` | Read the code from stdin. With `--password-stdin`, stdin carries the code, a newline, then the new password. |
| `--password-stdin` | Read the new password for the code from stdin. Requires `--invite` or `--invite-stdin`. |
| `--agentos-key [key]` | Store this credential instead of signing in: a service-account token (`agno_pat_…`) or a sign-in key (`ixp_…`). Without a value, a terminal prompts for it, masked. Cannot be combined with `--invite`. |
| `--agentos-key-stdin` | Read the credential to store from stdin. |

- Without a terminal, `--id` and `--agentos-url` are required.
- A failed sign-in keeps the instance. Sign in later with `ixora login -i <id>` ([`../runtime/access.md`](../runtime/access.md#login)).
- The flags carry the `agentos-` prefix because `--url`, `--key` and `--key-stdin` are global flags for a one-off target.
- A code or a credential on the command line shows in the process list and shell history. Prefer the prompt or the `-stdin` flags.

---

## `ixora instances remove [id]`

Removes an instance of any kind and deletes its `SYSTEM_<ID>_AGENTOS_KEY` from `.env` (and from the OS keyring, if the value is a keyring reference). `ixora stack remove <id>` does the same for a stack instance. It refuses an external or workspace instance with `Remove it with: ixora instances remove <id>`.

```bash
ixora instances remove ci
ixora instances remove        # in a terminal: choose the instance, then confirm
```

- **stack**: the compose file is regenerated. The instance's container goes away on the next `ixora stack restart`, which also moves later instances to their new ports. Its database, data volume, and vault key file (`~/.ixora/secrets/<id>.vault.key`) are kept: the database holds passwords encrypted with that key.
- **workspace**: only the entry is removed. The files and the workspace record remain; remove the record with `ixora workspace delete`.
- **external**: only the entry is removed.
- With no ID, a terminal with table output lists the instances. After you choose one, the CLI asks to confirm (default no); a no prints `Nothing changed.` and exits `0`. An instance given by ID is removed without that prompt.
- When the credential is a sign-in key (`ixp_…`), its cached access token is deleted. A terminal with table output also asks `Sign out of <id> too (revokes its sign-in key on the server)?` (default yes); yes revokes the key as [`ixora logout`](../runtime/access.md#logout) does. If the instance cannot be reached, the instance is removed anyway and the key stays valid until it expires. Without a terminal, the CLI prints that the key stays valid and that `ixora logout -i <id>` before the removal revokes it.
- Without a terminal, or with `-o json` or `-o compact`, the ID is required: `Error: Give an instance ID, or run in a terminal to be asked (ixora instances list)`.

---

## `ixora instances default [id]`

Sets, shows, or clears the default instance: the one a command uses when two or more are available and you pass no `--instance`.

```bash
ixora instances default                # in a terminal: choose the instance, or clear the default
ixora instances default prod           # set it
ixora instances default --clear        # clear it
```

- With no ID, a terminal with table output lists the instances, with the current default marked, and `Clear the default` when one is set. Choosing the current default changes nothing.
- Without a terminal, or with `-o json` or `-o compact`, `ixora instances default` with no ID prints the default, or `No default instance set.`. `ixora instances` marks it with `*` in the `DEFAULT` column.
- With no instances configured, a terminal says to add one first with `ixora instances add` or `ixora stack install`.

The default is stored in `~/.ixora/.env` as `IXORA_DEFAULT_INSTANCE`. The older key `IXORA_DEFAULT_SYSTEM` is still read, and is cleared when you set or clear the default.

### Which instance a command targets

1. `--url <url>`: that URL; no instance lookup.
2. `--instance <id>` (`-i`): that instance.
3. Exactly one instance available: that one.
4. Two or more available: the default, if it is available.
5. Otherwise the command fails and lists the available instances.

**Available** means running stack instances, every external instance, and running workspaces. See [`../global-options.md`](../global-options.md).

---

## `ixora stack add` — provision a stack instance

Adds a local stack instance. It asks for an ID and a display name (or takes `--id` and `--name`), then offers to restart the stack.

```bash
ixora stack add
ixora stack add --id prod --name 'Production'
```

A new instance:

- loads every pack. Choose a subset with `ixora stack packs select <id>` ([`config.md`](config.md#stack-packs)).
- gets its own API port, database `ai_<id>` (unless `IXORA_DB_ISOLATION=shared`), bootstrap sign-in key for `admin`, and vault key on its first start ([`install.md`](install.md#auth-and-the-vault-key)).
- has no IBM i connection. Add one after it starts:

```bash
ixora --instance prod connections add --host <host> --user <USER>
```

To register an AgentOS that runs elsewhere, use `ixora instances add`.

---

## `ixora stack list`

Lists stack instances only. `ixora instances` lists every kind.

```text
$ ixora stack list

  Local stacks

     ID            URL                                     PACKS
  *  default       http://localhost:18000                  all
     prod          http://localhost:18001                  1 pack

  Stack instances run on incremental ports (18000, 18001, ...)
  Add: ixora stack add  |  Remove: ixora stack remove <id>
  See all instances (external/workspace too): ixora instances
```

`*` marks the default set with `ixora instances default`. With none set, no row is marked.

Ports start at `IXORA_API_PORT` (default `18000`) and go up by one per stack instance, in the order of `ixora-systems.yaml`.

---

## `ixora stack start | stop | restart <id>`

With an instance ID, these act on that instance's `api-<id>` container only, starting `agentos-db` first if it is down. The same argument also accepts a service name, or nothing for the whole stack: see [`lifecycle.md`](lifecycle.md#targets-for-start-stop-and-restart).

```bash
ixora stack start prod
ixora stack stop prod
ixora stack restart prod
```

An external instance ID fails:

```text
$ ixora stack start ci
Error: 'ci' is an external AgentOS endpoint.
  URL:  https://ixora-api.example.com
ixora does not lifecycle-manage external entries.
Start it via its own tooling, then:
  ixora --instance ci agents list
```

A workspace instance ID fails with `'<id>' is a workspace instance, not a local stack.`, the workspace path, and a hint to run `ixora workspace up|down` from that directory.

---

## Examples

### Add a second stack instance and target it

```bash
ixora stack add --id prod --name 'Production'     # answer yes to restart
ixora --instance prod connections add --host <host> --user <USER>
ixora --instance prod agents list
ixora instances default prod
ixora agents list                                 # now targets prod
```

### Register another AgentOS

```bash
ixora instances add --id shared --agentos-url https://ixora-api.example.com   # asks to sign in
ixora --instance shared agents list
```

### Run a workspace and target it

```bash
ixora workspace create -t ibmi-agentos-docker -n myagent
cd myagent && ixora workspace up
ixora --instance myagent agents list
```

If the workspace's AgentOS listens on a container port other than `8000`, pass `--port <n>` to `workspace create` so `ixora instances` finds the right URL.

### Target a URL once

```bash
ixora --url http://localhost:18099 agents list
```

---

## See also

- [`../configuration.md`](../configuration.md): `ixora-systems.yaml`, `.env`, and one database per instance
- [`lifecycle.md`](lifecycle.md): start, stop, and restart the stack
- [`../runtime/access.md`](../runtime/access.md): sign in, sign-in keys, and service accounts
- [`../workspace.md`](../workspace.md): create and run workspaces
