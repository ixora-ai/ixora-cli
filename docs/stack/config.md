# Configuration Commands

Inspect and edit ixora configuration without leaving the CLI.

```bash
ixora stack config show
ixora stack config set <key> <value>
ixora stack config edit
```

`ixora stack config` is **`.env`-only** — it views and edits `~/.ixora/.env`. Choosing which packs an instance deploys lives in a separate command group, [`ixora stack packs`](#stack-packs) (`list` / `select`); per-instance IBM i JDBC connection options live in [`ixora stack connection`](#stack-connection). **Container changes require `ixora stack restart` to take effect.**

---

## `config show`

Pretty-prints the active config. Groups values by category (Model, Instances, Deployment) and shows the active `.env` path in the header.

```bash
$ ixora stack config show

  Configuration  ~/.ixora/.env

  Model
    IXORA_AGENT_MODEL      anthropic:claude-sonnet-4-6
    IXORA_TEAM_MODEL       (inherits IXORA_AGENT_MODEL)
    IXORA_LEADER_MODEL     (inherits IXORA_AGENT_MODEL)
    ANTHROPIC_API_KEY      sk-a…xxxx

  Instances
    default  Dev system
      kind      stack
      host      pub400.com
      user      MYUSER
      password  ••••…
      port      8076
      access    read call  (read-only)

  Deployment
    IXORA_PROFILE        full  # stack shape (full|headless)
    IXORA_VERSION        v0.1.2
    IXORA_API_PORT       18000
    IXORA_DB_ISOLATION   per-system  # each instance gets its own Postgres database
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

**Any key you set reaches every API container** — the generated `~/.ixora/api.env` passes the whole `.env` through (minus `SYSTEM_<ID>_*` credentials, which stay per-instance), so new backend settings need no CLI update. See [How settings reach the containers](../configuration.md#how-settings-reach-the-containers).

With `--secret`, the value is stored in the OS keyring and `.env` gets only a
`ref+keyring://<KEY>` reference — the value never rests on disk:

```bash
ixora stack config set MY_SERVICE_TOKEN 'tok-123' --secret
```

This is an explicit opt-in for any key. IBM i credentials don't need it —
`ixora stack install` / `ixora stack add` store them in the keyring
automatically when one is available. See [`secrets.md`](secrets.md).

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
ixora stack packs list [instance]        # list the image's packs; mark which are enabled on <instance>
ixora stack packs select [instance]      # choose which packs are enabled on <instance>
```

A stack instance with **no** profile file deploys **every** pack (the in-image `full.yaml`), so packs added on future upgrades appear automatically. Selecting a **subset** writes `~/.ixora/profiles/<id>.yaml` as a `packs:` list; only those packs load. **Restart the instance after changing packs** (`ixora stack restart <id>`).

### `stack packs list [instance]`

List every pack the deployed image declares. When an instance is resolved (an explicit `[instance]`, or the sole stack instance), a marker column shows which packs are enabled on it — `●` enabled, `○` not.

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

### `stack packs select [instance]`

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

## `stack connection`

Per-instance IBM i **JDBC connection options** — the library list, naming
convention, date format, and the read-only `access` level. These are passed to
the instance's API as `DB2i_JDBC_OPTIONS` and applied to every IBM i job it
opens at the JDBC/driver level, so they hold for every SQL an agent runs.

```bash
ixora stack connection show [instance]               # options for one instance, or all
ixora stack connection set <instance> <key> <value>  # set one option
ixora stack connection unset <instance> <key>        # remove one option
```

Options are stored per instance as `SYSTEM_<ID>_JDBC_OPTIONS` in `~/.ixora/.env`
(a `;`-separated `key=value` string) and injected into that instance's API
container. **Restart the instance after changing them** (`ixora stack restart <id>`).

### Read-only by default

Connections default to **`access=read call`** — SELECT and stored-procedure
`CALL` only, no direct `INSERT`/`UPDATE`/`DELETE`. This is the safe default and
is enforced by the driver, not by prompting.

- **Sticky** — setting any other option (e.g. `naming`) keeps `access` intact;
  it never silently re-enables writes.
- **Fallback** — an instance you've never configured is still read-only (the
  generated compose supplies `access=read call`).
- Enabling writes is explicit: `ixora stack connection set <id> access all`
  prints a warning before it takes effect. Revert with
  `ixora stack connection unset <id> access`.

`access` values: `read only` (SELECT only), `read call` (SELECT + CALL —
default), `all` (read/write).

```bash
ixora stack connection set prod libraries "MYLIB,QGPL"   # library list
ixora stack connection set prod naming system            # system vs sql naming
ixora stack connection set prod "date format" iso        # quote keys with spaces
ixora stack connection show prod
```

Any option the IBM i JDBC driver (Mapepire) accepts is forwarded as-is; only
`libraries` is treated as a comma-separated list. **Stack instances only.**

The effective `access` level for each instance also appears under
`ixora stack config show`.

---

## Keys you'll commonly set

| Key | Purpose |
|---|---|
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GOOGLE_API_KEY` | Model provider credentials |
| `IXORA_AGENT_MODEL` / `IXORA_TEAM_MODEL` / `IXORA_LEADER_MODEL` | `provider:model` strings — base model, and optional team-member / team-leader overrides |
| `IXORA_PROFILE` | Stack shape (`full` / `headless`) — usually set via `--profile` |
| `IXORA_VERSION` | Image tag — usually set via `stack upgrade <version>` |
| `IXORA_DB_ISOLATION` | `shared` for one big DB; unset for per-system DBs |
| `IXORA_API_PORT` / `DB_PORT` | Override default host ports (`18000` / `15432`) |
| `OLLAMA_HOST` | Ollama endpoint (model is set via the `ollama:<model>` string in `IXORA_AGENT_MODEL`/`IXORA_TEAM_MODEL`/`IXORA_LEADER_MODEL`) |
| `SYSTEM_<ID>_HOST` / `_USER` / `_PASS` / `_PORT` | IBM i credentials for a stack instance |
| `SYSTEM_<ID>_AGENTOS_KEY` | External-system AgentOS API key |
| `SYSTEM_<ID>_JDBC_OPTIONS` | Per-instance JDBC options (read-only `access`, `libraries`, `naming`, …) — set via [`ixora stack connection`](#stack-connection), not by hand |

`ixora stack config show` lists everything currently set; use `ixora stack config set KEY VALUE` followed by `ixora stack restart` to change any of them.

---

## See also

- [`../configuration.md`](../configuration.md) — full file format reference
- [`profiles.md`](profiles.md) — pack selection and the stack profile flags
- [`systems.md`](systems.md) — per-system config workflows
