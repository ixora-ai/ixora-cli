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

# Default IBM i system credentials
SYSTEM_DEFAULT_HOST='myibmi.example.com'
SYSTEM_DEFAULT_PORT='8076'
SYSTEM_DEFAULT_USER='MYUSER'
SYSTEM_DEFAULT_PASS='mypassword'

# Stack deployment shape — full | mcp
IXORA_PROFILE='full'
IXORA_VERSION='v0.1.2'

# Optional: shared single-database layout (default is per-system DB)
# IXORA_DB_ISOLATION='shared'
```

### Per-system credentials

For every stack instance added with `ixora stack add` (or external endpoint registered with `ixora instances add`), a block like the following is appended:

```env
SYSTEM_PROD_HOST='ibmi-prod.example.com'
SYSTEM_PROD_PORT='8076'
SYSTEM_PROD_USER='PRODUSER'
SYSTEM_PROD_PASS='ref+keyring://SYSTEM_PROD_PASS'

# External-only — AgentOS API key for the external endpoint
SYSTEM_PERSONAL_AGENTOS_KEY='sk-xxx'
```

`ixora stack remove <id>` cleans these up automatically (including the keyring entry).

### Secret references

When an OS keyring is available (macOS Keychain, Windows Credential Manager, Linux Secret Service), the IBM i password is stored there and `.env` holds only a `ref+keyring://…` **reference** — the CLI resolves it in memory at start time, so the plaintext never rests on disk. Without a keyring, credentials are stored plaintext in `.env` (mode 0600) exactly as before. See [`stack/secrets.md`](stack/secrets.md) for `ixora stack secrets status | migrate`, the `ref+cmd://` backend for external secret managers, and `config set --secret` for opting other keys in.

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

- `SYSTEM_<ID>_*` credentials are excluded from `api.env` and instead mapped per container, so each instance only ever sees its **own** IBM i credentials.
- Values the CLI computes per instance (database name, MCP URL, instance identity) or that define the local stack's shape (`AUTH_ENABLED`, `MCP_AUTH_MODE`) are set explicitly in the generated compose and can't be overridden from `.env`.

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
| `id` | string | Lowercase + hyphenated identifier. Used in container names (`api-<id>`, `mcp-<id>`) and credential env keys (`SYSTEM_<ID>_*`). |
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

To switch to a shared `ai` database:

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
| `mcp-<id>` | `ghcr.io/ibmi-agi/ixora-mcp-server` | internal | MCP server bridging IBM i via Mapepire | `full`, `mcp` |
| `api-<id>` | `ghcr.io/ibmi-agi/ixora-api` | `18000+` | FastAPI backend serving the AgentOS endpoints | all |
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
