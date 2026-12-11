# The agent manifest: `agent.yaml` (ixora/v3)

`ixora agents apply <file|dir>` and `ixora agents diff <file|dir>` read one manifest: a file, or a folder holding `agent.yaml`. The CLI checks the top-level keys, reads each `${NAME}` secret of an inline source, then sends the manifest, the files it references (`instructions: {file}`, `tool_files`), and its git source (tag or branch, commit, dirty) to the instance, which validates, compiles, and versions it. `ixora agents init <dir> --source-type <type>` writes a starter folder.

Contents: [Every key](#every-key) · [Sources](#sources) · [Prebuilt tools](#prebuilt-tools) · [Toolkits](#toolkits) · [File systems](#file-systems) · [Skills](#skills) · [Versions](#versions) · [Who runs on which connection](#who-runs-on-which-connection) · [`options`](#options) · [Errors and their fixes](#errors-and-their-fixes)

## Every key

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/ixora-ai/ixora/main/docs/schemas/agent-manifest.v3.schema.json
apiVersion: ixora/v3                 # required
kind: Agent                          # required
id: order-review                     # required: the stable id every apply finds
name: Order Review                   # required
description: Answers questions about orders and flags orders for review
model: anthropic:claude-sonnet-4-6   # a preference: used only if the instance catalog has it
# reasoning_model: openai:o3         # optional: plans before answering; off unless the catalog has it
# followup_model: anthropic:claude-haiku-4-5   # optional: suggests follow-up prompts; off unless the catalog has it
instructions: { file: instructions.md }   # or an inline string; paths are relative to the manifest
sources:                             # the databases, keyed by source name (see Sources)
  shop: { type: postgres, connection: shop_ro }
  shop_rw: { type: postgres, connection: shop_rw, access: read_write }
tools:                               # named SQL tools, keyed by tool name (tool-yaml.md)
  order_count:
    type: postgres-sql
    source: shop
    description: Number of orders with one status.
    statement: SELECT count(*) AS orders FROM orders WHERE status = $1
    parameters:
      - { name: status, type: string, description: "Order status, such as shipped" }
tool_files: [tools/review.yaml]      # each file's `tools:` mapping joins `tools`
prebuilt:                            # ready-made tools per source (see Prebuilt tools)
  - { source: shop, toolsets: [data], confirm: [execute_sql] }
toolkits: [web]                      # external MCP servers: ixora toolkits list (see Toolkits)
skills: [{ path: ./skills/order-rules }]   # platform skills (see Skills); apply pushes a {path} first
knowledge: "User Documents"          # optional: a knowledge base by display name (ixora knowledge bases)
learning: true                       # optional: true (own namespace, reads shared too) | shared | isolated | false
# company: false                     # optional: leave the Company tools off (on by default)
# allow_override: true               # optional: a person may run a source on a connection of their own for one run
filesystem:                          # optional: files kept across runs (see File systems)
  store: { scope: agent }
# offload: true                      # optional: store large tool results (see Result offloading)
options:                             # optional: raw agno Agent fields, under agno's names
  num_history_runs: 3
  add_history_to_context: true
metadata: { team: order-desk }       # optional, free-form except the reserved key `ixora`
```

The valid top-level keys are `apiVersion, kind, id, name, description, instructions, model, reasoning_model, followup_model, sources, tools, tool_files, prebuilt, toolkits, skills, knowledge, learning, company, allow_override, filesystem, offload, options, metadata`. Keys are snake_case, and unknown keys are refused at every level with the list of valid ones. An `ixora/v2` manifest (with `profiles:`, `tools.ibmi` or `tools.toolsets`) is refused with `manifest_invalid`; rewrite it with `sources` and typed tools.

`reasoning_model` and `followup_model` name a model for one job each, in the same `provider:model-id` form as `model`. A role runs only while the instance catalog (`ixora models list`) has its model. Otherwise the role is off, and `agents diff` and `agents apply` print a warning; it never runs on another model.

Any instance serves the manifest's JSON Schema at `GET /manifests/schema`, and the `$schema` line gives editors completion. Read it with a YAML 1.2 parser: YAML 1.1 reads the `on:` key of `sql_privileges` as boolean `true`.

## Sources

A source name matches `^[a-z][a-z0-9_]{0,29}$`. A source takes one of two forms.

**Named**, `{type, connection: <name>}`, with an optional `access`. Apply resolves the name for the person who applies: their personal connection of that name, else the instance connection. `access: read_only` may narrow a `read_write` connection; `access: read_write` beside a `read_only` connection is refused with `source_access_widened`. `agents apply --connection <source>=<name>` (repeatable; `diff` takes it too) names another connection for one apply.

```yaml
sources:
  shop: { type: postgres, connection: shop_ro }
  system: { type: ibmi, connection: devuser@acmedev }
```

**Inline**, a whole connection document. A Toolbox type takes MCP Toolbox's own fields for that type (`host`, `port`, `database`, `user`, `password`, and so on) plus `access`. A `type: ibmi` source takes `host`, `port`, `user`, `password`, `fingerprint` and `options`. Write each secret as `${NAME}`: the CLI reads the value from the environment, or from a masked prompt at a terminal, and the instance's vault stores it. A value may also be `ref+keyring://<service>/<account>` or `ref+cmd://<command>`. Apply creates a connection the agent owns, which `ixora connections` shows but does not change.

```yaml
sources:
  support:
    type: mysql
    host: db.example.com
    port: 3306
    database: support
    user: support_ro
    password: ${SUPPORT_RO_PASSWORD}
```

Prefer named sources. An inline source needs the secret on every apply that changes the source, and a coding agent cannot supply it. A new inline `ibmi` source also needs its certificate pin: the `fingerprint` key, `--trust <source>=sha256:<hex>`, or `--yes` at the user's word. `source_pin_required` means none was given.

An `ibmi` source, named or inline, may declare `requires`: the authority its tools need. [ibmi.md](ibmi.md) explains it.

## Prebuilt tools

A `prebuilt` entry is a source name or a mapping. A source name alone attaches the type's default toolset on a Toolbox source (`data` where the type has one, else every tool; `ixora agents prebuilt <type>` shows `default`). On an `ibmi` source it attaches nothing, so name the toolsets: `{ source: system, toolsets: [sql, discovery] }`.

```yaml
prebuilt:
  - { source: shop, toolsets: [data, monitor], confirm: [execute_sql] }   # Toolbox: toolsets, exclude, confirm
  - { source: inventory, exclude: [execute_sql] }
  - { source: system, toolsets: [sql, discovery, performance] }            # IBM i: reserved and curated toolsets
```

- On a Toolbox source, `toolsets` picks toolsets from `ixora agents prebuilt <type>`, `exclude` leaves tools off, and `confirm` makes tools pause for approval. Put `execute_sql` under `confirm:` or `exclude:` unless the login is read-only and the user wants free-form SQL to run without a pause.
- On an `ibmi` source, `toolsets` names the reserved `sql` (`validate_and_run_sql`, free-form SQL that always pauses for approval), `discovery` (schemas, tables, columns, describe) and `cl` (`run_cl`, which always pauses), and curated toolsets from `ixora agents toolsets list`. `exclude` and `confirm` are refused: the built-in IBM i tools pause on their own. At most one `ibmi` source has a prebuilt entry.
- Give prebuilt tools to one source per type. Two sources of the same type that attach the same prebuilt tool are refused (`attached from both`), so exclude the shared tools from one of them, or attach prebuilt tools to the read-only source only.

## Toolkits

`prebuilt` and `toolkits` name different things. Prebuilt tools run on a source, through its connection. A toolkit is an external MCP server stored on the instance (`ixora toolkits list`), and its tools run on the toolkit's host, outside the instance.

Use a toolkit when the agent needs a service outside the database: the built-in `web` (web search that answers with citations), the built-in `slack` (see [Slack](#slack)), or a server a user added, such as a ticket tracker. Toolkit tools use no connection.

An entry is a toolkit's name, or a mapping that narrows it:

```yaml
toolkits:
  - web                                            # built in; takes no options
  - name: tracker
    include_tools: [search_issues, create_issue]   # only these; each must be a tool the toolkit offers
    exclude_tools: [delete_issue]                  # added to the toolkit's own exclusions
    confirm: [create_issue]                        # pause the run for approval; added to the toolkit's own
  - { name: jira, scope: instance }                # this scope only
```

A manifest can narrow a toolkit, never widen it, and never change its URL or header values. Filters take the server's tool names (`name` in `ixora toolkits test <toolkit> --json`). The agent sees each tool as `<prefix>_<tool>`, where the prefix defaults to the toolkit's name.

Which toolkit a name means, and which ones an agent may use (`ixora toolkits list --json` shows each toolkit's `scope` and `owner`):

- Each toolkit lives in a scope: `personal` (one person's), `instance` (shared; admins add it), or `builtin` (`web`, and `slack` when the instance has a Slack token). Names are unique within a scope.
- A name resolves as the person who applies: their personal toolkit, then the instance's, then the built-in one. `scope:` in an entry picks one. Apply pins the result.
- Every run sends the toolkit's header values (API keys, tokens), whoever runs the agent: a personal toolkit's owner's, an instance toolkit's own. Tell the user whose credential the agent will use.
- A member's personal toolkit may use only an `https` URL whose host resolves to public addresses. Stdio MCP servers are not supported; run one as a sidecar that serves HTTP.

When the agent needs a toolkit that does not exist yet, the user adds it and you test it:

```bash
ixora toolkits list --json
ixora toolkits add tracker https://tracker.example.com/mcp --header Authorization   # the user runs this; it prompts for the value
ixora toolkits test tracker --json     # connects as a run would; lists the tools agents get after its filters
```

`test` does not check the manifest's filters, and nothing before a run does: check each name in `include_tools` and `exclude_tools` against `test`'s list, because a name the server does not offer leaves the toolkit out of every run. Diff and apply list each toolkit with the scope it resolved to (`toolkits[]` in JSON: `{name, scope, owner, host, builtin}`); relay them to the user. In the verify run, check that the toolkit's tools ran with `ixora sessions runs <session-id> --json | jq -r '.data[].tools[]?.tool_name'`.

### Slack

`slack` exists only when the instance has a Slack token. It reads and posts as the instance's Slack bot for every agent that uses it. Its tools are `send_message`, `send_message_thread`, `list_channels`, `get_channel_history`, `upload_file`, and `download_file`. The manifest has no channel setting: name the channel in the agent's instructions, for example "Post the summary to #ops".

```yaml
toolkits:
  - name: slack
    include_tools: [send_message, list_channels]
    confirm: [send_message]        # each post waits for approval
```

## File systems

`filesystem` gives the agent files it keeps across runs. Turn it on when the agent produces working files it reads back later or hands to another agent. For facts about a person that the agent recalls without a path, use `learning`; for reference documents people upload, use `knowledge`.

```yaml
filesystem:
  company: read                # the shared Company files: none (default), read, read_write
  store:
    scope: shared              # agent: one set of files for every run; user: each user's own; shared: every agent naming it
    name: order-desk           # shared only: a lower-case letter or digit, then letters, digits, _ or -
    access: read               # read, or read_write (default)
```

- One store per agent. Give a reader `access: read` and the writer `read_write` when two agents share a store.
- A `user` store fails a run that has no user, such as a schedule with no owner. Use `agent` for scheduled work.
- A shared store's owner can make it private (`ixora filesystems private <name>`); `diff` and `apply` then refuse another owner's agent with `403 file_store_private`.
- Verify with `ixora filesystems entries --agent <id>` after a run that writes.

## Result offloading

With offloading on for a tool, a result longer than the threshold (16,000 characters by default) is stored, and the model gets a preview plus `read_result` and `search_result` to page through or search the rest. Turn it on for a tool that can return many rows, such as `execute_sql` or a report query.

```yaml
offload: { threshold_chars: 4000, ttl: 12h }   # every tool; or true; false turns it off for all
tools:
  order_count:                                 # type, source, description, statement as above
    offload: false                             # this tool opts out of the agent-level setting
```

Left out at the agent level, only the tools with `offload: true` and the prebuilt tools an entry's `offload` names are offloaded:

```yaml
prebuilt:
  - { source: shop, toolsets: [data], offload: [execute_sql] }
```

This works the same for Toolbox tools, `ibmi-sql` tools, IBM i toolset tools and the built-in IBM i tools. With offloading on for the whole agent, a prebuilt tool cannot opt out. `offload` beside `options.compress_tool_results` is refused.

## Skills

A skill's name is `name` in its SKILL.md frontmatter, else the folder name. Each skill lives in a scope: `builtin` (seeded at boot, such as `ibmi`), `instance` (admins push with `--scope instance`), or `personal` (the default for `ixora agents skills push`). A name resolves as the person who applies: their personal skill, then the instance's, then the builtin.

- A name pins the latest version of the skill it resolves to when you apply.
- `{name, scope}` resolves in that scope only; `{name, version}` pins that version.
- `owner/name` (or `{name, owner}`) pins another member's personal skill.
- `{path}` pushes the folder to your personal scope first, then pins what it pushed.

A push is refused when a line looks like a secret; the error names each file and line, never the value.

## Versions

Apply compares the new definition with the current version. When nothing differs it reports `unchanged`; otherwise it writes a version labelled `<tag or branch>@<commit>` (`, dirty` when bundle files have uncommitted changes) and classifies each change:

- `content`: instructions, statements, skills, knowledge, options.
- `surface`: tools added or removed, parameters, `confirm`, prebuilt toolsets, the source of each tool, toolkits and their filters, `company`, `filesystem`.
- `authority`: sources (their connection, scope, owner and access) and `requires`.

## Who runs on which connection

- Every caller, schedule, Routine, Task and team that runs the agent uses the connection each source resolved to at apply. The connection's login decides what each tool can do.
- A source on the applier's personal connection lends that connection to everyone who may run the agent. Diff lists it under `lends[]`; apply asks `Lend it?` at a terminal, and without one stops with `lend_confirmation_required` unless `--yes` is given. The lend is the user's decision.
- The `--connection` mapping is not stored. Apply the same mappings every time, or a later apply resolves the manifest's names again (diff shows the source as `changed`).
- `allow_override: true` lets a person run the agent with `agents run --connection <source>=<name>` on a connection of their own or an instance connection of the same type, for one foreground run. The run never gets wider access than the source was applied with. Background runs, schedules and service accounts cannot override.
- `runtime.runnable` in `ixora agents get <id> --json` is `false` when a source's connection is gone (`source_connection_gone`) or its owner is disabled (`connection_owner_disabled`). Apply again with a connection that exists.

## `options`

`options` passes through to the agno `Agent` under agno's own field names, so agno's documentation is the reference. Set only the keys you need. `ixora agents inspect <id>` shows every setting the applied agent runs with and agno's default for each; `--changed` lists only the ones that differ.

| Concern | Keys |
|---|---|
| History | `num_history_runs`, `add_history_to_context` |
| Chat history tools | `read_chat_history` (reads the earlier turns of the current session), `search_chat_history` (finds literal text in them); `search_past_sessions` reads the person's other sessions |
| Session state | `session_state` (an object), `add_session_state_to_context`, `enable_agentic_state` |
| Memory (legacy) | `enable_agentic_memory` or `update_memory_on_run`, not both, and neither with top-level `learning` |
| Output | `markdown`, `cache_session` |

`compaction` is accepted and stored, but has no effect: agno 3.3 does not restore it when it loads a stored agent.

`options` refuses `tools`, `dependencies`, and `db` (the compiler sets them), every key that has a top-level field of its own (`name`, `description`, `model`, `instructions`, `knowledge`, `learning`, `metadata`), `learning_name` and `enable_learning` (use top-level `learning`), and `filesystem`, `offload_tool_results`, and `save_response_to_file` (no stored agent can set them under agno's names; use the top-level `filesystem` key). It is an error that names the key, not a silent strip. In `metadata`, the key `ixora` is reserved: the instance stamps each version there.

## Errors and their fixes

| Error | Fix |
|---|---|
| Missing `apiVersion`, `kind`, `id`, or `name`, or an unknown key | Refused by the CLI before anything is sent. Fix the key. |
| A reference that leaves the manifest's folder (`..`, an absolute path) | Refused by the CLI. Move the file into the folder. |
| `tools.<name>: source must name a declared source` | Every tool, in the manifest or a tool file, names one key of `sources`. |
| `a postgres-sql tool cannot run on …` | The tool's `type` must match its source's type (tool-yaml.md). |
| `security.readOnly is gone` | Remove `security:`; a tool that changes data sets `confirm: true`. |
| `source_connection_not_found` | No connection of that name for you or the instance. Map it with `--connection <source>=<name>`, or have the user add it. |
| `source_type_mismatch` | The connection is another type than the source. Pick a connection of the source's type. |
| `source_access_widened` | Drop `access: read_write`, or use a read-write connection. |
| `remap_unknown_source` | `--connection` names a source the manifest does not declare. |
| `lend_confirmation_required` | Show the user the diff's lend line; apply with `--yes` on their word, or map the source to an instance connection. |
| `secret_missing` | An inline source's `${NAME}` has no value. The user exports it or answers the prompt. |
| `source_pin_required` | A new inline ibmi source has no certificate pin. See [ibmi.md](ibmi.md). |
| `sqlite_admin_only` | Only an admin applies a SQLite source. |
| `source_admin_only` | Only an admin applies a source type that signs in as the instance's cloud identity, such as `bigquery`, or a `redis` or `valkey` source with `useGCPIAM` set to anything but `false`. |
| `source_host_refused` | A member's inline source points at a local address or the instance's own services. Use another host, or an admin's connection. |
| `toolbox_rejected` | Toolbox refused the source document, could not reach the database, or the login was refused. The message names the field or the error. |
| `prebuilt[…]: exclude and confirm are for Toolbox sources` | Remove them from the ibmi entry. |
| `prebuilt: … are both ibmi sources` | Give only one ibmi source a prebuilt entry. |
| `skills: unknown skill …` | Push it with `ixora agents skills push <dir>`, or reference it as `{path}`. |
| `toolkits: unknown toolkit …` | Use a name from `ixora toolkits list`, or have the user add it with `ixora toolkits add`. |
| `toolkits: '<name>' does not offer '<tool>'` | Name only tools the toolkit allows: `ixora toolkits get <name>`. |
| `toolkits: 'web' is built in and takes no options.` | List `web` by name alone. |
| `knowledge: unknown knowledge base …` | Use a display name from `ixora knowledge bases`. |
| `agent_id_taken` or `agent_archived` | Pick another id. An archived agent's owner or an admin can restore it with `ixora components restore <id>`, then apply. |
| `not_agent_owner` | Only the agent's owner or an admin can apply to it. |
| A `model` missing from the instance catalog | A warning only: the instance default runs unless `ixora agents set-model` overrides it, or an admin adds it with `ixora models add`. |
