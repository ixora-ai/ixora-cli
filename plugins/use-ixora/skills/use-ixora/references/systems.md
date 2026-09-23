# Multi-instance management — `ixora instances` + `ixora stack`

> Canonical command reference: [`../docs/stack/systems.md`](../docs/stack/systems.md). This page covers the kind discriminator, the implicit-pick rule, env var conventions, and worked examples. Run `ixora instances --help` and `ixora stack --help` to discover the live flag surface.

`ixora` operates against one or more **instances**, all listed in `~/.ixora/ixora-systems.yaml`. Each is one of three kinds:

| Kind | What it is | Lifecycle commands? |
|---|---|---|
| `stack` | An ixora-provisioned IBM i stack (compose-based, runs locally) | Yes — `ixora stack start\|stop\|restart` |
| `external` | An existing AgentOS-compatible URL (local or remote) ixora doesn't lifecycle-manage | No — runs at its own source |
| `workspace` | A cloned AgentOS codebase (`ixora workspace create`) you develop and run | Yes — `ixora workspace up\|down` inside the workspace |

> **Note:** `workspace` is an experimental command group, hidden by default. Enable it with `ixora features enable workspace` (or `IXORA_FEATURE_WORKSPACE=1`) before using any `ixora workspace …` command.

Two command surfaces work over that registry:

- **`ixora instances`** — the cross-kind **directory**: list every instance, register external URLs, remove any entry, and pick the default target.
- **`ixora stack`** — provision and lifecycle the **stack**-kind instances only.

All three kinds are valid targets for the runtime commands (`ixora agents`, `ixora traces`, …). Credentials live in `~/.ixora/.env`.

---

## `ixora instances` — the directory

```bash
ixora instances                             # = instances list
ixora instances list                        # all kinds + live running indicator
ixora instances list --json                 # flat array (scriptable); --json id,kind,url projects fields
ixora instances add                         # register an external AgentOS URL, then sign in
ixora instances remove <id>                 # remove any instance (stack/external/workspace)
ixora instances default [id] [--clear]      # show/set/clear the default target
```

### `instances add` (external)

External URLs are registered here, not under `ixora stack add`.

```bash
ixora instances add                                                          # interactive; asks "Sign in now?"
ixora instances add --id prod --agentos-url https://ixora-api.example.com --invite ixc_…
ixora instances add --id ci --agentos-url https://ixora-api.example.com --agentos-key "$IXORA_SA_TOKEN"
```

- `--id <id>` — instance ID (lowercase, alphanumeric + hyphens)
- `--name <name>` — display name
- `--agentos-url <url>` — the AgentOS URL (prefixed because `--url` is a program-global one-off override)
- `--invite <code>` — sign in with a one-time invite or reset code from an admin; `--password-stdin` reads the new password from stdin
- `--agentos-key <key>` — store a credential instead of signing in: a service-account token (`agno_pat_…`) or a sign-in key (`ixp_…`), kept as `SYSTEM_<ID>_AGENTOS_KEY`

Signing in stores a sign-in key as `SYSTEM_<ID>_AGENTOS_KEY`; later sign-ins use `ixora login -i <id>`. See [`docs/runtime/access.md`](../docs/runtime/access.md).

### `instances remove`

Removes any kind from the registry and strips its `SYSTEM_<ID>_*` keys from `.env`. For a `stack` instance the compose file is regenerated (its containers stop on the next `ixora stack restart`). For a `workspace`, only the registry entry is removed — the cloned workspace and infra record remain (`ixora workspace delete` removes those).

### `instances default`

```bash
ixora instances default               # show the current default
ixora instances default dev           # set 'dev' as the default
ixora instances default --clear       # unset — require --instance again
```

Used when **2+ instances are available** and `--instance` is omitted. `--instance <id>` always wins. Equivalent env-var form: `IXORA_DEFAULT_INSTANCE=<id>`.

---

## `ixora stack` — stack instances

```bash
ixora stack add                    # provision a new stack instance (interactive)
ixora stack add --id dev --name "Development"
ixora stack remove <id>            # remove a stack instance (cleans up env keys)
ixora stack list                   # STACK instances only — ID + URL + MODE
ixora stack start   <id>           # boot that instance's containers
ixora stack stop    <id>
ixora stack restart <id>
```

`stack add` provisions a **stack**-kind instance only (external URLs → `ixora instances add`). It prompts for an id and display name only; the new instance deploys every pack (trim with `ixora stack packs select <id>`), and its admin token and vault key are generated on its first start. It never asks for IBM i credentials: add them to the running instance with `ixora --instance <id> connections add --host <host> --user <USER>`. When adding a 2nd stack instance to a per-system-DB deployment, the next `ixora stack restart` adds a one-shot `db-init` container that creates the new `ai_<id>` database and enables `pgvector`.

