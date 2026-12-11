# Instances

An **instance** is one AgentOS server the CLI can target, given by its URL. `~/.ixora/ixora-systems.yaml` lists them. Each instance's credential is one key in `~/.ixora/.env`, `SYSTEM_<ID>_AGENTOS_KEY`, whose value the CLI keeps in the OS keyring when one is usable.

The CLI never starts or stops an instance. A **local** instance runs on this machine from a release's compose file ([`local-instance.md`](local-instance.md)); a **remote** one runs elsewhere and is started by its operator.

```bash
ixora instances                          # same as `instances list`
ixora instances list
ixora instances info [id]                # one instance: URLs, health, sign-in, models, agents
ixora instances add                      # register an instance by URL
ixora instances remove [id]
ixora instances default [id] [--clear]
```

---

## `ixora instances list`

Lists every instance and who you are signed in as on each.

```text
$ ixora instances

  AgentOS instances

  ID      URL                             LOCATION   USER               DEFAULT
 ────────────────────────────────────────────────────────────────────────────────
  local   http://127.0.0.1:18000          local      admin · admin      *
  prod    https://ixora-api.example.com   remote     devuser · member
  ci      https://ixora-ci.example.com    remote     sa token

  Add      ixora instances add
  Use      ixora --instance <id> <command>  omit --instance to use the only one (or the * default)
  Remove   ixora instances remove <id>
```

