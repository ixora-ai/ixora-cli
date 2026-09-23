# Systems

ixora targets three kinds of AgentOS through one registry (`~/.ixora/ixora-systems.yaml`; credentials in `~/.ixora/.env`):

- **`stack`** — a local stack ixora provisions and runs (`ixora stack install` / `ixora stack add`).
- **`external`** — any AgentOS URL running elsewhere (`ixora instances add`).
- **`workspace`** — a cloned AgentOS codebase you develop and run (`ixora workspace create`).

Two command surfaces work over that registry:

- **`ixora instances`** — the cross-kind **directory**: list every AgentOS (with a live running indicator), register external URLs, remove any entry, and choose the default target.
- **`ixora stack`** — provision and lifecycle the **stack**-kind instances only.

```bash
# Directory — all kinds
ixora instances                       # = ixora instances list
ixora instances list                  # every instance + live running indicator
ixora instances add                   # register an external AgentOS URL
ixora instances remove <id>           # remove any instance (stack/external/workspace)
ixora instances default [id] [--clear]

# Managed local stacks
ixora stack add              # provision a new stack instance
ixora stack remove <id>
ixora stack list             # stack instances only
ixora stack start|stop|restart <id>
```

---

## Three kinds of instances

| Kind | Provisioned by | Lifecycled by | Container set | Use case |
|---|---|---|---|---|
| `stack` | `ixora stack install` / `ixora stack add` | `ixora stack start\|stop\|restart` | `api-<id>` + per-system DB | A local AgentOS ixora provisions and runs |
| `external` | `ixora instances add` | — (runs elsewhere) | none | Any AgentOS URL (another local instance, a teammate's lab, a cloud endpoint) |
| `workspace` | `ixora workspace create` | `ixora workspace up\|down` (inside the workspace) | the workspace's own compose | A cloned AgentOS codebase you hack on and run |

External instances always count as "available" (no container check). Workspace instances are available only while their workspace is running (`ixora workspace up`); the directory shows a live URL, or `(stopped)` when it isn't running. All three participate in the implicit-target rules once available.

---

## `ixora instances list` — the directory

`ixora instances` (or `ixora instances list`) shows every configured instance across all kinds:

```
$ ixora instances

  AgentOS instances

  ID         URL                      KIND        USER              NOTE        DEFAULT
 ───────────────────────────────────────────────────────────────────────────────────────
  default    http://localhost:18000   stack       admin · admin     all packs   *
  prod       http://localhost:18001   stack       devuser · member  2 packs
  personal   http://localhost:8080    external    sa token          -
  myagent    http://localhost:8000    workspace   not signed in     myagent
  staging    (stopped)                workspace   not signed in     staging
```

- `*` marks the configured default.
- `URL` is the computed local port (stack), the URL you registered (external), or the live workspace port (workspace). A stopped workspace shows `(stopped)`.
- `USER` is who the CLI is signed in as there: `<user> · <role>` (`admin` in bold yellow), `sa token` for a service-account token, `signed in` for a sign-in key the CLI has not exchanged yet, or `not signed in`. It is read from the CLI's cached access token, with no request. See [Who am I signed in as](../runtime/access.md#who-am-i-signed-in-as).
- `NOTE` is the pack count for stack instances (`all packs`, or `N packs` for a subset), `-` (external), or the workspace folder (workspace).

Scriptable as JSON:

```bash
ixora instances list --json                # flat array of every instance
ixora instances list --json id,kind,url    # project fields
```

```json
[
  { "id": "default", "name": "myibmi", "kind": "stack", "url": "http://localhost:18000", "packs": "all",
    "user": { "name": "admin", "role": "admin", "kind": "user" } },
  { "id": "personal", "name": "Personal", "kind": "external", "url": "http://localhost:8080",
    "user": { "name": null, "role": null, "kind": "service_account" } },
  { "id": "staging", "name": "staging", "kind": "workspace", "url": null, "workspace": "/Users/me/staging", "user": null }
]
```

`user` is `null` when the instance has no credential. `kind` is `user` for a sign-in key (`name` and `role` are `null` until the CLI has cached an access token for it), `service_account` for a service-account token, or `null` for any other key.

---

## `ixora instances add` — register an external AgentOS

Interactive by default; pre-fill anything you already know. After it registers the instance, it signs you in: in a terminal it asks `Sign in now?`, then asks for an invite code (blank signs in with a user name and password). The sign-in key it gets is stored as `SYSTEM_<ID>_AGENTOS_KEY` in `.env`. See [`runtime/access.md`](../runtime/access.md#login).

```bash
ixora instances add                                   # interactive
ixora instances add --id prod --name Prod --agentos-url https://ixora-api.example.com --invite ixc_…
printf '%s\n' "$PASSWORD" | ixora instances add --id prod --name Prod \
  --agentos-url https://ixora-api.example.com --invite ixc_… --password-stdin
ixora instances add --id ci --agentos-url https://ixora-api.example.com --agentos-key "$IXORA_SA_TOKEN"
```

```
==> Added instance prod (external) → https://ixora-api.example.com
? Sign in now? Yes
? Invite code (blank to sign in with a password): ixc_…
Invited as bob (member) on prod.
? Choose a password (12+ characters): ************
? Confirm password: ************
==> Signed in to prod as bob (member). Sign-in key stored as SYSTEM_PROD_AGENTOS_KEY in ~/.ixora/.env (expires 2026-12-22).
```

| Flag | Meaning |
|---|---|
| `--id <id>` | Instance ID — lowercase, alphanumeric + hyphens. |
| `--name <name>` | Human-readable display name. |
| `--agentos-url <url>` | AgentOS endpoint URL. |
| `--invite <code>` | Sign in with a one-time invite or reset code (`ixc_…`) from an admin, with no `Sign in now?` question. |
| `--password-stdin` | Read the new password for `--invite` from stdin. |
| `--agentos-key <key>` | Store a credential instead of signing in: a service-account token (`agno_pat_…`) or a sign-in key (`ixp_…`). Stored as `SYSTEM_<ID>_AGENTOS_KEY` in `.env`. |

A failed sign-in keeps the instance registered; sign in later with `ixora login -i <id>`.

> `--agentos-url`/`--agentos-key` carry the `agentos-` prefix because `--url`/`--key` are program-global flags for one-off endpoint overrides.

---

## `ixora instances remove <id>`

Removes any kind from the registry and cleans up its `SYSTEM_<ID>_*` keys in `.env`.

```bash
ixora instances remove personal
```

- **stack** — the compose file is regenerated; the instance's containers stop on the next `ixora stack restart`. Volumes are preserved, and so is its vault key file (`~/.ixora/secrets/<id>.vault.key`) — the preserved database holds passwords encrypted with it.
- **workspace** — only the registry entry is removed; the cloned workspace files and the infra record remain. Remove those too with `ixora workspace delete`.

---

## `ixora instances default [id] [--clear]`

The default kicks in when 2+ instances are available and no `--instance` flag is passed.

```bash
ixora instances default                # show current default
ixora instances default prod           # set
ixora instances default --clear        # unset — require --instance again
```

Equivalent env-var form: `IXORA_DEFAULT_INSTANCE=prod`.

Targeting resolution (full rules in [`../global-options.md`](../global-options.md)):

1. `--url <url>` set → use it directly (instance lookup skipped).
2. `--instance <id>` set → resolve that instance.
3. Configured default + currently available → use it.
4. Exactly one available → use it.
5. Otherwise → error.

---

## `ixora stack add` — provision a stack instance

`ixora stack add` provisions a **new local stack instance**. (External URLs are registered with `ixora instances add`.)

```bash
ixora stack add                              # interactive
ixora stack add --id prod --name "Production"
```

| Flag | Meaning |
|---|---|
| `--id <id>` | Instance ID — lowercase, alphanumeric + hyphens. Used in container names. |
| `--name <name>` | Human-readable display name. |

Besides the ID and display name, `stack add` only asks whether to restart now — no IBM i credentials. New instances deploy every pack (choose a subset with `ixora stack packs select <id>`). On its first start the instance gets its own bootstrap sign-in key and vault key (see [`install.md`](install.md#auth-and-the-vault-key)); then add IBM i sign-ons to it:

```bash
ixora --instance prod connections add --host <host> --user <USER>
```

When adding a 2nd instance to an existing per-system-DB deployment, the next `ixora stack restart` adds a one-shot `db-init` container that creates the new `ai_<id>` database and enables pgvector.

---

## `ixora stack list` — stack instances only

```
$ ixora stack list

  Stack instances

     ID            URL                                     PACKS
  *  default       http://localhost:18000                  all
     prod          http://localhost:18001                  2 packs
```

`PACKS` shows how many packs the instance deploys — `all` (no profile file), or `N packs` for a subset. URLs are derived from each instance's assigned API port. For the full cross-kind view (external and workspace too), use `ixora instances`.

---

## `ixora stack start | stop | restart <id>`

Per-instance lifecycle. This is the same overloaded positional documented in
[`lifecycle.md`](lifecycle.md#targeting-target-on-start--stop--restart): a
configured **instance id** targets that instance, omitting it acts on the whole
stack, and a **service name** targets one container. The id form is only valid
for **stack**-kind instances.

```bash
ixora stack start prod
ixora stack stop prod
ixora stack restart prod
```

Starts/stops just the container for that one instance (`api-<id>`, and the shared `agentos-db` if it isn't already up).

Calling it on an external errors with a hint:

```
$ ixora stack start personal
Error: 'personal' is an external AgentOS endpoint.
ixora does not lifecycle-manage external entries.
```

(Workspaces are started inside the workspace with `ixora workspace up`, not here.)

---

## Keys in `~/.ixora/.env`

One key per instance, managed by add/remove:

```env
# Stack instance bootstrap sign-in key (generated on first start)
SYSTEM_PROD_AGENTOS_KEY='ixp_…'

# External instance AgentOS key
SYSTEM_PERSONAL_AGENTOS_KEY='sk-xxx'
```

IBM i passwords are never in `.env`: they are stored, encrypted, on the
instance. When one changes on the IBM i, update the stored copy with
`ixora connections update <name>`.

---

## Per-system database

By default, each stack instance gets its own `ai_<id>` Postgres database (inside the shared `agentos-db` container). The container DB name lowercases the instance id and replaces non-alphanumerics with `_`:

```
id: my-prod  →  database: ai_my_prod
```

To switch to a shared single database:

```bash
ixora stack config set IXORA_DB_ISOLATION shared
ixora stack restart
```

See [`../configuration.md#per-system-database-isolation-default`](../configuration.md) for the migration steps.

---

## Putting it together — common flows

### Add a second stack instance, then target it

```bash
ixora stack add                       # interactive — adds 'prod'
ixora stack restart                          # creates api-prod, ai_prod DB
ixora --instance prod connections add --host <host> --user <USER>
ixora --instance prod agents list              # one-off
ixora instances default prod                   # persistent default
ixora agents list                            # now uses prod
```

### Register a teammate's AgentOS

```bash
ixora instances add --id alice --agentos-url http://10.0.0.42:18000   # asks to sign in
ixora --instance alice agents list
```

### Develop a workspace, then target it

```bash
ixora workspace create -t ibmi-agentos-docker -n myagent  # clones + registers a workspace instance
cd myagent && ixora workspace up                        # start it (docker or podman)
ixora instances                                        # 'myagent' now shows a live URL
ixora --instance myagent agents list
```

If your AgentOS listens on a container port other than `8000`, set it at create
time with `ixora workspace create --port <n>` (stored as `port:` on the workspace
entry) so `ixora instances` discovers the right host URL.

### Quickly point at a brand-new ad-hoc URL

```bash
ixora --url http://localhost:18099 agents list      # skips instance resolution entirely
```

---

## See also

- [`profiles.md`](profiles.md) — stack shapes (`full` / `headless`) and per-instance pack selection
- [`config.md`](config.md) — `stack packs` and `.env` configuration
- [`../workspace.md`](../workspace.md) — create and run workspaces
- [`../runtime/README.md`](../runtime/README.md) — how runtime commands choose a target
