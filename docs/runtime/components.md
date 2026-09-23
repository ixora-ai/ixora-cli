# `ixora components`

Manage components — agents, teams, and workflows — as data objects on the AgentOS server.

> Distinct from [`ixora stack packs list`](../stack/config.md#stack-packs), which inspects the packs (and their components) in the static manifest baked into the deployed image. This page covers the **runtime** component API.
>
> For agents, use [`ixora agents apply`](agents.md#init--apply--diff--the-agent-definition) with a manifest instead: an agent applied from a manifest is read-only here (the instance refuses definition edits with a 409), though restore, delete, and setting a version current stay allowed. Use the generic `components` verbs below for teams/workflows or raw config-version control.

```bash
ixora components list [--include-deleted]
ixora components get <component_id> [--include-deleted]
ixora components create --name ... --type agent|team|workflow [options]
ixora components update <component_id> [options]
ixora components delete <component_id>        # archives (soft delete)
ixora components restore <component_id>       # undoes an archive

# Nested config versioning
ixora components config list <component_id>
ixora components config create <component_id> --config '<json>'
ixora components config update <component_id> <version> --config '<json>'
ixora components config delete <component_id> <version>
```

---

## `list`

```bash
ixora components list
ixora components list --type agent
ixora components list --include-deleted
ixora components list --json component_id,name,component_type,current_version
```

| Flag | Purpose |
|---|---|
| `--type <t>` | Filter by type: `agent`, `team`, `workflow` |
| `--limit <n>` | Default `20` |
| `--page <n>` | Default `1` |
| `--include-deleted` | Also list archived components (see [`delete`](#delete-component_id)); adds a `DELETED_AT` column |

Output columns: `ID`, `NAME`, `TYPE`, `VERSION` — plus `DELETED_AT` with `--include-deleted`.

`VERSION` is the component's current configuration version (`current_version` in the payload). Archived components are omitted unless `--include-deleted` is passed; they carry a `deleted_at` timestamp in the payload.

---

## `get <component_id>`

```bash
ixora components get cmp_abc
ixora components get cmp_abc --include-deleted
ixora components get cmp_abc --json
```

| Flag | Purpose |
|---|---|
| `--include-deleted` | Also return the component if it is archived (otherwise an archived id is a `404`); adds a `Deleted` row |

Default fields: `ID`, `Name`, `Type`, `Description`, `Created` — plus `Deleted` when the component is archived.

---

## `create`

```bash
ixora components create --name "QSYS Audit Agent" --type agent \
  --description "Audits job logs and storage" \
  --config '{"model":"anthropic:claude-sonnet-4-6","tools":["db.query"]}'
```

| Flag | Required | Purpose |
|---|---|---|
| `--name <name>` | yes | Display name |
| `--type <t>` | yes | `agent`, `team`, or `workflow` |
| `--description <desc>` | no | Free-form description |
| `--config <json>` | no | Initial configuration |
| `--stage <stage>` | no | `draft` or `published` |

Invalid JSON for `--config` errors client-side.

---

## `update <component_id>`

```bash
ixora components update cmp_abc --name "QSYS Audit Agent v2"
ixora components update cmp_abc --config '{"model":"openai:gpt-4o"}'
ixora components update cmp_abc --stage published
```

| Flag | Purpose |
|---|---|
| `--name <name>` | New display name |
| `--type <t>` | Change component type |
| `--description <desc>` | Update description |
| `--config <json>` | Replace configuration |
| `--stage <stage>` | Promote to `published` (or back to `draft`) |

Only supplied flags are mutated.

---

## `delete <component_id>`

```bash
ixora components delete cmp_abc
# Success: Component cmp_abc archived (restore with `ixora components restore cmp_abc`).
```

**`delete` archives, it does not erase.** The server soft-deletes the component: the row is stamped with `deleted_at`, drops out of `list`/`get` (use `--include-deleted` to see it), and its id stays reserved — re-creating an archived id fails with a `409`. Undo with [`restore`](#restore-component_id).

With `-o json` the result is `{"component_id": "cmp_abc", "action": "archived"}`.

> [`ixora agents delete`](agents.md#create--apply--update--delete) is different: it hits the agent-builder route, which **hard-deletes** the agent (no restore).

---

## `restore <component_id>`

```bash
ixora components restore cmp_abc
# Success: Component cmp_abc restored.
```

Clears `deleted_at` so the component shows up in `list`/`get` again. Exits `1` with `API error (409): Component is not archived` when the component is live, and with a not-found error when the id is unknown.

With `-o json` the result is `{"component_id": "cmp_abc", "action": "restored"}`.

---

## Config versioning — `components config ...`

Each component has a versioned configuration history.

### `config list <component_id>`

```bash
ixora components config list cmp_abc
ixora components config list cmp_abc --json
```

Output columns: `VERSION`, `STATUS`, `CREATED_AT`.

### `config create <component_id>`

Create a new configuration version.

```bash
ixora components config create cmp_abc --config '{"model":"openai:gpt-4o"}'
```

| Flag | Required | Purpose |
|---|---|---|
| `--config <json>` | yes | Configuration as JSON |

### `config update <component_id> <version>`

Update a **draft** configuration version. Published versions are immutable.

```bash
ixora components config update cmp_abc 3 --config '{"model":"openai:gpt-4o-mini"}'
```

### `config delete <component_id> <version>`

```bash
ixora components config delete cmp_abc 2
```

---

## See also

- [`../stack/config.md`](../stack/config.md#stack-packs) — `ixora stack packs list`: discover which packs (and components) the deployed image declares
- [`registries.md`](registries.md) — versioned registry entries
- [`status.md`](status.md) — point-in-time list of agents/teams/workflows on the server
