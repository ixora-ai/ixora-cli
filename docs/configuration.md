# Configuration

The CLI keeps its state in `~/.ixora/`, a directory only you can read (mode `0700`; the CLI tightens an older, wider one on its next run). Files that hold secrets are written whole, with mode `0600` from the first byte. You change it through commands; two files are safe to read and edit by hand, `.env` and `ixora-systems.yaml`.

```text
~/.ixora/
  .env                     # settings and each instance's credential (mode 0600)
  ixora-systems.yaml       # the instances the CLI knows (mode 0600)
  config.yaml              # CLI feature flags, written by `ixora features`
  docker-compose.yml       # generated on every start; do not edit
  api.env                  # generated from .env on every start; do not edit
  secrets/<id>.vault.key   # each stack instance's vault key; back it up
  profiles/<id>.yaml       # an instance's pack subset (only when one is chosen)
  user_tools/              # custom tool definitions, mounted into each API container
  manifest.cache.json      # cached pack manifest from the image
  cache/jwt/               # cached access tokens (mode 0600)
```

`ixora stack config show` prints the settings in `.env`. [`stack/config.md`](stack/config.md) covers `config show`, `set`, and `edit`.

IBM i connections, users, and instance secrets are not here. They live in each instance's database: see [`runtime/connections.md`](runtime/connections.md), [`runtime/access.md`](runtime/access.md), and [`runtime/secrets.md`](runtime/secrets.md).

---

## `~/.ixora/.env`

`KEY='value'` lines. `ixora stack install` creates the file. Change it with `ixora stack config set KEY VALUE` or `ixora stack config edit`, then run `ixora stack restart`.

```env
# Deployment
IXORA_PROFILE='full'
IXORA_VERSION='v1.2.0'
IXORA_RUNTIME='docker'
DB_PASS='…'
SYSTEM_DEFAULT_AGENTOS_KEY='ixp_…'
```

### Keys