- `URL`: the URL the instance was registered with.
- `LOCATION`: `local` when the URL's host is this machine (`localhost`, a `*.localhost` name, `127.x.x.x` or `::1`), otherwise `remote`. The CLI works it out from the URL each time; it is never stored. A local instance runs from a release's compose file ([`local-instance.md`](local-instance.md)).
- `USER`: `<user> · <role>` for a sign-in key, `sa token` for a service-account token, `signed in` when the CLI has not cached an access token for the key yet, or `not signed in`. The CLI reads it from its cached access token without a request. See [Who am I signed in as](runtime/access.md#who-am-i-signed-in-as).
- `DEFAULT`: `*` marks the default instance set with `ixora instances default`. With none set, no row is marked.

An entry with no URL (left from a 0.x CLI) is not listed: a warning names it and says to remove it with `ixora instances remove <id>`.

Piped output, or `--json`, prints a flat array. `--json id,location,url` keeps only those fields.

```json
[
  { "id": "local", "name": "local", "location": "local", "url": "http://127.0.0.1:18000",
    "user": { "name": "admin", "role": "admin", "kind": "user" } },
  { "id": "ci", "name": "ci", "location": "remote", "url": "https://ixora-ci.example.com",
    "user": { "name": null, "role": null, "kind": "service_account" } }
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
  Location  remote
  API   https://ixora-api.example.com
  MCP   https://ixora-api.example.com/mcp  streamable HTTP; clients need a service-account token (agno_pat_…)

HEALTH
  Status  ok  212 ms
  Uptime  2h 5m
  Build   1.0.0  (agno 3.1.0, CLI 1.0.0)
  Auth    jwt

SIGNED IN AS
  User  devuser (member)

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

TEAMS (2)
  ID           MODEL
 ────────────────────────────────
  ibmi-team    claude-sonnet-4-6
  superagent   claude-sonnet-4-6

WORKFLOWS (0)
  (none)

CONNECTIONS (2)
  NAME              TYPE       SCOPE      TARGET
 ─────────────────────────────────────────────────────────────────────
  devuser@acmedev   ibmi       personal   DEVUSER@acmedev.example.com
  shop_ro           postgres   instance   shop_ro@db.example.com/shop

OTHER
  Toolkits          2 (builtin 1, personal 1)
  Schedules         0
  Service accounts  1 active
```

- **Choosing the instance**: the ID, else `-i, --instance`. With neither, a terminal with table output lists the configured instances. Without a terminal, or with `-o json` or `-o compact`, the ID is required: `Error: Give an instance ID, or run in a terminal to be asked (ixora instances list)`.
- **Instance**: `MCP` is the instance's MCP server (streamable HTTP). MCP clients authenticate with a service-account token. `ixora mcp add <client>` mints one and prints the client's configuration; see [`mcp`](runtime/mcp.md). `UI` shows for a local instance: `http://localhost:13000`, the release compose file's default.
- **Health**: `GET /health` and its round trip, then the server build from `GET /info` beside the CLI's version. When the instance cannot be reached, the command prints the cause (for example `connect ECONNREFUSED 127.0.0.1:18000`), skips the other sections, and exits `2`.
- **Users** and **Providers** are for admins. A member sees `admin only`.
- **Connections** are the ones you may use, of every type: your personal ones and the instance's. `ixora connections list --all` shows every owner's (admin).
- Each section is read on its own. One that fails shows a short note in place of its content (`admin only`, `not permitted`, `not available on this server`, `no answer within 15 s`), and the command still exits `0`. Requests time out after 15 seconds unless `--timeout` sets another value.

`-o json` prints one object. Each section holds its data, or `{"error": "…"}` when it failed.

```json
{
  "instance": { "id": "prod", "name": "Prod", "location": "remote", "url": "https://ixora-api.example.com",
                "mcp_url": "https://ixora-api.example.com/mcp", "ui_url": null },
  "health": { "ok": true, "reachable": true, "status": "ok", "latency_ms": 212, "uptime_seconds": 7500 },
  "cli_version": "1.0.0",
  "server": { "os_version": "1.0.0", "agno_version": "3.1.0", "auth_mode": "jwt", "mcp": { "enabled": true, "path": "/mcp" } },
  "signed_in_as": { "user_id": "devuser", "name": "devuser", "kind": "user", "role": "member" },
  "models": { "default": "anthropic:claude-sonnet-4-6", "default_source": "environment", "catalog": [ … ] },
  "providers": { "error": "admin only" },
  "users": { "error": "admin only" },
  "agents": [ { "id": "ibmi-agent", "model": "claude-sonnet-4-6" } ],
  "teams": [ { "id": "ibmi-team", "model": "claude-sonnet-4-6" }, { "id": "superagent", "model": "claude-sonnet-4-6" } ],
  "workflows": [],
  "connections": [ { "name": "devuser@acmedev", "type": "ibmi", "scope": "personal", "target": "DEVUSER@acmedev.example.com" },
                   { "name": "shop_ro", "type": "postgres", "scope": "instance", "target": "shop_ro@db.example.com/shop" } ],
  "toolkits": { "count": 2, "by_scope": { "builtin": 1, "personal": 1 } },
  "schedules": { "count": 0 },
  "service_accounts": { "active": 1 }
}
```

`--json health,server` keeps only those sections.

---

## `ixora instances add` — register an instance

Registers an AgentOS URL, local or remote, then signs you in. In a terminal it asks for anything you did not pass, then asks `Sign in now?` and for an invite code at a masked prompt (leave it blank to sign in with a user name and password). The sign-in key is stored as `SYSTEM_<ID>_AGENTOS_KEY`.

```bash
ixora instances add                                   # interactive
ixora instances add --id prod --name Prod --agentos-url https://ixora-api.example.com --invite   # asks for the code
printf '%s\n%s\n' "$CODE" "$PASSWORD" | ixora instances add --id prod --name Prod \
  --agentos-url https://ixora-api.example.com --invite-stdin --password-stdin
printf '%s' "$IXORA_SA_TOKEN" | ixora instances add --id ci --agentos-url https://ixora-api.example.com --agentos-key-stdin
```

```text
==> Added instance prod (remote) → https://ixora-api.example.com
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
| `--agentos-url <url>` | AgentOS URL. Must start with `https://`, or `http://` for this machine. A plain `http://` URL on another host is registered with a warning, and the CLI refuses to send it credentials unless you pass `--allow-insecure-http` ([Transport security](global-options.md#transport-security)). |
| `--invite [code]` | Sign in with a one-time invite or reset code (`ixc_…`) from an admin, without the `Sign in now?` question. Without a value, a terminal prompts for the code, masked. |
| `--invite-stdin` | Read the code from stdin. With `--password-stdin`, stdin carries the code, a newline, then the new password. |
| `--password-stdin` | Read the new password for the code from stdin. Requires `--invite` or `--invite-stdin`. |
| `--agentos-key [key]` | Store this credential instead of signing in: a service-account token (`agno_pat_…`) or a sign-in key (`ixp_…`). Without a value, a terminal prompts for it, masked. Cannot be combined with `--invite`. |
| `--agentos-key-stdin` | Read the credential to store from stdin. |

- Without a terminal, `--id` and `--agentos-url` are required.
- A failed sign-in keeps the instance. Sign in later with `ixora login -i <id>` ([`runtime/access.md`](runtime/access.md#login)).
- The flags carry the `agentos-` prefix because `--url`, `--key` and `--key-stdin` are global flags for a one-off target.
- A code or a credential on the command line shows in the process list and shell history. Prefer the prompt or the `-stdin` flags.

---

## `ixora instances remove [id]`

Removes an instance from the list and deletes its `SYSTEM_<ID>_AGENTOS_KEY` from `.env` (and from the OS keyring, if the value is a keyring reference). The instance itself keeps running: stop a local one with `docker compose down` or `podman compose down`.

```bash
ixora instances remove ci
ixora instances remove        # in a terminal: choose the instance, then confirm
```

- With no ID, a terminal with table output lists the instances. After you choose one, the CLI asks to confirm (default no); a no prints `Nothing changed.` and exits `0`. An instance given by ID is removed without that prompt.
- When the credential is a sign-in key (`ixp_…`), its cached access token is deleted. A terminal with table output also asks `Sign out of <id> too (revokes its sign-in key on the server)?` (default yes); yes revokes the key as [`ixora logout`](runtime/access.md#logout) does. If the instance cannot be reached, the instance is removed anyway and the key stays valid until it expires. Without a terminal, the CLI prints that the key stays valid and that `ixora logout -i <id>` before the removal revokes it.
- Without a terminal, or with `-o json` or `-o compact`, the ID is required: `Error: Give an instance ID, or run in a terminal to be asked (ixora instances list)`.

---

## `ixora instances default [id]`

Sets, shows, or clears the default instance: the one a command uses when two or more are configured and you pass no `--instance`.

```bash
ixora instances default                # in a terminal: choose the instance, or clear the default
ixora instances default prod           # set it
ixora instances default --clear        # clear it
```

- With no ID, a terminal with table output lists the instances, with the current default marked, and `Clear the default` when one is set. Choosing the current default changes nothing.
- Without a terminal, or with `-o json` or `-o compact`, `ixora instances default` with no ID prints the default, or `No default instance set.`. `ixora instances` marks it with `*` in the `DEFAULT` column.
- With no instances configured, a terminal says to add one first with `ixora instances add`.

The default is stored in `~/.ixora/.env` as `IXORA_DEFAULT_INSTANCE`. The older key `IXORA_DEFAULT_SYSTEM` is still read, and is cleared when you set or clear the default.

### Which instance a command targets

1. `--url <url>`: that URL; no instance lookup.
2. `--instance <id>` (`-i`): that instance.
3. Exactly one instance configured: that one.
4. Two or more configured: the default, if one is set.
5. Otherwise a terminal asks which one; without a terminal the command fails and lists the configured instances.

The CLI does not check whether an instance is running before it sends the request. See [`global-options.md`](global-options.md).

---

## Examples

### Register a local instance and a remote one

```bash
ixora instances add --id local --agentos-url http://127.0.0.1:18000 --invite
ixora instances add --id shared --agentos-url https://ixora-api.example.com --invite
ixora instances default local
ixora agents list                                 # targets local
ixora --instance shared agents list
```

### Target a URL once

```bash
ixora --url http://localhost:8099 agents list
```

---

## See also

- [`local-instance.md`](local-instance.md): run an instance on this machine with Docker or Podman
- [`configuration.md`](configuration.md): `ixora-systems.yaml` and `.env`
- [`runtime/access.md`](runtime/access.md): sign in, sign-in keys, and service accounts
