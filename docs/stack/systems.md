# Systems

ixora targets three kinds of AgentOS through one registry (`~/.ixora/ixora-systems.yaml`; credentials in `~/.ixora/.env`):

- **`managed`** — a local stack ixora provisions and runs (`ixora stack install` / `ixora stack system add`).
- **`external`** — any AgentOS URL running elsewhere (`ixora agentos add`).
- **`workspace`** — a cloned AgentOS codebase you develop and run (`ixora workspace create`).

Two command surfaces work over that registry:

- **`ixora agentos`** — the cross-kind **directory**: list every AgentOS (with a live running indicator), register external URLs, remove any entry, and choose the default target.
- **`ixora stack system`** — provision and lifecycle the **managed** stacks only.

```bash
# Directory — all kinds
ixora agentos                       # = ixora agentos list
ixora agentos list                  # every system + live running indicator
ixora agentos add                   # register an external AgentOS URL
ixora agentos remove <id>           # remove any system (managed/external/workspace)
ixora agentos default [id] [--clear]

# Managed local stacks
ixora stack system add              # provision a new managed stack
ixora stack system remove <id>
ixora stack system list             # managed stacks only
ixora stack system start|stop|restart <id>
```

---

## Three kinds of systems

| Kind | Provisioned by | Lifecycled by | Container set | Use case |
|---|---|---|---|---|
| `managed` | `ixora stack install` / `ixora stack system add` | `ixora stack system start\|stop\|restart` | `api-<id>`/`mcp-<id>` + per-system DB | An IBM i system ixora provisions and runs locally |
| `external` | `ixora agentos add` | — (runs elsewhere) | none | Any AgentOS URL (another local instance, a teammate's lab, a cloud endpoint) |
| `workspace` | `ixora workspace create` | `ixora workspace up\|down` (inside the workspace) | the workspace's own compose | A cloned AgentOS codebase you hack on and run |

External systems always count as "available" (no container check). Workspace systems are available only while their workspace is running (`ixora workspace up`); the directory shows a live URL, or `(stopped)` when it isn't running. All three participate in the implicit-target rules once available.

---

## `ixora agentos list` — the directory

`ixora agentos` (or `ixora agentos list`) shows every configured system across all kinds:

```
$ ixora agentos

  AgentOS systems

     ID            URL                                     KIND        NOTE
  *  default       http://localhost:18000                  managed     all packs
     prod          http://localhost:18001                  managed     2 packs
     personal      http://localhost:8080                   external    -
     myagent       http://localhost:8000                   workspace   myagent
     staging       (stopped)                               workspace   staging
```

- `*` marks the configured default.
- `URL` is the computed local port (managed), the URL you registered (external), or the live workspace port (workspace). A stopped workspace shows `(stopped)`.
- `NOTE` is the pack count for managed systems (`all packs`, or `N packs` for a subset), `-` (external), or the workspace folder (workspace).

Scriptable as JSON:

```bash
ixora agentos list --json                # flat array of every system
ixora agentos list --json id,kind,url    # project fields
```

```json
[
  { "id": "default", "name": "myibmi", "kind": "managed", "url": "http://localhost:18000", "mode": "full" },
  { "id": "personal", "name": "Personal", "kind": "external", "url": "http://localhost:8080" },
  { "id": "staging", "name": "staging", "kind": "workspace", "url": null, "workspace": "/Users/me/staging" }
]
```

---

## `ixora agentos add` — register an external AgentOS

Interactive by default; pre-fill anything you already know.

```bash
ixora agentos add                                   # interactive
ixora agentos add --id personal --name "Personal" \
  --agentos-url http://localhost:8080 [--agentos-key sk-xxx]
```

| Flag | Meaning |
|---|---|
| `--id <id>` | System ID — lowercase, alphanumeric + hyphens. |
| `--name <name>` | Human-readable display name. |
| `--agentos-url <url>` | AgentOS endpoint URL. |
| `--agentos-key <key>` | Optional API key. Stored as `SYSTEM_<ID>_AGENTOS_KEY` in `.env`. |

> `--agentos-url`/`--agentos-key` carry the `agentos-` prefix because `--url`/`--key` are program-global flags for one-off endpoint overrides.

---

## `ixora agentos remove <id>`

Removes any kind from the registry and cleans up its `SYSTEM_<ID>_*` keys in `.env`.

```bash
ixora agentos remove personal
```

- **managed** — the compose file is regenerated; the system's containers stop on the next `ixora stack restart`. Volumes are preserved.
- **workspace** — only the registry entry is removed; the cloned workspace files and the infra record remain. Remove those too with `ixora workspace delete`.

---

## `ixora agentos default [id] [--clear]`

The default kicks in when 2+ systems are available and no `--system` flag is passed.

```bash
ixora agentos default                # show current default
ixora agentos default prod           # set
ixora agentos default --clear        # unset — require --system again
```

Equivalent env-var form: `IXORA_DEFAULT_SYSTEM=prod`.

Targeting resolution (full rules in [`../global-options.md`](../global-options.md)):

1. Explicit `--system <id>` wins.
2. `--url` wins over both (skips system lookup).
3. Configured default + currently available → use it.
4. Exactly one available → use it.
5. Otherwise → error.

---

## `ixora stack system add` — provision a managed stack

`ixora stack system add` provisions a **new managed (local) stack**. (External URLs are registered with `ixora agentos add`.)

```bash
ixora stack system add                              # interactive
ixora stack system add --id prod --name "Production"
```

| Flag | Meaning |
|---|---|
| `--id <id>` | System ID — lowercase, alphanumeric + hyphens. Used in container names. |
| `--name <name>` | Human-readable display name. |

The installer additionally prompts for IBM i hostname, username, password, port, and a pack selection (a multi-select pack picker; keep all for everything, or uncheck to deploy a subset).

When adding a 2nd system to an existing per-system-DB deployment, the next `ixora stack restart` adds a one-shot `db-init` container that creates the new `ai_<id>` database and enables pgvector.

---

## `ixora stack system list` — managed stacks only

```
$ ixora stack system list

  Managed stacks

     ID            URL                                     PACKS
  *  default       http://localhost:18000                  all
     prod          http://localhost:18001                  2 packs
```

`PACKS` shows how many packs the system deploys — `all` (no profile file), or `N packs` for a subset. URLs are derived from each system's assigned API port. For the full cross-kind view (external and workspace too), use `ixora agentos`.

---

## `ixora stack system start | stop | restart <id>`

Per-system lifecycle. Only valid for **managed** systems.

```bash
ixora stack system start prod
ixora stack system stop prod
ixora stack system restart prod
```

Starts/stops just the containers for that one system (`api-<id>`, `mcp-<id>`, and the shared `agentos-db` if it isn't already up).

Calling it on an external errors with a hint:

```
$ ixora stack system start personal
Error: 'personal' is an external AgentOS endpoint.
ixora does not lifecycle-manage external entries.
```

(Workspaces are started inside the workspace with `ixora workspace up`, not here.)

---

## Credentials in `~/.ixora/.env`

Per-system blocks managed by add/remove:

```env
# Managed system credentials
SYSTEM_PROD_HOST='ibmi-prod.example.com'
SYSTEM_PROD_PORT='8076'
SYSTEM_PROD_USER='PRODUSER'
SYSTEM_PROD_PASS='...'

# External system AgentOS key
SYSTEM_PERSONAL_AGENTOS_KEY='sk-xxx'
```

To rotate a managed system's password:

```bash
ixora stack config set SYSTEM_PROD_PASS 'new-password'
ixora stack restart
```

---

## Per-system database

By default, each managed system gets its own `ai_<id>` Postgres database (inside the shared `agentos-db` container). The container DB name lowercases the system id and replaces non-alphanumerics with `_`:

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

### Add a second IBM i system, then target it

```bash
ixora stack system add                       # interactive — adds 'prod'
ixora stack restart                          # creates api-prod, mcp-prod, ai_prod DB
ixora --system prod agents list              # one-off
ixora agentos default prod                   # persistent default
ixora agents list                            # now uses prod
```

### Register a teammate's AgentOS

```bash
ixora agentos add --id alice \
  --agentos-url http://10.0.0.42:18000 --agentos-key sk-team-xxx
ixora --system alice agents list
```

### Develop a workspace, then target it

```bash
ixora workspace create -t ibmi-agentos-docker -n myagent  # clones + registers a workspace system
cd myagent && ixora workspace up                        # start it (docker or podman)
ixora agentos                                        # 'myagent' now shows a live URL
ixora --system myagent agents list
```

If your AgentOS listens on a container port other than `8000`, set it at create
time with `ixora workspace create --port <n>` (stored as `port:` on the workspace
entry) so `ixora agentos` discovers the right host URL.

### Quickly point at a brand-new ad-hoc URL

```bash
ixora --url http://localhost:18099 agents list      # skips system resolution entirely
```

---

## See also

- [`profiles.md`](profiles.md) — stack shapes (`full` / `mcp` / `cli`) and per-system pack selection
- [`config.md`](config.md) — `stack packs` and `.env` configuration
- [`../workspace.md`](../workspace.md) — create and run workspaces
- [`../runtime/README.md`](../runtime/README.md) — how runtime commands choose a target
