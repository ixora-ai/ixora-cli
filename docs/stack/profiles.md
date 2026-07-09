# Profiles & Deployment Shapes

ixora has **two unrelated** knobs for what an instance deploys:

| | What it controls | Set by |
|---|---|---|
| **Stack profile** (`--profile`) | Which *containers* run on your machine | `--profile full\|mcp` |
| **Pack selection** (`--packs`) | Which *packs* (bundles of agents/teams/workflows/knowledge) the API loads | Install pack picker; `--packs` at install; `ixora stack packs select`; subset stored in `profiles/<id>.yaml` |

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
- Older versions used `--profile sql-services|security|knowledge` for a named **agent** profile. Named agent profiles are gone — component selection is now **pack selection** (`--packs` at install, or `ixora stack packs select`). A stale `IXORA_PROFILE=sql-services|security|knowledge` in `.env` is coerced to the default stack profile `full` (one-line warning unless it already equals `full`).

---

## Pack selection (per instance)

Chosen during `ixora stack install` (or `ixora stack add` for additional instances) via a multi-select pack picker. The `ixora-systems.yaml` entry carries **no** pack field:

```yaml
systems:
  - id: default
    name: 'Development'
    kind: stack
```

| Selection | What's enabled |
|---|---|
| All packs (no profile file) | Every pack the image declares — and any packs added on future upgrades appear automatically |
| A subset | Exactly the packs you kept checked, stored in `~/.ixora/profiles/<id>.yaml` as a `packs:` list |

### Changing an instance's packs

Use the `stack packs` command group — the subset lives in `profiles/<id>.yaml`, managed by the CLI:

```bash
ixora stack packs list <instance_id>        # list packs; mark which are enabled
ixora stack packs select <instance_id>      # open the pack picker (or --packs a,b / --packs all)
```

Selecting a subset writes `~/.ixora/profiles/<id>.yaml` listing exactly which packs to enable on that instance. See [`config.md`](config.md#stack-packs) for details.

To deploy every pack again (and remove the profile file):

```bash
ixora stack packs select <instance_id> --packs all
```

### Packs on upgrade

`ixora stack upgrade` reconciles every instance with the new image and prints a pack changelog (see [`lifecycle.md`](lifecycle.md#pack-changes)):

- **Contents changed / pack removed** — applied automatically; the image is authoritative, so a pack can't stay at an older shape on a newer image.
- **New pack** — an instance on all-packs picks it up automatically. An instance with a subset profile keeps its explicit selection; `upgrade` offers to enable each new pack when run interactively (with a single subset instance), otherwise enable it with `ixora stack packs select`.

---

## Per-system database isolation

Default = **per-system**: each IBM i system gets its own `ai_<id>` Postgres database inside the shared `agentos-db` container. Sessions, memories, knowledge, and learnings stay isolated.

| Setting | Behavior |
|---|---|
| (unset / `per-system`) | Each system → its own `ai_<id>` database and `/data` volume. With 2+ instances, a `db-init` container provisions missing DBs. |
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
- [`config.md`](config.md) — `stack packs` and per-system pack selection
- [`../configuration.md`](../configuration.md) — every env var, including `IXORA_DB_ISOLATION`
