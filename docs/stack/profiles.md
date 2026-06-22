# Profiles & Deployment Shapes

ixora has **two unrelated** notions of "profile":

| | What it controls | Set by |
|---|---|---|
| **Stack profile** (`--profile`) | Which *containers* run on your machine | `--profile full\|mcp` |
| **Deployment mode** (`--mode`) | Which *components* the API loads inside its container | Install prompt; per-system `mode:` in `ixora-systems.yaml`, picks in `profiles/<id>.yaml` |

This page covers both.

---

## Stack profile — `--profile full | mcp`

| Profile | Containers | When to use |
|---|---|---|
| `full` (default) | DB + API + MCP + Carbon UI | Local development, you want the bundled UI on `:13000` |
| `mcp` | DB + API + MCP | Headless backend — bring your own UI, or embed |

`--profile` applies to every lifecycle command: `start`, `stop`, `restart`, `status`, `logs`, `upgrade`.

```bash
ixora stack start --profile full     # all containers including UI (default)
ixora stack start --profile mcp      # DB + api-<sys> + mcp-<sys>, no UI
ixora stack status --profile mcp     # report on the mcp scope only
ixora stack logs --profile mcp       # tail db/api/mcp
```

### Persistence

The active profile is written to `~/.ixora/.env` as `IXORA_PROFILE`. Subsequent commands without `--profile` reuse it:

```bash
ixora stack start --profile mcp      # writes IXORA_PROFILE=mcp
ixora stack restart                  # honors the persisted profile (mcp)
ixora stack stop                     # also honors mcp scope
```

Switching profiles is non-destructive. Profile narrowing (e.g. `stop --profile mcp` while running `full`) only touches containers in that scope:

```bash
ixora stack start --profile full     # all containers up, UI on :13000
ixora stack stop --profile mcp       # stops db/api/mcp; UI keeps running
ixora stack status --profile full    # only ui shown as remaining
```

### Guard rail

Asking for a container that isn't part of the active profile errors out instead of silently no-op'ing:

```
$ ixora stack logs ui --profile mcp
Error: ui is not in the active stack profile (mcp); only 'full' includes the UI.
```

### Migration notes

- `--profile api` was renamed to `--profile mcp`. The old name still works (with a one-line warning), and `IXORA_PROFILE=api` is treated as `mcp`.
- `--profile cli` (the old CLI-mode profile) has been **removed** — agents now always reach IBM i through the MCP server. `--profile cli` and a stored `IXORA_PROFILE=cli` are coerced to `mcp` (its closest survivor: backend-only, no UI) with a one-line warning. The `IXORA_CLI_MODE` env var no longer does anything; remove it from `~/.ixora/.env`.
- Older versions used `--profile sql-services|security|knowledge` for a named **agent** profile. Named agent profiles are gone — component selection is now the `--mode full|custom` deployment mode (install-only). A stale `IXORA_PROFILE=sql-services|security|knowledge` in `.env` is coerced to the default stack profile `full` (one-line warning unless it already equals `full`).

---

## Deployment mode (per system)

Selected during `ixora stack install` (or `ixora stack system add` for additional systems). Persisted per-system as `mode:` in `~/.ixora/ixora-systems.yaml`:

```yaml
systems:
  - id: default
    name: 'Development'
    kind: managed
    mode: full           # ← deployment mode (full | custom)
```

| Deployment mode | What's enabled |
|---|---|
| `full` | Every agent / team / workflow / knowledge base the image declares |
| `custom` | Exactly the components you picked in the installer's multi-select, stored in `~/.ixora/profiles/<id>.yaml` |

### Switching a system's deployment mode

Use the config commands — `mode:` is managed by the CLI and the custom picks live in a separate `profiles/<id>.yaml`, so hand-editing `ixora-systems.yaml` alone is not enough. To pick individual components, switch the system to **custom** mode:

```bash
ixora stack config edit <system_id>       # opens the Full / Custom picker
ixora stack agents <system_id>            # focused picker (skips Full/Custom prompt)
```

Custom mode writes `~/.ixora/profiles/<id>.yaml` listing exactly which agents/teams/workflows to enable on that system. See [`config.md`](config.md) for details.

To revert a system to Full (and back up the custom profile to `<id>.yaml.bak`):

```bash
ixora stack config reset <system_id>
```

---

## Per-system database isolation

Default = **per-system**: each IBM i system gets its own `ai_<id>` Postgres database inside the shared `agentos-db` container. Sessions, memories, knowledge, and learnings stay isolated.

| Setting | Behavior |
|---|---|
| (unset / `per-system`) | Each system → its own `ai_<id>` database and `/data` volume. With 2+ systems, a `db-init` container provisions missing DBs. |
| `IXORA_DB_ISOLATION=shared` | One `ai` database holds everything. Useful for shared analytics. |

```bash
ixora stack config set IXORA_DB_ISOLATION shared
ixora stack restart                         # regenerates the compose
ixora stack config show                     # shows mode under Deployment
```

Switching modes does not move data. Migration steps live in [`../configuration.md#per-system-database-isolation-default`](../configuration.md).

---

## Putting it together — common combinations

```bash
# Local dev with the UI (default)
ixora stack start --profile full

# Headless service: API + MCP, no UI
ixora stack start --profile mcp
```

---

## See also

- [`lifecycle.md`](lifecycle.md) — start/stop/restart with `--profile`
- [`config.md`](config.md) — Full vs Custom per system
- [`../configuration.md`](../configuration.md) — every env var, including `IXORA_DB_ISOLATION`