| Key | Meaning | Written by |
|---|---|---|
| `OLLAMA_HOST` | The Ollama URL, for models `ollama:<id>` | `stack install` (Ollama) |
| `IXORA_AGENT_MODEL` | The environment default model (`provider:model-id`). A default set with `ixora models default` wins over it | you |
| `IXORA_TEAM_MODEL`, `IXORA_LEADER_MODEL` | Pin team members' and team leaders' model; unset means the default model | you |
| `IXORA_MODELS` | Extra environment catalog entries, comma-separated | you |
| `IXORA_ENDPOINTS`, `IXORA_EP_<NAME>_API_KEY` | OpenAI-compatible servers as environment providers (JSON) and each one's key | you |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY` | Built-in providers as environment providers | you |
| `IXORA_PROFILE` | Stack shape: `full` or `headless` | `--profile` |
| `IXORA_VERSION`, `IXORA_PREVIOUS_VERSION` | Image tag, and the tag before the last upgrade | `stack install`, `stack upgrade` |
| `IXORA_RUNTIME` | The container engine: `docker` or `podman` | `stack install`, `start`, `restart`, `upgrade` |
| `IXORA_API_PORT` | First stack instance's API port (default `18000`); later instances count up from it | you |
| `DB_PORT` | Postgres host port, on `127.0.0.1` only (default `15432`) | you |
| `IXORA_PUBLISH_ADDRESS` | Host address the API and UI ports are published on (default `127.0.0.1`). `0.0.0.0` opens them to other machines: put a TLS proxy in front, since the CLI sends credentials over plain `http://` only to this machine | you |
| `DB_PASS` | Postgres password. A new install generates a random one; the stack does not start without one ([default password](troubleshooting.md#the-database-uses-the-default-password)) | `stack install` |
| `IXORA_DB_ISOLATION` | `shared` for one database; unset for one per instance | you |
| `IXORA_DB_IMAGE` | Postgres image (default `docker.io/agnohq/pgvector:18`) | you |
| `SYSTEM_<ID>_AGENTOS_KEY` | The credential the CLI uses for instance `<id>` | see below |
| `IXORA_DEFAULT_INSTANCE` | The default target | `instances default` |
| `GHCR_TOKEN`, `GHCR_TOKEN_EXPIRES` | Registry token for the private images | `stack register` |

Any other key you set reaches the API containers too (next section).

`stack install` writes no provider key or model setting: it stores the provider and sets the default model through the instance's API, and [`ixora models`](runtime/models.md) changes them with no restart. The model keys above are for an operator who pins them in the environment; they apply at restart, and an environment provider wins over a stored one of the same name ([environment providers](runtime/models.md#environment-providers)).

### Instance credentials

Each instance has one `.env` key, `SYSTEM_<ID>_AGENTOS_KEY`. `<ID>` is the instance ID in upper case with `-` changed to `_`. The CLI stores the credential itself in the OS keyring, so the `.env` line holds a [secret reference](#secret-references). On a machine without a usable keyring, the value is in `.env` as plaintext, and the command that stored it says so.

```env
# Stack instance: the bootstrap sign-in key for `admin`, generated on its first start
SYSTEM_DEFAULT_AGENTOS_KEY='ref+keyring://SYSTEM_DEFAULT_AGENTOS_KEY'

# External instance: the sign-in key from `ixora login` or `ixora instances add`
SYSTEM_PROD_AGENTOS_KEY='ref+keyring://SYSTEM_PROD_AGENTOS_KEY'

# No keyring: a service-account token stored with `ixora instances add --agentos-key`
SYSTEM_CI_AGENTOS_KEY='agno_pat_…'
```

The CLI exchanges a sign-in key for short-lived access tokens and caches them in `~/.ixora/cache/jwt/` ([`runtime/access.md`](runtime/access.md#credentials)). `ixora logout`, `ixora instances remove <id>`, and `ixora stack remove <id>` delete the key, and its keyring entry.

A stack instance's container never sees its sign-in key, only the key's SHA-256. The stack's vault key file (`secrets/<id>.vault.key`) encrypts the IBM i passwords stored with `ixora connections add` and the values stored with `ixora secrets set`. See [`stack/install.md`](stack/install.md#auth-and-the-vault-key).

### Secret references

A value can be a reference such as `ref+keyring://<KEY>`: the CLI reads the value from the OS keyring at start time, so it never rests on disk. See [`stack/secrets.md`](stack/secrets.md).

### How settings reach the containers

On every start and restart, the CLI regenerates `~/.ixora/api.env` from `.env`. Each `api-<id>` container loads it (`env_file:`). Every key passes through, including keys the CLI does not know, except:

- `SYSTEM_<ID>_*` keys (the credentials).
- Keys only the CLI uses: `IXORA_VERSION`, `IXORA_PREVIOUS_VERSION`, `IXORA_PROFILE`, `IXORA_API_PORT`, `IXORA_PUBLISH_ADDRESS`, `IXORA_DB_ISOLATION`, `IXORA_DB_IMAGE`, `IXORA_DEFAULT_INSTANCE`, `IXORA_DEFAULT_SYSTEM`, `IXORA_RUNTIME`, `GHCR_TOKEN`, `GHCR_TOKEN_EXPIRES`.
- Secret references. The CLI resolves them and passes the values through the compose environment instead.

The generated compose file sets some variables itself, and those win over `api.env`: the database connection, `IXORA_SYSTEM_ID`, `IXORA_SYSTEM_NAME`, the pack configuration, `IXORA_AUTH=token`, `IXORA_ADMIN_TOKEN_SHA256`, and `IXORA_VAULT_KEY_FILE`. `ixora stack config set` cannot change them; a local stack always runs with token auth.

The compose file also sets `IXORA_SCHEDULER` from `.env`, default `true`, so schedules fire on a local stack. `ixora stack config set IXORA_SCHEDULER false` turns them off.

A provider key in `.env` is in the container's environment, so it takes precedence over an instance secret of the same name (`ixora secrets set`).

---

## `~/.ixora/ixora-systems.yaml`

The instances the CLI knows. `ixora instances` lists them. `ixora stack install`, `ixora stack add`, `ixora instances add`, and `ixora workspace create` add entries; `ixora instances remove` removes them.

```yaml
# Ixora Systems Configuration
systems:
  - id: default
    name: 'Development'
    kind: stack
  - id: prod
    name: 'Production'
    kind: external
    url: 'https://ixora-api.example.com'
```

| Field | Meaning |
|---|---|
| `id` | Lowercase letters, digits, and hyphens. Names the container (`api-<id>`), the database (`ai_<id>`), and the credential key (`SYSTEM_<ID>_AGENTOS_KEY`). |
| `name` | Display name. |
| `kind` | `stack`, `external`, or `workspace`. The older value `managed` reads as `stack`. |
| `url` | `external` only: the AgentOS URL. |
| `workspace`, `port` | `workspace` only: the workspace folder, and the container port when it is not `8000`. |

Packs are not in this file. An instance with no `~/.ixora/profiles/<id>.yaml` loads every pack; `ixora stack packs select <id>` writes that file ([`stack/config.md`](stack/config.md#stack-packs)).

---

## Per-system database isolation (default)

Each stack instance gets its own Postgres database, `ai_<id>`, and its own `/data` volume, inside the shared `agentos-db` container. Sessions, memories, knowledge, learnings, connections, and instance secrets stay separate.

- One instance uses `ai_<id>` only.
- With two or more, a one-shot `db-init` container creates each missing database and enables `pgvector`. A new instance's database appears on the next `ixora stack restart`.
- The database name lowercases the ID and changes other characters to `_`: `my-prod` becomes `ai_my_prod`.

To put every instance in one database, `ai`:

```bash
ixora stack config set IXORA_DB_ISOLATION shared
ixora stack restart
```

In shared mode every instance mounts one vault key, `~/.ixora/secrets/shared.vault.key`, because they share the stored passwords.

Switching modes does not move data. To copy an instance's data into the shared database:

1. Copy its vault key so the stored passwords still decrypt: `cp ~/.ixora/secrets/default.vault.key ~/.ixora/secrets/shared.vault.key`. The API refuses to start when the key file lacks a key its stored secrets were sealed with.
2. Copy the database:

   ```bash
   docker compose -p ixora -f ~/.ixora/docker-compose.yml --env-file ~/.ixora/.env \
     exec -T agentos-db sh -c 'pg_dump -U "$POSTGRES_USER" -d ai_default | psql -U "$POSTGRES_USER" -d ai'
   ```

3. Set `IXORA_DB_ISOLATION=shared` and restart.

---

## Container architecture

| Service | Image | Host port | Role | Profile |
|---|---|---|---|---|
| `agentos-db` | `docker.io/agnohq/pgvector:18` | `127.0.0.1:15432` (`DB_PORT`) | Postgres with pgvector | all |
| `db-init` | same as `agentos-db` | none | Creates per-instance databases; only with 2+ instances | all |
| `api-<id>` | `ghcr.io/ibmi-agi/ixora-api` | `127.0.0.1:18000` and up (`IXORA_API_PORT`, `IXORA_PUBLISH_ADDRESS`) | AgentOS API; reaches its IBM i directly over Mapepire (port `8076`) | all |
| `ui` | `ghcr.io/ibmi-agi/ixora-ui` | `127.0.0.1:13000` (`IXORA_PUBLISH_ADDRESS`) | Web UI | `full` |

Stack instances take consecutive API ports:

```text
api-default → localhost:18000
api-prod    → localhost:18001
api-staging → localhost:18002
```

The web UI signs in to any instance: `ixora ui -i <id>`.

---

## Running a second, isolated stack

Every container, network, and volume name starts with the compose project name, `ixora` by default (`ixora-api-default-1`, `ixora_pgdata`). The `IXORA_COMPOSE_PROJECT` environment variable changes it. The CLI reads it from your shell, not from `.env`, and never passes it to the containers.

To run a throwaway stack next to your real one, for verification or CI:

1. Stop the real stack to free the default ports: `ixora stack stop`.
2. In a new shell, give the throwaway stack its own config directory and project name, then install it:

   ```bash
   export HOME=/path/to/scratch-home          # a separate ~/.ixora
   export IXORA_COMPOSE_PROJECT=ixora-test    # separate containers and volumes
   ixora stack install
   ```

3. In the same shell, move it off the default ports. The UI port is fixed at `13000`, so run it headless:

   ```bash
   ixora stack stop
   ixora stack config set IXORA_API_PORT 28000
   ixora stack config set DB_PORT 25432
   ixora stack start --profile headless
   ```

4. Start the real stack again from a shell without the two exports.

Changing the project name of an existing stack does not move its containers or data; the CLI addresses a different set.

---

## See also

- [`stack/config.md`](stack/config.md): `stack config` and `stack packs`
- [`stack/systems.md`](stack/systems.md): add and target instances
- [`stack/profiles.md`](stack/profiles.md): the `full` and `headless` stack shapes
- [`troubleshooting.md`](troubleshooting.md): install and start problems
