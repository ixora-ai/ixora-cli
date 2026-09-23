# Stack lifecycle — `ixora stack`

> Canonical command reference: [`../docs/stack/install.md`](../docs/stack/install.md), [`../docs/stack/lifecycle.md`](../docs/stack/lifecycle.md), [`../docs/stack/config.md`](../docs/stack/config.md), [`../docs/stack/models.md`](../docs/stack/models.md). This page covers workflows and gotchas the docs don't transcribe.

Local-stack management. All commands live under `ixora stack <cmd>`. None of them respect `--instance` / `--url` — they target the local deployment directly. Containers (`agentos-db`, `api-<id>`, `ui`) are spawned via `docker compose` (or `podman compose`) against the generated `~/.ixora/docker-compose.yml`.

**Prereqs**: Node ≥ 22 and a running Docker (or Podman) daemon.

---

## install — first-time setup

```bash
ixora stack install
```

Interactive. Prompt sequence:

1. **Container runtime** — auto-detects `docker compose` v2, then `podman compose`, then legacy `docker-compose` v1. Forceable with `--runtime docker` / `--runtime podman`.
2. **Model provider** — `anthropic` | `openai` | `google` | `ollama` | `openai-compatible` | `custom`. Sets the appropriate env vars and prompts for an API key (skipped for local Ollama).
3. **Display name** — free-text label for the `default` stack instance registered in `ixora-systems.yaml` (shown in `ixora instances` and the UI).
4. **Pack selection** — a multi-select pack picker (pre-checked all-on). Keep all for every pack, or uncheck to deploy a subset (writes `~/.ixora/profiles/<id>.yaml`). Pre-select with `--packs all` or `--packs <ids>`.
5. **Image version** — registry tag list. Defaults to the latest semver; override with `--image-version v0.1.2`. Falls back to `latest` if the registry is unreachable.

Install never asks for IBM i credentials. It generates the instance's bootstrap sign-in key (`SYSTEM_DEFAULT_AGENTOS_KEY` in `.env`; the container gets only its SHA-256) and vault key (`~/.ixora/secrets/default.vault.key`, back it up), and ends by printing `ixora connections add --host <host> --user <USER>` — the step that stores an IBM i sign-on on the running instance.

Re-running `install` against an existing `~/.ixora/.env` offers **Reconfigure** (re-walk with current values as defaults) or **Cancel**.

After install the stack **is** started — `install` ends with `docker compose up -d` and a `/health` poll. If the API container doesn't come up healthy, `install` (like `start` and `restart`) prints the failure and exits `2` instead of the banner; the written config stays, so fix the cause and run `ixora stack start`. See [`../docs/troubleshooting.md`](../docs/troubleshooting.md) (Installation section).

Full walkthrough: [`../docs/stack/install.md`](../docs/stack/install.md).

---

## start / stop / restart / status

```bash
ixora stack start [service]            # all services in the active profile, or one
ixora stack stop  [service]
ixora stack restart [service]
ixora stack status                     # service list + active profile + image version
```

`start` writes/rewrites `~/.ixora/docker-compose.yml` from the current profile and runs `compose up -d`. With no `--profile`, the persisted `IXORA_PROFILE` is reused. It then waits for the API container to report healthy and, when it does not (exited, crash-looping, or still starting at the 30 s timeout), exits `2` with an error rather than the banner — safe to chain with `&&`. `restart` does the same.

`status` shows: each service's state, container name, port mapping, active **stack profile** (`full`/`headless`), runtime (`docker compose` / `podman compose`), and image tag.

```bash
ixora stack status --profile headless  # restrict the table to the headless scope (DB + API)
```

Stack profile is persisted in `IXORA_PROFILE`. Switching is non-destructive — narrower profiles (e.g. `stop --profile headless` while running `full`) only touch services in scope.

`--profile` semantics in detail: [`profiles.md`](profiles.md) and [`../docs/stack/profiles.md`](../docs/stack/profiles.md).

---

## upgrade / uninstall / logs / version

```bash
ixora stack upgrade                   # latest tag for the configured channel
ixora stack upgrade v0.1.3            # pin specific version
ixora stack upgrade --no-pull         # don't fetch; use already-pulled image
ixora stack uninstall                 # stop services + remove images; volumes preserved
ixora stack uninstall --purge         # ALSO removes the agentos-db volume — DESTROYS DATA
ixora stack logs                      # tail all services in the active profile
ixora stack logs api-default          # tail one service
ixora stack version                   # CLI + image versions
```

