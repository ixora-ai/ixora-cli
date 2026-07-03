# Configuration Commands

Inspect and edit ixora configuration without leaving the CLI.

```bash
ixora stack config show
ixora stack config set <key> <value>
ixora stack config edit
```

`ixora stack config` is **`.env`-only** — it views and edits `~/.ixora/.env`. Choosing which packs an instance deploys lives in a separate command group, [`ixora stack packs`](#stack-packs) (`list` / `select`). **Container changes require `ixora stack restart` to take effect.**

---

## `config show`

Pretty-prints the active config table. Groups values by category (Model, Deployment, Per-system credentials, etc.) and notes the source file for each section.

```bash
$ ixora stack config show

  Model
    IXORA_AGENT_MODEL           anthropic:claude-sonnet-4-6
    IXORA_TEAM_MODEL            anthropic:claude-haiku-4-5
    Provider                    Anthropic

  Deployment
    IXORA_PROFILE               full
    IXORA_VERSION               v0.1.2
    IXORA_DB_ISOLATION          per-system

  Systems
    default   stack
    prod      stack

  Files
    .env                ~/.ixora/.env
    ixora-systems.yaml  ~/.ixora/ixora-systems.yaml
```

Default subcommand — running `ixora stack config` is the same as `ixora stack config show`. To see which packs each instance deploys, use [`ixora stack packs list`](#stack-packs).

---

## `config set <key> <value>`

Write a key into `~/.ixora/.env`.

```bash
ixora stack config set ANTHROPIC_API_KEY 'sk-ant-xxx'
ixora stack config set IXORA_DB_ISOLATION shared
ixora stack config set SYSTEM_PROD_PASS 'new-password'
ixora stack restart
```

`set` adds the key if missing or updates it in place; quoting is preserved. After mutating runtime settings, restart the stack so the API container picks them up.

---

## `config edit`

Open the active `.env` in `$EDITOR` (falls back to `vi`).

```bash
ixora stack config edit
```

Use this for bulk changes or when you need to add custom env vars (e.g. `OPENAI_BASE_URL` for OpenAI-compatible providers).

Always `ixora stack restart` after exiting the editor.

---

## `stack packs`

Which packs an instance deploys lives in its own command group — `ixora stack config` no longer touches per-system selection. A pack bundles related agents, teams, workflows, and knowledge bases.

```bash
ixora stack packs list [system]        # list the image's packs; mark which are enabled on <system>
ixora stack packs select [system]      # choose which packs are enabled on <system>
```

A stack instance with **no** profile file deploys **every** pack (the in-image `full.yaml`), so packs added on future upgrades appear automatically. Selecting a **subset** writes `~/.ixora/profiles/<id>.yaml` as a `packs:` list; only those packs load. **Restart the instance after changing packs** (`ixora stack restart <id>`).

### `stack packs list [system]`

List every pack the deployed image declares. When an instance is resolved (an explicit `[system]`, or the sole stack instance), a marker column shows which packs are enabled on it — `●` enabled, `○` not.

```bash
ixora stack packs list                 # available packs (no instance column)
ixora stack packs list prod            # mark which packs are enabled on 'prod'
ixora stack packs list --refresh       # re-fetch the manifest from the image, ignore cache
ixora stack packs list --image ghcr.io/ibmi-agi/ixora-api:v0.1.3
```

| Flag | Effect |
|---|---|
| `--refresh` | Bypass the cached manifest and re-fetch from the image. |
| `--image <ref>` | Inspect a different image (e.g. a pre-release tag) without changing the active deployment. |

### `stack packs select [system]`

Choose which packs are enabled on an instance. With no `--packs`, it opens an interactive multi-select pre-checked from the current selection.

```bash
ixora stack packs select               # pick an instance interactively, then the pack picker
ixora stack packs select prod          # open the picker directly for 'prod'
ixora stack packs select prod --packs ibmi-core         # non-interactive subset
ixora stack packs select prod --packs all               # every pack (removes the profile)
```

| Flag | Effect |
|---|---|
| `--packs <ids>` | Non-interactive: comma-separated pack ids, or `all`. Omit for the picker. |
| `--image <ref>` | Fetch the manifest from a different image. |

Selecting a subset writes `~/.ixora/profiles/<id>.yaml`; selecting **all** removes that file (so future packs auto-appear). **Stack instances only** — external instances are configured at their AgentOS source.

---

## Keys you'll commonly set

| Key | Purpose |
|---|---|
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GOOGLE_API_KEY` | Model provider credentials |
| `IXORA_AGENT_MODEL` / `IXORA_TEAM_MODEL` | `provider:model` strings |
| `IXORA_PROFILE` | Stack shape (`full` / `mcp`) — usually set via `--profile` |
| `IXORA_VERSION` | Image tag — usually set via `stack upgrade <version>` |
| `IXORA_DB_ISOLATION` | `shared` for one big DB; unset for per-system DBs |
| `IXORA_API_PORT` / `DB_PORT` | Override default host ports (`18000` / `15432`) |
| `OLLAMA_URL` / `OLLAMA_MODEL` | Ollama endpoint and model |
| `SYSTEM_<ID>_HOST` / `_USER` / `_PASS` / `_PORT` | IBM i credentials for a stack instance |
| `SYSTEM_<ID>_AGENTOS_KEY` | External-system AgentOS API key |

`ixora stack config show` lists everything currently set; use `ixora stack config set KEY VALUE` followed by `ixora stack restart` to change any of them.

---

## See also

- [`../configuration.md`](../configuration.md) — full file format reference
- [`profiles.md`](profiles.md) — pack selection and the stack profile flags
- [`systems.md`](systems.md) — per-system config workflows
