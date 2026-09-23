# Ixora Quickstart

Deploy AI agents for IBM i in minutes. This guide walks you through installing the ixora CLI, connecting to your IBM i system, and launching the agent stack.

---

**Contents**

- [1. Prerequisites](#1-prerequisites)
- [2. Install the CLI](#2-install-the-cli)
- [3. Run `ixora stack install`](#3-run-ixora-stack-install)
- [4. Configuration files](#4-configuration-files)
- [5. Open the local UI](#5-open-the-local-ui)
- [6. Connect to the Agno Control Plane (optional)](#6-connect-to-the-agno-control-plane-optional)
- [7. Common commands](#7-common-commands)
- [8. Stack profiles (`--profile full|mcp`)](#8-stack-profiles---profile-fullmcp)
- [9. Troubleshooting](#9-troubleshooting)

---

## 1. Prerequisites

| Requirement | How to verify |
|---|---|
| **Node.js >= 22** | `node --version` |
| **Docker Desktop or Podman** | `docker compose version` or `podman compose version` |
| **Docker/Podman running** | `docker info` (must not error) |
| **IBM i with Mapepire service** | Port 8076 reachable from your workstation |
| **IBM i user profile** | Username and password with sufficient authority |
| **AI model provider API key** | Anthropic, OpenAI, Google, or Ollama (local) |

> **Ollama users:** No API key is needed. Ollama must be running and listening on all interfaces.
> macOS/Windows users can use the default `host.docker.internal` URL. Linux users should
> use their host IP (e.g., `http://172.17.0.1:11434`).

---

## 2. Install the CLI

```bash
npm install -g @ibm/ixora
```

Or run directly without a global install:

```bash
npx @ibm/ixora stack install
```

Verify the installation:

```bash
ixora --cli-version
```

---

## 3. Run `ixora stack install`

```bash
ixora stack install
```

The installer walks you through each step interactively.

### 3.1 Container runtime detection

The CLI auto-detects your container runtime. It checks for `docker compose` (v2), `podman compose`, and legacy `docker-compose` (v1) in that order. If an existing `~/.ixora/` directory is found, you are prompted to **Reconfigure** or **Cancel**.

### 3.2 Select a model provider

Choose the AI model provider that powers your agents. This sets a single
**base model**, inherited by every agent, team member, and team leader
(team-member/team-leader overrides are opt-in later via
`ixora stack models set --team-member` / `--team-leader`):

| Provider | Model | API key required |
|---|---|---|
| **Anthropic** (recommended) | Claude Sonnet 4.6 | Yes |
| **OpenAI** | GPT-4o | Yes |
| **Google** | Gemini 2.5 Pro | Yes |
| **Ollama** | llama3.1 (default) | No |
| **Custom** | You specify | You specify |

### 3.3 Enter your API key

For Anthropic, OpenAI, or Google, enter your API key (input is masked).

For **Ollama**, you are prompted for:
- Ollama URL (default: `http://host.docker.internal:11434`)
- Model name (default: `llama3.1`)

The CLI tests connectivity to Ollama before continuing.

For **Custom**, enter the `provider:model` string for the base model, plus the environment variable name for your key.

### 3.4 IBM i connection

The installer does not ask for IBM i credentials. Once the stack is running, store a sign-on on the instance:

```bash
ixora connections add --host myibmi.example.com --user MYUSER
```

The instance shows the Mapepire daemon's TLS certificate for you to trust, signs on as that user profile, and stores the password encrypted with the instance's vault key. Your first connection becomes your default: your runs of the built-in agents and of agents you apply use it, with no further setup. Bind a connection to an agent's profile slot (`ixora agents bind <agent> <connection>`) when other users or schedules run it. See [`docs/runtime/connections.md`](docs/runtime/connections.md).

### 3.5 Display name

Enter a human-readable name for this instance. Defaults to `default` (the instance id). This label appears in the UI and configuration files.

### 3.6 Choose packs

The installer opens an interactive multi-select **pack picker** — every pack the image declares, pre-checked on. Packs are bundles of agents, teams, workflows, and knowledge bases. Uncheck any you don't want.

- **Keep everything checked (default)** — the instance deploys every pack. No profile file is written, so packs added in future upgrades appear automatically.
- **Uncheck some** — the subset is written to `~/.ixora/profiles/<id>.yaml`, and only those packs load.

Start with all packs for everything, or trim the selection to just the packs you need.

> **Pack selection vs stack profile.** This prompt selects which **packs** (components) the API loads. It is separate from the **stack profile** (`--profile full|mcp`), which controls _which containers_ run. See [section 8](#8-stack-profiles---profile-fullmcp) for the stack profile. Skip the picker by passing `--packs all` or `--packs <ids>` (comma-separated pack ids) to `ixora stack install`.

### 3.7 Select an image version

The CLI fetches available release tags from the container registry. Pick a specific semver version (e.g., `v0.0.11`) or accept the default. If the registry is unreachable, it falls back to `latest`.

### 3.8 Automatic deployment

After all prompts, the CLI:

1. Writes configuration files to `~/.ixora/`
2. Pulls container images from `ghcr.io`
3. Starts services via `docker compose up -d`
4. Runs health checks (30-second timeout)

On success, you see:

```
 ixora is running!

  Stack:   full
  UI:      http://localhost:13000
  API:     http://localhost:18000
  MCP:     http://localhost:18000/mcp

  Manage with:     ixora stack ...
  Talk to AgentOS: ixora agents|teams|workflows|traces|sessions|knowledge ...
  Config dir:  ~/.ixora

 Next, add an IBM i connection:
  ixora connections add --host <host> --user <USER>
```

`Stack` is the deployment shape (`full` includes the UI; `mcp` is backend-only — see [section 8](#8-stack-profiles---profile-fullmcp)). Which packs the instance deploys is shown by `ixora stack packs list` and in the `PACKS` column of `ixora stack list`.

---

## 4. Configuration files

All configuration lives in `~/.ixora/`. The `.env` and `ixora-systems.yaml` files are the ones you edit. The compose file is auto-generated on every start.

```
~/.ixora/
  .env                    # Settings, API keys, each instance's bootstrap sign-in key (0600 permissions)
  ixora-systems.yaml      # Instance definitions
  secrets/<id>.vault.key  # Each stack instance's vault key (0600) — back it up
  docker-compose.yml      # Auto-generated — do not edit directly
  user_tools/             # Custom tool definitions (mounted into API container)
```

<details>
<summary><strong>Example: ~/.ixora/.env</strong></summary>

```env
# Model provider — the base model, inherited by every agent, team member,
# and team leader
IXORA_AGENT_MODEL='anthropic:claude-sonnet-4-6'
ANTHROPIC_API_KEY='sk-ant-api03-...'
# Optional overrides — unset means inherit IXORA_AGENT_MODEL
# IXORA_TEAM_MODEL='anthropic:claude-haiku-4-5'
# IXORA_LEADER_MODEL='anthropic:claude-sonnet-4-6'

# Deployment
# Stack shape — full (DB+API+MCP+UI) or mcp (DB+API+MCP, no UI).
# Usually set via `--profile`; persisted here.
IXORA_PROFILE='full'
IXORA_VERSION='v0.1.2'

# The instance's bootstrap sign-in key for the `admin` user (generated by
# ixora stack install / ixora stack add; the container receives only its SHA-256).
# The CLI exchanges it for short-lived access tokens; see docs/runtime/access.md.
SYSTEM_DEFAULT_AGENTOS_KEY='ixp_...'

# Database layout. Default (unset): per-system — each IBM i system gets its
# own ai_<id> database and /data volume. Set to 'shared' to put everything in
# one `ai` database instead. See "Advanced: per-system database isolation".
# IXORA_DB_ISOLATION='shared'
```

Edit with `ixora stack config edit` or `ixora stack config set KEY VALUE`. Restart after changes: `ixora stack restart`.

</details>

<details>
<summary><strong>Example: ~/.ixora/ixora-systems.yaml</strong></summary>

Single instance:

```yaml
# Ixora Systems Configuration
# Manage with: ixora stack add|remove|list
systems:
  - id: default
    name: 'myibmi.example.com'
    kind: stack
```

Multiple instances:

```yaml
systems:
  - id: default
    name: 'Development'
    kind: stack

  - id: prod
    name: 'Production'
    kind: stack
```

| Field | Type | Description |
|---|---|---|
| `id` | string | System identifier (lowercase, alphanumeric + hyphens) |
| `name` | string | Human-readable display name |
| `kind` | string | `stack` (ixora lifecycles it) or `external` (an AgentOS URL ixora only routes to) |
| `url` | string | External instances only — the AgentOS endpoint URL |

A stack instance with no profile file deploys every pack. To deploy a subset, `ixora stack packs select <id>` writes `~/.ixora/profiles/<id>.yaml` (a `packs:` list); those packs — and no others — load on that instance.

Add instances with `ixora stack add`. Each instance gets its own MCP server, API instance, and Postgres database (`ai_<id>`). Each also gets its own bootstrap sign-in key, stored as `SYSTEM_<ID>_AGENTOS_KEY` in `.env` and used by `ixora <runtime>` commands targeting that instance, and its own vault key file. IBM i connections are added per instance: `ixora --instance <id> connections add …`.

</details>

<details>
<summary><strong>Container architecture</strong></summary>

The CLI deploys these container services:

| Service | Image | Port | Role | Profiles |
|---|---|---|---|---|
| `agentos-db` | `agnohq/pgvector:18` | 15432 | PostgreSQL with pgvector for agent memory | all |
| `db-init` | `agnohq/pgvector:18` | — | One-shot: creates the extra per-system `ai_<id>` databases. Only present with 2+ instances (and not under `IXORA_DB_ISOLATION=shared`) | all (when applicable) |
| `mcp-<system-id>` | `ghcr.io/ibmi-agi/ixora-mcp-server` | internal | MCP server connecting to IBM i via Mapepire | `full`, `mcp` |
| `api-<system-id>` | `ghcr.io/ibmi-agi/ixora-api` | 18000+ | FastAPI backend serving agent endpoints | all |
| `ui` | `ghcr.io/ibmi-agi/ixora-ui` | 13000 | Next.js web interface | `full` |

For multi-instance deployments, API ports increment automatically:

```
api-default  → localhost:18000
api-prod     → localhost:18001
api-staging  → localhost:18002
```

The UI connects to the first instance (port 18000) only. Use the individual API ports for other instances.

</details>

<details>
<summary><strong>Advanced: per-system database isolation</strong></summary>

**This is the default.** Each IBM i system gets its own `ai_<id>` database (and its own `/data` volume) inside the shared `agentos-db` container — so sessions, memory, knowledge, and learnings from one system never mix with another's.

- **One instance:** `agentos-db` simply uses `ai_default` as its database — nothing extra runs.
- **Two or more systems:** a one-shot `db-init` container is added. On every `up` it idempotently creates any missing `ai_<id>` databases (one per system in `ixora-systems.yaml`, via the always-present `postgres` maintenance db) and enables pgvector in each; every `api-<id>` waits for it before starting. So adding a system later "just works" — `ixora restart` regenerates the compose and `db-init` creates the new database on the next `up`.
- System ids are lowercased and non-alphanumerics become `_` for the database name, e.g. `my-prod` → `ai_my_prod`.
- It's still one Postgres *container* — low overhead, but a shared connection budget. (Fully separate Postgres instances per instance would need a different topology; not currently supported by the CLI.)
- The curated knowledge base is ingested per database, so it's stored once per instance — redundant but harmless.

**Going back to one shared database:**

```bash
ixora stack config set IXORA_DB_ISOLATION shared
ixora stack restart        # regenerates the compose file
```

`ixora stack config` shows the active mode (`per-system` / `shared`) under **Deployment**.

**Switching modes does not move data.** Flipping to `shared` after running per-system leaves your per-system data in the `ai_<id>` databases (the shared `ai` database starts empty); flipping back to per-system is the reverse. To carry data from one layout to the other, copy it inside the DB container after the target database exists and before the apis start, e.g.:

```bash
docker compose -p ixora -f ~/.ixora/docker-compose.yml --env-file ~/.ixora/.env \
  exec -T agentos-db sh -c 'pg_dump -U "$POSTGRES_USER" -d ai_default | psql -U "$POSTGRES_USER" -d ai'
```

</details>

---

## 5. Open the local UI

Navigate to [http://localhost:13000](http://localhost:13000) in your browser.

The UI connects to the API at `http://localhost:18000` and provides:

- **Agent interaction** — chat with IBM i agents to run queries, inspect configurations, and analyze system health
- **SQL Services** — run SQL queries against Db2 for i through the SQL Services agent
- **Security assessments** — run security audits and review findings (when the security components are enabled)
- **Knowledge retrieval** — search IBM i documentation and best practices

The available features depend on which packs the instance deploys (all packs = everything; a subset = your selection).

---

## 6. Connect to the Agno Control Plane (optional)

[os.agno.com](https://os.agno.com) is a free cloud-hosted control plane provided by Agno. You can register your local ixora API endpoint with it to get a centralized dashboard for monitoring and managing your agent deployments.

**All data stays local.** The control plane connects to your local endpoint — no IBM i data or credentials leave your network.

To connect:

1. Create a free account at [os.agno.com](https://os.agno.com)
2. Add your local ixora API endpoint (`http://localhost:18000`) as a new environment
3. The control plane discovers your running agents and surfaces them in the dashboard

Consult the [Agno documentation](https://docs.agno.com) for detailed setup instructions.

---

## 7. Common commands

### Stack management

| Command | Description |
|---|---|
| `ixora stack status` | Show service status and deployed profile |
| `ixora stack logs [service]` | Tail service logs (e.g., `ixora stack logs api-default`) |
| `ixora stack stop` | Stop all services |
| `ixora stack start` | Start all services |
| `ixora stack start --profile mcp` | Start backend only — no Carbon UI (see [section 8](#8-stack-profiles---profile-fullmcp)) |
| `ixora stack restart [service]` | Restart all or a specific service |
| `ixora stack upgrade [version]` | Pull latest images and restart |
| `ixora stack config show` | Show current configuration |
| `ixora stack config set KEY VALUE` | Update a config value |
| `ixora stack config edit` | Open config in your editor |
| `ixora stack list` | List configured instances with KIND + URL columns (default marked with `*`) |
| `ixora stack add` | Add an instance: stack (provision an IBM i stack) or external (register an AgentOS URL). Flags: `--kind external --id ID --agentos-url URL [--agentos-key KEY]` |
| `ixora stack remove <id>` | Remove an instance by ID (stack or external) |
| `ixora stack default [id]` | Show / set / `--clear` the default instance used in multi-instance mode |
| `ixora stack uninstall` | Stop services and remove images |

### AgentOS runtime (talk to a running instance)

| Command | Description |
|---|---|
| `ixora status` | AgentOS server overview (resources, agents, teams, knowledge) |
| `ixora chat` | Interactive chat TUI for agents, teams, and workflows (TTY only) |
| `ixora agents list\|run <id> "msg"` | List or run an agent |
| `ixora teams list\|run <id> "msg"` | List or run a team |
| `ixora workflows list\|run <id> "msg"` | List or run a workflow |
| `ixora traces list\|get <id>` | Inspect runs |
| `ixora sessions list\|runs <id>` | Browse sessions |
| `ixora knowledge search <query>` | Query the knowledge base |
| `ixora --instance <name> <cmd>` | One-off override — wins over the configured default |
| `ixora stack default <id>` | Persistent default for when 2+ instances are running |

---

## 8. Stack profiles (`--profile full|mcp`)

The `--profile` flag controls _which containers_ start. It applies to every lifecycle command — `start`, `stop`, `restart`, `status`, `logs`, `upgrade`.

| Profile | Containers | When to use |
|---|---|---|
| `full` (default) | DB + API + MCP + Carbon UI | Local development; you want the bundled web UI on `localhost:13000` |
| `mcp` | DB + API + MCP | Backend-only — you bring your own UI, embed Ixora as a service, or run headlessly |

```bash
ixora stack start --profile full     # All containers including UI (default)
ixora stack start --profile mcp      # DB + api-<sys> + mcp-<sys> (no UI)
ixora stack status --profile mcp     # Reports on the mcp scope only
ixora stack logs --profile mcp       # Tails db/api/mcp
```

**Persistence.** The active stack profile is written to `~/.ixora/.env` as `IXORA_PROFILE`. Subsequent commands without `--profile` reuse it:

```bash
ixora stack start --profile mcp      # writes IXORA_PROFILE=mcp
ixora stack restart                  # honors the persisted profile (mcp) — regenerates the compose
ixora stack stop                     # also honors mcp scope
```

**Mixed-state safety.** Switching profiles mid-session is non-destructive. A `stop --profile mcp` while the UI is running (because you started with `--profile full`) leaves the UI alone:

```bash
ixora stack start --profile full     # all containers up, UI on :13000
ixora stack stop --profile mcp       # stops db/api/mcp; UI keeps running
ixora stack status --profile full    # shows only ui as remaining
```

**Logs guard.** Asking for a container that isn't in the active scope errors out instead of silently doing nothing:

```bash
ixora stack logs ui --profile mcp
# Error: ui is not in the active stack profile (mcp); only 'full' includes the UI. Use --profile full or omit --profile.
```

**Migration.**
- `--profile api` was renamed to `--profile mcp` — the old value still works (one-line warning) and a stored `IXORA_PROFILE=api` is treated as `mcp`.
- `--profile cli` (the old CLI-mode profile) has been **removed** — agents now always reach IBM i through the MCP server. `--profile cli` and a stored `IXORA_PROFILE=cli` are coerced to `mcp` (its closest survivor: backend-only, no UI) with a one-line warning. The `IXORA_CLI_MODE` env var no longer does anything; remove it from `~/.ixora/.env`.
- Older versions also accepted `--profile sql-services|security|knowledge` for a named *agent* profile. Named agent profiles have been removed entirely — component selection is now **pack selection** (`--packs` at install, or `ixora stack packs select`). A stale `IXORA_PROFILE=sql-services|security|knowledge` left in `.env` is coerced to the default stack profile `full` (with a one-line warning unless it already equals `full`).

---

## 9. Troubleshooting

**"Neither docker compose nor podman compose found"**
Install [Docker Desktop](https://www.docker.com/products/docker-desktop/) or [Podman](https://podman.io/). The CLI checks for `docker compose` (v2), `podman compose`, and legacy `docker-compose` (v1).

**"Docker Desktop is not running"**
Start Docker Desktop or the Podman machine. The CLI runs `docker info` to verify the daemon is available.

**Health check timeout**
Services have a 30-second startup timeout. Run `ixora stack logs api-default` to investigate. Common causes:
- Invalid or expired API key
- IBM i system unreachable from your workstation
- Port 8076 blocked by firewall

**Ollama unreachable from containers**
Linux users must use their host IP (e.g., `http://172.17.0.1:11434`), not `localhost`, because containers cannot reach the host via `localhost`. Ensure Ollama is running with `ollama serve`.

**Port conflicts**
Default host ports: 13000 (UI), 18000 (API), 15432 (PostgreSQL). They're shifted into the `1xxxx` range to avoid colliding with dev stacks that already use 3000/8000/5432. If these are in use, stop the conflicting services or override via `IXORA_API_PORT` / `DB_PORT` in `~/.ixora/.env` (the UI port is fixed in the template).

**Reconfiguring**
Run `ixora stack install` again. The CLI detects the existing `~/.ixora/` directory and offers to reconfigure.