`upgrade [version]` accepts bare versions (`0.1.3`) or `v`-prefixed (`v0.1.3`); both normalize internally. Writes `IXORA_VERSION` and regenerates compose.

The Postgres volume is kept, and the API **migrates its schema in place** on the first boot of a new image — `upgrade` prints a backup hint and, in a terminal, asks for confirmation before touching anything (no terminal: it continues), then waits up to 10 minutes for the first boot (a container that exits or keeps crashing fails the wait within seconds and triggers the rollback). Across an agno major version (2.x → 3.0, i.e. from `v0.0.42` or earlier) the previous image cannot fully use the migrated database, so back up the `ixora_pgdata` volume first if a way back matters.

To roll back: `ixora stack upgrade <older-version>` re-pins the image only. If a 2.x → 3.0 migration already ran, revert it first (`ixora databases migrate agentos-db --target-version 2.5.6` against the new image, once per instance with `-i <id>`) or restore the volume backup, which covers every instance — see [`../docs/stack/lifecycle.md`](../docs/stack/lifecycle.md#database-migration).

`logs` is bounded by default. Asking for a container that isn't in the active profile fails fast (e.g. `logs ui --profile headless` errors instead of silently no-op'ing).

**`uninstall --purge` is destructive** — confirm before running. To back up first:

```bash
docker compose -p ixora -f ~/.ixora/docker-compose.yml --env-file ~/.ixora/.env \
  exec -T agentos-db sh -c 'pg_dump -U "$POSTGRES_USER" -d ai_default' > backup.sql
```

---

## config — view and edit deployment configuration

```bash
ixora stack config show                              # current ~/.ixora/.env table (masked)
ixora stack config set <key> <value>                 # programmatic update; preserves comments
ixora stack config edit                              # open .env in $EDITOR
```

`ixora stack config` is **`.env`-only**. Choosing which packs an instance deploys lives in `ixora stack packs` (see below).

Common keys (`config set <KEY> <VALUE>`):

| Key | Purpose |
|---|---|
| `IXORA_DB_ISOLATION` | `per-system` (default) or `shared` |
| `IXORA_PROFILE` | Stack shape (`full`/`headless`) — usually set via `--profile` |
| `IXORA_VERSION` | Pin the image tag used on `start`/`upgrade` |
| `IXORA_DEFAULT_INSTANCE` | Implicit `--instance` when 2+ are available |
| `IXORA_API_PORT` / `DB_PORT` | Override host ports (`18000` / `15432`) |
| `OLLAMA_HOST` | Ollama endpoint |
| `SYSTEM_<ID>_AGENTOS_KEY` | The instance's credential (a stack instance's bootstrap sign-in key; for an external one, the sign-in key `ixora login` stored or a service-account token) |

**Always restart after `config set`** — the API container reads these at startup:

```bash
ixora stack config set IXORA_DB_ISOLATION shared && ixora stack restart
```

---

## packs — choose which packs an instance deploys

```bash
ixora stack packs list                            # list the image's packs
ixora stack packs list <instance>                 # mark which are enabled on <instance> (● / ○)
ixora stack packs select                          # pick a stack instance, then the pack picker
ixora stack packs select <instance>               # open the picker directly for that instance
ixora stack packs select <instance> --packs ibmi-core   # non-interactive subset
ixora stack packs select <instance> --packs all         # every pack (removes the profile file)
```

A pack bundles related agents, teams, workflows, and knowledge bases. A stack instance with **no** profile file deploys **every** pack (and future packs on upgrade); a **subset** is written to `~/.ixora/profiles/<system>.yaml` as a `packs:` list. Restart the instance after changing packs:

```bash
ixora stack restart <id>
```

**`stack packs select` is stack-kind only.** Externals are configured at their AgentOS source — running it against an external (or with no stack instances registered) errors out with a hint to `ixora stack install` or `ixora stack add`.

`stack packs list` also has `--refresh` (re-fetch the manifest, ignore cache) and `--image <ref>` (inspect a different image). Not to be confused with `ixora components` (runtime): the **stack packs** view inspects the **image's manifest**; the **runtime** `components` command manages live components on the AgentOS server. See [`observability.md`](observability.md).

---

## models — the model registry

```bash
ixora stack models                                            # list (default): active models + catalog
ixora stack models add anthropic:claude-opus-4-6              # add a model to the registry (interactive when no arg)
ixora stack models set anthropic:claude-opus-4-6              # set the base model (interactive picker when no arg)
ixora stack models set openai:gpt-4o --team-member             # set the team-member override
ixora stack models set anthropic:claude-opus-4-6 --team-leader # set the team-leader override
ixora stack models set anthropic                              # legacy: switch provider defaults wholesale
ixora stack models show                                       # provider-centric summary
```

