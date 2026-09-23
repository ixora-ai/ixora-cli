# Configuration

All ixora state lives under `~/.ixora/`. Two files are user-editable; everything else is auto-generated.

```
~/.ixora/
  .env                    # settings + secret references (mode 0600)
  ixora-systems.yaml      # IBM i system definitions
  docker-compose.yml      # auto-generated — do not edit
  api.env                 # auto-generated from .env — do not edit
  profiles/<id>.yaml      # per-system pack selection (only when a subset is chosen)
  user_tools/             # custom tool definitions mounted into the API container
```

Use `ixora stack config show` to print the active configuration with the file paths it came from.

---

## `~/.ixora/.env`

Plain `KEY='value'` lines. Created by `ixora stack install`. Edit with `ixora stack config edit`, or programmatically with `ixora stack config set KEY VALUE`. Always restart after editing: `ixora stack restart`.

```env
# Model provider — the base model, inherited by every agent, team member,
# and team leader
IXORA_AGENT_MODEL='anthropic:claude-sonnet-4-6'
ANTHROPIC_API_KEY='sk-ant-...'

# Optional overrides — unset means inherit IXORA_AGENT_MODEL
# IXORA_TEAM_MODEL='anthropic:claude-haiku-4-5'
# IXORA_LEADER_MODEL='anthropic:claude-sonnet-4-6'

# Stack deployment shape — full | headless
IXORA_PROFILE='full'
IXORA_VERSION='v0.1.2'

# Optional: shared single-database layout (default is per-system DB)
# IXORA_DB_ISOLATION='shared'
```

### Per-instance credentials

Each instance has one `.env` key, the credential the runtime commands authenticate with:

```env
# Stack instance: the bootstrap sign-in key the CLI generates for `admin` (the container gets only its SHA-256)
SYSTEM_LOCAL_AGENTOS_KEY='ixp_…'

# External instance: the sign-in key `ixora login` or `ixora instances add` stored
SYSTEM_PROD_AGENTOS_KEY='ixp_…'

# Or a service-account token, stored with `ixora instances add --agentos-key`
SYSTEM_CI_AGENTOS_KEY='agno_pat_…'
```

