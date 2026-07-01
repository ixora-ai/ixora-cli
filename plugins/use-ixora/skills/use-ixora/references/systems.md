# Multi-system management — `ixora agentos` + `ixora stack system`

> Canonical command reference: [`../docs/stack/systems.md`](../docs/stack/systems.md). This page covers the kind discriminator, the implicit-pick rule, env var conventions, and worked examples. Run `ixora agentos --help` and `ixora stack system --help` to discover the live flag surface.

`ixora` operates against one or more **systems**, all listed in `~/.ixora/ixora-systems.yaml`. Each is one of three kinds:

| Kind | What it is | Lifecycle commands? |
|---|---|---|
| `managed` | An ixora-provisioned IBM i stack (compose-based, runs locally) | Yes — `ixora stack system start\|stop\|restart` |
| `external` | An existing AgentOS-compatible URL (local or remote) ixora doesn't lifecycle-manage | No — runs at its own source |
| `workspace` | A cloned AgentOS codebase (`ixora workspace create`) you develop and run | Yes — `ixora workspace up\|down` inside the workspace |

Two command surfaces work over that registry:

- **`ixora agentos`** — the cross-kind **directory**: list every system, register external URLs, remove any entry, and pick the default target.
- **`ixora stack system`** — provision and lifecycle the **managed** stacks only.

All three kinds are valid targets for the runtime commands (`ixora agents`, `ixora traces`, …). Credentials live in `~/.ixora/.env`.

---

## `ixora agentos` — the directory

```bash
ixora agentos                             # = agentos list
ixora agentos list                        # all kinds + live running indicator
ixora agentos list --json                 # flat array (scriptable); --json id,kind,url projects fields
ixora agentos add                         # register an external AgentOS URL
ixora agentos remove <id>                 # remove any system (managed/external/workspace)
ixora agentos default [id] [--clear]      # show/set/clear the default target
```

### `agentos add` (external)

External URLs are registered here, not under `ixora stack system add`.

```bash
ixora agentos add                                                          # interactive
ixora agentos add --id personal --agentos-url http://localhost:8080 [--agentos-key sk-xxx]
```

- `--id <id>` — system ID (lowercase, alphanumeric + hyphens)
- `--name <name>` — display name
- `--agentos-url <url>` — the AgentOS URL (prefixed because `--url` is a program-global one-off override)
- `--agentos-key <key>` — optional API key (stored as `SYSTEM_<ID>_AGENTOS_KEY`)

### `agentos remove`

Removes any kind from the registry and strips its `SYSTEM_<ID>_*` keys from `.env`. For a `managed` system the compose file is regenerated (its containers stop on the next `ixora stack restart`). For a `workspace`, only the registry entry is removed — the cloned workspace and infra record remain (`ixora workspace delete` removes those).

### `agentos default`

```bash
ixora agentos default               # show the current default
ixora agentos default dev           # set 'dev' as the default
ixora agentos default --clear       # unset — require --system again
```

Used when **2+ systems are available** and `--system` is omitted. `--system <id>` always wins. Equivalent env-var form: `IXORA_DEFAULT_SYSTEM=<id>`.

---

## `ixora stack system` — managed stacks

```bash
ixora stack system add                    # provision a new managed stack (interactive)
ixora stack system add --id dev --name "Development"
ixora stack system remove <id>            # remove a managed system (cleans up env keys)
ixora stack system list                   # MANAGED stacks only — ID + URL + MODE
ixora stack system start   <id>           # boot that system's containers
ixora stack system stop    <id>
ixora stack system restart <id>
```

`stack system add` provisions a **managed** stack only (external URLs → `ixora agentos add`). Managed adds prompt for IBM i host/port/user/password and a pack selection (a multi-select pack picker; keep all, or uncheck to deploy a subset). When adding a 2nd managed system to a per-system-DB deployment, the next `ixora stack restart` adds a one-shot `db-init` container that creates the new `ai_<id>` database and enables `pgvector`.

`stack system start|stop|restart` are **managed only**. Calling them on an external errors with a hint; workspaces are started inside the workspace with `ixora workspace up`.

For the full cross-kind view, use `ixora agentos` — `ixora stack system list` shows managed stacks only.

---

## Implicit-pick rule

A system is **available** if:

- it's `managed` AND its containers are running, OR
- it's `external` (no docker check — externals are always considered available), OR
- it's `workspace` AND its workspace is running (`ixora workspace up`)

Then:

```
available count = 0  →  error: "no system available"
available count = 1  →  implicit pick — no flag needed
available count ≥ 2  →  use the default (if set), otherwise require --system
```

`--url <url>` skips this entirely — it overrides system resolution and hits the URL directly. `--key <key>` overrides the API key for that one invocation. Both are useful for one-off probes against unregistered AgentOS endpoints.

---

## Env var naming convention