The base model is inherited by every agent, team member, and team leader; `--team-member` / `--team-leader` are opt-in overrides. The catalog lives in `IXORA_MODELS` in the env file; added models are registered with AgentOS at the next restart (they then appear in `ixora models list`). Interactive `set` (no arg) opens a picker over the configured models; a bare provider name keeps the old provider-switch flow (prompts for the API key unless `ollama`; OpenAI-compatible also prompts for the base URL). When a single managed local stack is running, the change applies live — no restart needed; otherwise it falls back to the restart prompt/hint:

```bash
ixora stack models set anthropic:claude-opus-4-6
```

To change one agent's model, use the runtime command `ixora agents set-model <id> [model]` — an override kept across applies and restarts (`--clear` removes it). `ixora teams set-model <id> [model] [--member <agent_id>]` switches a **live** team without a restart (model A/B testing); that change lasts until the stack restarts.

Not to be confused with `ixora models list` (runtime), which queries the AgentOS server for what models it can load. See [`../docs/runtime/models.md`](../docs/runtime/models.md).

---

## Service names

Compose service names are **templated per instance**, not fixed:

| Service | Present when | Notes |
|---|---|---|
| `agentos-db` | Always | Shared Postgres for every stack instance |
| `db-init` | Per-system isolation with 2+ instances | One-shot DB provisioner; transient |
| `api-<system_id>` | Always (per stack instance) | E.g. `api-default`, `api-prod`; reaches its IBM i in-process over Mapepire |
| `ui` | Stack profile `full` only | Single instance shared across instances |

Pass any of these to `stack logs|restart|stop|start <service>`. Run `ixora stack status` for the live list.

The status output has two columns that look similar:

- **SERVICE** — canonical compose service name (`api-default`, `agentos-db`, …). What scripts should use.
- **NAME** — actual container name compose assigns: `ixora-<service>-<replica>`, e.g. `ixora-api-default-1`.

The CLI accepts **either form** — it strips the `ixora-` prefix and `-<N>` replica suffix. Prefer the SERVICE form in scripts; it's stable across replicas and project names.

---

## Runtime detection order

Compose command resolution, in order:

1. `docker compose` (v2 plugin)
2. `podman compose`
3. `docker-compose` (legacy v1 standalone)

Force one with `--runtime docker` or `--runtime podman` at any `stack` command. Useful when both are installed and ixora picks the wrong one.

---

## Where things live

```
~/.ixora/
├── .env                         # provider keys, SYSTEM_<ID>_*, IXORA_* (mode 0600)
├── ixora-systems.yaml           # registered instances (stack, external, workspace)
├── docker-compose.yml           # generated by `start` from the current profile
├── profiles/
│   └── <system-id>.yaml         # pack subset for instances that deploy fewer than all packs
└── user_tools/                  # custom tool definitions mounted into api-<id>
```

Full file formats: [`../docs/configuration.md`](../docs/configuration.md).

---

## Common flows

### First-time install through to first agent run

```bash
ixora stack install                               # interactive
ixora stack status                                # confirm everything Up
ixora status                                      # AgentOS reports agents loaded?
ixora agents list
ixora agents run <id> "<message>" --stream
```

### Switch from `--profile full` to `--profile headless` (no UI)

```bash
ixora stack start --profile headless              # regenerates compose; removes the orphan ui container
ixora stack status                                # confirm
```

### Apply a config change

```bash
ixora stack config set IXORA_DB_ISOLATION shared
ixora stack restart                               # API reads at startup
ixora stack config show | grep IXORA_DB_ISOLATION
```

### Roll back to a previous image

```bash
ixora stack upgrade v0.1.2                        # downgrade by re-pinning
ixora stack status                                # confirm
```

---

## See also

- [`../docs/stack/install.md`](../docs/stack/install.md), [`../docs/stack/lifecycle.md`](../docs/stack/lifecycle.md), [`../docs/stack/config.md`](../docs/stack/config.md), [`../docs/stack/models.md`](../docs/stack/models.md)
- [`../docs/troubleshooting.md`](../docs/troubleshooting.md) — installation and runtime failure modes
- [`systems.md`](systems.md) — multi-instance add/remove/start/stop, stack vs external vs workspace; `ixora instances` is the cross-kind directory
- [`profiles.md`](profiles.md) — the three "profile" concepts deconflicted
