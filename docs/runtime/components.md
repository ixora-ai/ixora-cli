# `ixora components`

Manage **stored components** (agents, teams, and workflows kept in the
instance's database) and their versioned configurations. This is AgentOS's
generic `/components` API.

- **For agents, use [`ixora agents apply`](agents.md#init--apply--diff--the-agent-definition).**
  An agent applied from a manifest is read-only here: `update`, `config create`,
  and `config update` are refused with `409 definition_managed`. `delete`,
  `restore`, and [`ixora agents rollback`](agents.md#versions-agent_id--rollback-agent_id-version)
  stay allowed.
- **Built-in agents and teams are not stored components.** They come from the
  deployed image and do not appear in `components list`. To see which packs
  the image declares, use [`ixora stack packs list`](../stack/config.md#stack-packs).

```bash
ixora components list [--type agent|team|workflow] [--include-deleted]
ixora components get [component_id] [--include-deleted]
ixora components create --name <name> --type agent|team|workflow [options]
ixora components update <component_id> [options]
ixora components delete <component_id>        # archives
ixora components restore <component_id>       # undoes an archive

ixora components config list <component_id>
ixora components config create <component_id> --config '<json>'
ixora components config update <component_id> <version> --config '<json>'
ixora components config delete <component_id> <version>
```

## Who can do what

- **Members** list and get the components they can see: their own, shared ones
  (no owner), and published ones. They can create components, and update the
  ones they own.
- **Admins** see and change every component.
- **`delete`, `restore`, and `config delete`** belong to the component's owner
  or an admin. The shipped `member` role holds `components:delete`, but a
  member can archive, restore, or delete a version of only a component they
  own. Roles are editable, so these are the defaults.

---

## `list`

```bash
ixora components list
ixora components list --type agent
ixora components list --include-deleted
ixora components list --json component_id,name,component_type,current_version
```

| Flag | Default | Purpose |
|---|---|---|
| `--type <type>` | — | Filter by type: `agent`, `team`, or `workflow`. |
| `--limit <n>` | `20` | Results per page. |
| `--page <n>` | `1` | Page number. |
| `--include-deleted` | off | Also list archived components. Adds a `DELETED_AT` column. |

```text
  ID             NAME           TYPE    VERSION
 ───────────────────────────────────────────────
  order-holds    Order Holds    agent   4
  jobs-monitor   Jobs Monitor   agent   1
```

`VERSION` is the current configuration version (`current_version` in the
payload). Archived components carry a `deleted_at` timestamp.

---

## `get <component_id>`

```bash
ixora components get order-holds
ixora components get order-holds --include-deleted
ixora components get order-holds --json
```

| Flag | Purpose |
|---|---|
| `--include-deleted` | Also return an archived component (otherwise it is a `404`). Adds a `Deleted` row. |

Fields: `ID`, `Name`, `Type`, `Description`, `Created`, and `Deleted` for an
archived component. `Created` and `Deleted` are UTC times, such as
`2025-09-04T15:33:20Z`. `--json` prints the full record, including `metadata`
and `current_version`.

---

## `create`

```bash
ixora components create --name 'Night Ops Team' --type team \
  --description 'Coordinates the overnight checks' \
  --config '{"model":"anthropic:claude-sonnet-4-6"}'
```

| Flag | Required | Purpose |
|---|---|---|
| `--name <name>` | yes | Display name. |
| `--type <type>` | yes | `agent`, `team`, or `workflow`. |
| `--description <desc>` | no | Description. |
| `--config <json>` | no | Initial configuration. |
| `--stage <stage>` | no | `draft` (the default) or `published`. |

- There is no `--id` flag. The server derives the id from `--name`. For a
  member, it appends a short suffix derived from the owner, so two people can
  use the same name.
- Invalid JSON in `--config` exits `1` before any request is sent.
- A name whose id belongs to an archived component fails. Restore it, or pick
  another name.
- A `--config` that sets `metadata.ixora` is refused (`400 metadata_reserved`):
  only `agents apply` writes it.

---

## `update <component_id>`

Change a component's name, type, or description.

```bash
ixora components update night-ops-team --name 'Overnight Ops Team'
ixora components update night-ops-team --description 'Runs the 02:00 checks'
```

| Flag | Purpose |
|---|---|
| `--name <name>` | New display name. |
| `--type <type>` | New component type. |
| `--description <desc>` | New description. |

Only the flags you pass change. `update` has no `--config` or `--stage`
(`unknown option`): to change the configuration, create a new version with
[`config create`](#config-create-component_id).

---

## `delete <component_id>`

Archive a component. The component's owner or an admin can archive it.

```bash
ixora components delete night-ops-team
# Success: Component night-ops-team archived (restore with `ixora components restore night-ops-team`).
```

**`delete` archives; it does not erase.** The server stamps the component with
`deleted_at`. It drops out of `list` and `get` (see it with
`--include-deleted`), and its id stays reserved. Undo with
[`restore`](#restore-component_id).

For an agent this is the same as [`ixora agents delete`](agents.md#delete-agent_id):
its bindings are removed, and every schedule that targets it is disabled until
you restore it and resume the schedule.

`-o json` prints `{"component_id": "<id>", "action": "archived"}`.

---

## `restore <component_id>`

Bring back an archived component. The component's owner or an admin can restore it.

```bash
ixora components restore night-ops-team
# Success: Component night-ops-team restored.
```

Clears `deleted_at`, so the component appears in `list` and `get` again.

- A live component exits `1` with `API error (409): Component is not archived`.
- An unknown id exits `1` with a not-found error.
- A restored agent has no bindings. Bind it again with `ixora agents bind`.

`-o json` prints `{"component_id": "<id>", "action": "restored"}`.

---

## Configuration versions: `components config …`

Each component keeps a history of configuration versions.

### `config list <component_id>`

```bash
ixora components config list order-holds
ixora components config list order-holds --json
```

Columns: `VERSION`, `STAGE`, `CREATED_AT` (a relative time; UTC with
`-o wide`). `--json` prints each version with its `stage`, `config`, `notes`,
and `created_at`. A version written by
`agents apply` keeps its git commit in `notes`.

### `config create <component_id>`

Create a new draft configuration version.

```bash
ixora components config create night-ops-team --config '{"model":"anthropic:claude-sonnet-4-6"}'
```

| Flag | Required | Purpose |
|---|---|---|
| `--config <json>` | yes | Configuration as JSON. |

### `config update <component_id> <version>`

Replace the configuration of a **draft** version. Published versions do not
change.

```bash
ixora components config update night-ops-team 3 --config '{"model":"anthropic:claude-opus-4-6"}'
```

### `config delete <component_id> <version>`

Delete one configuration version. The component's owner or an admin can delete it.

```bash
ixora components config delete night-ops-team 2
```

---

## See also

- [`agents.md`](agents.md): apply, version, and roll back agents from a manifest
- [`../stack/config.md`](../stack/config.md#stack-packs): `ixora stack packs list`, the packs and built-in components the image declares
- [`registries.md`](registries.md): the building blocks the instance registers (models, databases, tools)
- [`status.md`](status.md): a point-in-time list of agents, teams, and workflows