`stack start|stop|restart` are **stack-kind only**. Calling them on an external errors with a hint; workspaces are started inside the workspace with `ixora workspace up`.

For the full cross-kind view, use `ixora instances` — `ixora stack list` shows stack instances only.

---

## Implicit-pick rule

An instance is **available** if:

- it's `stack`-kind AND its containers are running, OR
- it's `external` (no docker check — externals are always considered available), OR
- it's `workspace` AND its workspace is running (`ixora workspace up`)

Then:

```
available count = 0  →  error: "no instance available"
available count = 1  →  implicit pick — no flag needed
available count ≥ 2  →  use the default (if set), otherwise require --instance
```

`--url <url>` skips this entirely — it overrides instance resolution and hits the URL directly. `--key <key>` overrides the API key for that one invocation. Both are useful for one-off probes against unregistered AgentOS endpoints.

---

## Env var naming convention

Instance IDs map to env var names by **uppercasing and replacing hyphens with underscores**:

| Instance ID | Env var prefix |
|---|---|
| `default` | `SYSTEM_DEFAULT_` |
| `prod` | `SYSTEM_PROD_` |
| `my-system` | `SYSTEM_MY_SYSTEM_` |

### The instance credential

| Var | Purpose |
|---|---|
| `SYSTEM_<ID>_AGENTOS_KEY` | The credential the runtime commands authenticate with. A stack instance's is the bootstrap sign-in key the CLI generates for `admin` (the container gets only its SHA-256). An external instance's is the sign-in key `ixora login` (or `ixora instances add`) stored, or a service-account token. The CLI exchanges a sign-in key (`ixp_…`) for short-lived access tokens; a service-account token (`agno_pat_…`) is sent as is. |

IBM i hosts, users, and passwords are not env vars: they are connections stored on the instance (`ixora connections add`).

The external URL and the workspace path live on the instance entry in `ixora-systems.yaml`, not in `.env`. Write env keys with `ixora stack config set <key> <value>` (never hand-edit `.env`).

---

## `ixora-systems.yaml` shape

```yaml
# Ixora Systems Configuration
# Manage with: ixora instances (list/add/remove/default) · ixora stack add (stack) · ixora workspace (templates)
systems:
  - id: default
    name: 'Default'
    kind: stack           # no profile file ⇒ deploys every pack

  - id: dev
    name: 'Development'
    kind: stack           # pack subset lives at ~/.ixora/profiles/dev.yaml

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
| `kind` | `stack` \| `external` \| `workspace` | yes | Discriminator (defaults to `stack` if missing) |
| `url` | string | external | External AgentOS endpoint |
| `workspace` | string | workspace | Path to the cloned workspace |
| `port` | number | workspace | Container port the AgentOS listens on (default `8000`); set via `ixora workspace create --port <n>`. Used to discover the published host URL. |

Stack instances carry no pack field here. An instance with no `~/.ixora/profiles/<id>.yaml` deploys **every** pack; a subset lives in that file as a `packs:` list (managed by `ixora stack packs select`).

The default target is set/cleared via `ixora instances default` (persisted as `IXORA_DEFAULT_INSTANCE` in `.env`).

---

## Multi-instance DB layout

By default each stack instance gets its own `ai_<id>` Postgres database inside the **shared** `agentos-db` container. Sessions, memory, knowledge, and learnings are per-system isolated.

To consolidate everything into one shared `ai` database:

```bash
ixora stack config set IXORA_DB_ISOLATION shared
ixora stack restart
```

A single-instance deployment with the default `per-system` isolation just gets `ai_default` (no extra container). With 2+ instances, a one-shot `db-init` service provisions the additional databases on first boot. Switching modes does not move data. Migration steps: [`../docs/configuration.md`](../docs/configuration.md) (see "Per-system database isolation").

---

## Worked examples

### Add a stack prod instance

```bash
ixora stack add --id prod --name "Production"
# prompts only for what the flags leave out; no IBM i credentials

ixora stack start prod                    # boots its containers
ixora instances                                    # confirm it's listed and running
ixora --instance prod connections add --host <host> --user <USER>   # store an IBM i sign-on on prod
ixora --instance prod agents list                  # target prod for runtime ops
```

### Register an external local AgentOS

```bash
ixora instances add --id personal --agentos-url http://localhost:8080
ixora --instance personal agents list              # works
```

### Develop a workspace, then target it

```bash
ixora workspace create -t agentos-docker -n myagent  # clones + registers a workspace instance
cd myagent && ixora workspace up                      # start it
ixora instances                                      # 'myagent' now shows a live URL
ixora --instance myagent agents list
```

### Switch the default

```bash
ixora instances                                    # see what's there
ixora instances default prod                       # bare commands now hit prod
ixora agents list                                # implicit prod
ixora --instance dev agents list                   # one-off override
ixora instances default --clear                    # back to "must specify --instance"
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