System IDs map to env var names by **uppercasing and replacing hyphens with underscores**:

| System ID | Env var prefix |
|---|---|
| `default` | `SYSTEM_DEFAULT_` |
| `prod` | `SYSTEM_PROD_` |
| `my-system` | `SYSTEM_MY_SYSTEM_` |

### Managed system env vars

| Var | Purpose |
|---|---|
| `SYSTEM_<ID>_HOST` | IBM i hostname |
| `SYSTEM_<ID>_PORT` | IBM i port (default 8076) |
| `SYSTEM_<ID>_USER` | IBM i username |
| `SYSTEM_<ID>_PASS` | IBM i password |

### External / workspace AgentOS key

| Var | Purpose |
|---|---|
| `SYSTEM_<ID>_AGENTOS_KEY` | API key (optional; only if the endpoint needs auth) |

The external URL and the workspace path live on the system entry in `ixora-systems.yaml`, not in `.env`. Write env keys with `ixora stack config set <key> <value>` (never hand-edit `.env`).

---

## `ixora-systems.yaml` shape

```yaml
# Ixora Systems Configuration
# Manage with: ixora agentos (list/add/remove/default) · ixora stack system add (managed) · ixora workspace (workspaces)
systems:
  - id: default
    name: 'Default'
    kind: managed           # no profile file ⇒ deploys every pack

  - id: dev
    name: 'Development'
    kind: managed           # pack subset lives at ~/.ixora/profiles/dev.yaml

  - id: personal
    name: 'Personal local AgentOS'
    kind: external
    url: 'http://localhost:8080'

  - id: myagent
    name: 'myagent'
    kind: workspace
    workspace: '/Users/me/myagent'
```

| Field | Type | Required | Meaning |
|---|---|---|---|
| `id` | string | yes | Lowercase, alphanumeric + hyphens |
| `name` | string | yes | Human-readable display name |
| `kind` | `managed` \| `external` \| `workspace` | yes | Discriminator (defaults to `managed` if missing) |
| `url` | string | external | External AgentOS endpoint |
| `workspace` | string | workspace | Path to the cloned workspace |
| `port` | number | workspace | Container port the AgentOS listens on (default `8000`); set via `ixora workspace create --port <n>`. Used to discover the published host URL. |

Managed systems carry no pack field here. A system with no `~/.ixora/profiles/<id>.yaml` deploys **every** pack; a subset lives in that file as a `packs:` list (managed by `ixora stack packs select`).

The default target is set/cleared via `ixora agentos default` (persisted as `IXORA_DEFAULT_SYSTEM` in `.env`).

---

## Multi-system DB layout

By default each managed system gets its own `ai_<id>` Postgres database inside the **shared** `agentos-db` container. Sessions, memory, knowledge, and learnings are per-system isolated.

To consolidate everything into one shared `ai` database:

```bash
ixora stack config set IXORA_DB_ISOLATION shared
ixora stack restart
```

A single-system deployment with the default `per-system` isolation just gets `ai_default` (no extra container). With 2+ systems, a one-shot `db-init` service provisions the additional databases on first boot. Switching modes does not move data. Migration steps: [`../docs/configuration.md`](../docs/configuration.md) (see "Per-system database isolation").

---

## Worked examples

### Add a managed prod system

```bash
ixora stack system add --id prod --name "Production"
# prompts: host, port, user, password, pack selection

ixora stack system start prod                    # boots its containers
ixora agentos                                    # confirm it's listed and running
ixora --system prod agents list                  # target prod for runtime ops
```

### Register an external local AgentOS

```bash
ixora agentos add --id personal --agentos-url http://localhost:8080
ixora --system personal agents list              # works
```

### Develop a workspace, then target it

```bash
ixora workspace create -t agentos-docker -n myagent  # clones + registers a workspace system
cd myagent && ixora workspace up                      # start it
ixora agentos                                      # 'myagent' now shows a live URL
ixora --system myagent agents list
```

### Switch the default

```bash
ixora agentos                                    # see what's there
ixora agentos default prod                       # bare commands now hit prod
ixora agents list                                # implicit prod
ixora --system dev agents list                   # one-off override
ixora agentos default --clear                    # back to "must specify --system"
```

### Probe an ad-hoc AgentOS without registering

```bash
ixora --url http://localhost:18099 agents list                  # one-off
ixora --url http://10.0.0.42:18000 --key sk-xxx agents list     # with auth
```

---

## See also

- [`../docs/stack/systems.md`](../docs/stack/systems.md) — canonical command reference
- [`../docs/configuration.md`](../docs/configuration.md) — `~/.ixora/.env` and `ixora-systems.yaml` formats
- [`profiles.md`](profiles.md) — pack selection vs stack profile
- [`stack-lifecycle.md`](stack-lifecycle.md) — host-wide lifecycle commands