A sign-in key is exchanged for short-lived access tokens, cached in `~/.ixora/cache/jwt/`; see [`runtime/access.md`](runtime/access.md#credentials). `ixora logout` and `ixora stack remove <id>` remove the key. IBM i hosts, users, and passwords are not in `.env`: add them to the instance with [`ixora connections add`](runtime/connections.md), which stores the password encrypted with the instance's vault key (`~/.ixora/secrets/<id>.vault.key` for a stack instance).

### Secret references

A `.env` value can be a `ref+keyring://…` **reference** to the OS keyring (macOS Keychain, Windows Credential Manager, Linux Secret Service): the CLI resolves it in memory at start time, so the plaintext never rests on disk. See [`stack/secrets.md`](stack/secrets.md) for `ixora stack secrets status`, the `ref+cmd://` backend for external secret managers, and `config set --secret` for opting a key in.

### Read / write from the CLI

```bash
ixora stack config show                  # render the full config table
ixora stack config edit                  # open .env in $EDITOR
ixora stack config set IXORA_DB_ISOLATION shared
ixora stack restart                      # regenerate the compose, apply changes
```

### How settings reach the containers

On every start/restart the CLI regenerates `~/.ixora/api.env` from `.env` and each `api-<id>` container loads it via `env_file:`. **Every key you set flows through to every API container** — there is no allowlist, so new backend settings work without a CLI update; keys the backend doesn't know are ignored, and unset keys fall back to the backend's own defaults.

Two exceptions:

- `SYSTEM_<ID>_*` keys (the credentials) are excluded from `api.env`; each `api-<id>` container gets only the SHA-256 of its own bootstrap sign-in key (`IXORA_ADMIN_TOKEN_SHA256`).
- Values the CLI computes per instance (database name, instance identity, admin token hash, vault key file) or that define the local stack's shape (`IXORA_AUTH=token`) are set explicitly in the generated compose and can't be overridden from `.env`.

---

## `~/.ixora/ixora-systems.yaml`

Declarative list of IBM i systems. Browse the cross-kind directory with `ixora instances`; stack instances are added/removed via `ixora stack add` / `ixora stack remove`. Safe to read but normally not edited by hand.

```yaml
# Ixora Systems Configuration
# Manage with: ixora instances (list/add/remove/default) · ixora stack add (stack) · ixora workspace (templates)
systems:
  - id: default
    name: 'Development'
    kind: stack
  - id: prod
    name: 'Production'
    kind: stack
```

| Field | Type | Meaning |
|---|---|---|
| `id` | string | Lowercase + hyphenated identifier. Used in the container name (`api-<id>`) and credential env keys (`SYSTEM_<ID>_*`). |
| `name` | string | Human-readable display name shown in lists and UI. |
| `kind` | string | `stack` (default — ixora lifecycles it), `external` (AgentOS URL ixora only routes to), or `workspace` (created via `ixora workspace`, an experimental group you must first enable with `ixora features enable workspace`). |
| `url` | string | External instances only — AgentOS endpoint URL. |

Stack instances carry no pack field in `ixora-systems.yaml`. An instance with no `~/.ixora/profiles/<id>.yaml` deploys **every** pack (and picks up new packs on upgrade); a subset is stored in that profile file as a `packs:` list. Manage it with `ixora stack packs select <id>` / `ixora stack packs list <id>`.

---

## Per-system database isolation (default)

Each instance gets its **own** `ai_<id>` Postgres database (and its own `/data` volume) inside the shared `agentos-db` container. Sessions, memories, knowledge, and learnings stay isolated.

- **One instance**: just `ai_default`, nothing else.
- **2+ instances**: a one-shot `db-init` container creates each missing `ai_<id>` and enables `pgvector`. Adding an instance later just works on the next `ixora stack restart`.
- System IDs are lowercased; non-alphanumerics become `_` in database names. `my-prod` → `ai_my_prod`.

To switch to a shared `ai` database (every instance then mounts one vault key, `~/.ixora/secrets/shared.vault.key`, since they share its stored passwords):

```bash
ixora stack config set IXORA_DB_ISOLATION shared
ixora stack restart
```

`ixora stack config show` reports the active mode (`per-system` / `shared`) under **Deployment**.

Switching modes does not move existing data. To migrate from per-system to shared:

```bash
docker compose -p ixora -f ~/.ixora/docker-compose.yml --env-file ~/.ixora/.env \
  exec -T agentos-db sh -c 'pg_dump -U "$POSTGRES_USER" -d ai_default | psql -U "$POSTGRES_USER" -d ai'
```

---


## Container architecture

| Service | Image | Port | Role | Profiles |
|---|---|---|---|---|
| `agentos-db` | `docker.io/agnohq/pgvector:18` | `15432` | Postgres + pgvector | all |
| `db-init` | `docker.io/agnohq/pgvector:18` | — | One-shot DB creator (only with 2+ per-system isolated DBs) | all (when applicable) |
| `api-<id>` | `ghcr.io/ibmi-agi/ixora-api` | `18000+` | FastAPI backend serving the AgentOS endpoints; talks to its IBM i directly over Mapepire (port 8076) | all |
| `ui` | `ghcr.io/ibmi-agi/ixora-ui` | `13000` | Next.js web interface | `full` |

For multi-instance deployments, API ports increment per instance:

```
api-default → localhost:18000
api-prod    → localhost:18001
api-staging → localhost:18002
```

The bundled UI connects to the first instance (`:18000`). Use the other ports to reach other instances' APIs directly (or use `ixora --instance <id> agents list`).

---

## Running a second, isolated stack

Every container, network, and volume the stack creates is prefixed with the compose project name, `ixora` by default (`ixora-api-default-1`, `ixora_default`, `ixora_pgdata`). To bring up a throwaway stack next to your real one — for verification or CI — give it its own project name **and** its own config directory, and different host ports:

```bash
export HOME=/path/to/scratch-home          # a separate ~/.ixora
export IXORA_COMPOSE_PROJECT=ixora-test    # a separate set of containers and volumes
ixora stack install                        # pick ports that don't collide (IXORA_API_PORT, DB_PORT)
ixora stack start
```

`IXORA_COMPOSE_PROJECT` is read from the process environment, not from `.env`, and never reaches the containers. One name per stack: switching it for an existing stack does not move that stack's containers or data, it addresses a different set.

---

## Where to next

- Stack profile detail → [`stack/profiles.md`](stack/profiles.md)
- Manage multiple instances → [`stack/systems.md`](stack/systems.md)
- Override config from the CLI → [`stack/config.md`](stack/config.md)
- Troubleshoot installs → [`troubleshooting.md`](troubleshooting.md)
