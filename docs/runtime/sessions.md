# `ixora sessions`

A session is the conversation thread that runs of an agent, team, or workflow share: its messages, summary, state, and metadata. Pass a session ID to `agents run --session-id <id>` to continue a conversation.

```bash
ixora sessions list [--type <t>] [--component-id <id>] [--user-id <id>]
ixora sessions browse [filters]
ixora sessions get [session_id]
ixora sessions runs <session_id>
ixora sessions compactions [session_id] [--type agent|team|workflow] [--user-id <id>]
ixora sessions create --type <t> --component-id <id> [--name <name>]
ixora sessions update <session_id> [--name ...] [--state <json>] [--metadata <json>] [--summary ...]
ixora sessions delete <session_id> [--dry-run]
ixora sessions delete-all --ids <csv> --types <csv>
```

Every subcommand takes `--db-id <id>` to pick a database when the instance has more than one. Without it, the instance uses its first database.

## Who sees which sessions

- A member sees and changes only their own sessions. The instance ignores a member's `--user-id` and uses the member's own.
- An admin sees every session. `--user-id <name>` filters by owner.
- A service account works as `sa:<name>` and sees only its own sessions.
- With `IXORA_AUTH=none` (local development), every caller is the admin `local`.

A session's owner is the user ID of whoever ran it: the person's user name, or `sa:<name>` for a service account. See [`access.md`](access.md) for roles and service accounts.

---

## `list`

```bash
ixora sessions list
ixora sessions list --type agent --component-id ibmi-agent--default
ixora sessions list --user-id devuser --sort-by updated_at --sort-order desc
ixora sessions list --json session_id,session_name,session_type
```

| Flag | Default | Purpose |
|---|---|---|
| `--type <type>` | — | `agent`, `team`, or `workflow` |
| `--component-id <id>` | — | The agent, team, or workflow ID |
| `--user-id <id>` | — | Owner (admins only; see above) |
| `--limit <n>` | `20` | Results per page |
| `--page <n>` | `1` | Page number |
| `--sort-by <field>` | `created_at` (server) | Sort field, for example `created_at` or `updated_at` |
| `--sort-order <order>` | `desc` (server) | `asc` or `desc` |

Columns: `SESSION_ID`, `NAME`, `TYPE`, `CREATED_AT`. The table shows the first line of the name and a relative time (`49m ago`); `-o wide` shows both in full.

---

## `browse`

Opens a full-screen, interactive list of sessions. Select a session to see its details and runs.

```bash
ixora sessions browse
ixora sessions browse --component-id ibmi-agent--default
```

Flags: `--type`, `--component-id`, `--user-id`, `--sort-by`, `--sort-order`, and `--db-id`, as for `list`. `--limit <n>` (default `20`) sets how many rows each page fetch loads. The next page loads when you reach the last row.

- The list shows `SESSION` (first 8 characters of the ID), `AGENT/TEAM`, `USER`, `RUNS`, `UPDATED`, and `NAME`.
- The detail pane shows the session's agent or team, owner, type, times, token counts, state, and every run: status, model, duration, age, run ID, and the first line of its input and output. Member runs of a team are indented under the team run.
- The header names the instance, the signed-in user, and how many sessions are loaded.

| Key | Action |
|---|---|
| `j` / `k`, `↑` / `↓` | Move, or scroll the detail pane |
| `PgUp` / `PgDn` | Move a page |
| `Enter` | Open the selected session |
| `Esc` | Back to the list, or clear the filter |
| `/` | Filter the loaded rows by any column text |
| `w` | Wide mode: full IDs, wrapped text |
| `y` | Copy the ID (macOS clipboard; elsewhere the ID is shown) |
| `r` | Refresh |
| `q` | Quit |

`browse` needs a terminal. With piped input or output, or with `-o json`, it exits `1` with `browse needs a terminal; use 'ixora sessions list -o json'`.

---

## `get <session_id>`

```bash
ixora sessions get 9539952f-3adb-4046-8dbc-4f1c9bc0bc88
ixora sessions get 9539952f-3adb-4046-8dbc-4f1c9bc0bc88 -o json
```

The table shows `Session ID`, `Name`, `Type`, `State`, `Created At`, and `Updated At`. `Type` is `agent`, `team`, or `workflow`. `-o json` returns the full session: messages, metrics, summary, and metadata.

---

## `runs <session_id>`

Lists the runs in a session.

```bash
ixora sessions runs 9539952f-3adb-4046-8dbc-4f1c9bc0bc88
```

Columns: `RUN_ID`, `STATUS`, `CREATED_AT`. To find the trace of a run, use `ixora traces list --run-id <run_id>`.

---

## `compactions [session_id]`

Lists the times the session's context was compacted, newest first. A compaction replaces older messages with a summary so the conversation fits the model's context.

```bash
ixora sessions compactions 9539952f-3adb-4046-8dbc-4f1c9bc0bc88
```

- Columns: `ID`, `RUN_ID`, `MESSAGES` (how many messages the compaction replaced), `TOKENS_BEFORE`, `TOKENS_AFTER`, `ARCHIVED` (the replaced messages were stored), `CREATED_AT`.
- Without a session ID, it asks you to choose in a terminal.
- `RUN_ID` is empty for a manual compaction, which no run made.
- The summary text and the replaced messages are not returned.
- The list is empty when the instance's database does not store compactions (only SQLite and Postgres do).
- The instance must run agno 3.2.1 or later. An older one exits `1` with `<instance> does not list compactions: its AgentOS needs agno 3.2.1 or later.`

---

## `create`

```bash
ixora sessions create --type agent --component-id ibmi-agent--default --name 'Indexing review'
```

| Flag | Required | Purpose |
|---|---|---|
| `--type <type>` | yes | `agent`, `team`, or `workflow` |
| `--component-id <id>` | yes | The agent, team, or workflow ID |
| `--name <name>` | no | Session name |
| `--user-id <id>` | no | Owner. Used only with `IXORA_AUTH=none`; with sign-in on, the session belongs to the caller |

Prints the new session's ID, name, type, and creation time, then `Session created.`

---

## `update <session_id>`

Changes a session's name, state, metadata, or summary. Pass only the fields to change.

```bash
ixora sessions update 9539952f-3adb-4046-8dbc-4f1c9bc0bc88 --name 'Indexing review (closed)'
ixora sessions update 9539952f-3adb-4046-8dbc-4f1c9bc0bc88 --state '{"step":3,"status":"in_progress"}'
ixora sessions update 9539952f-3adb-4046-8dbc-4f1c9bc0bc88 --metadata '{"priority":"high"}'
ixora sessions update 9539952f-3adb-4046-8dbc-4f1c9bc0bc88 --summary 'Three findings; two acknowledged.'
```

| Flag | Purpose |
|---|---|
| `--name <name>` | New name |
| `--state <json>` | Session state, as a JSON object |
| `--metadata <json>` | Metadata, as a JSON object |
| `--summary <text>` | Session summary |

Invalid JSON in `--state` or `--metadata` fails before any request: `Invalid JSON for --state`, exit `1`.

---

## `delete <session_id>`

```bash
ixora sessions delete 9539952f-3adb-4046-8dbc-4f1c9bc0bc88
ixora sessions delete 9539952f-3adb-4046-8dbc-4f1c9bc0bc88 --dry-run
```

The CLI fetches the session first, so an unknown ID is an error instead of a silent success. `--dry-run` checks that the session exists and prints the plan as JSON (`{"dry_run": true, "action": "sessions.delete", "target": "<id>"}`) without deleting.

---

## `delete-all`

Deletes several sessions in one request.

```bash
ixora sessions delete-all --ids 9539952f-3adb-4046-8dbc-4f1c9bc0bc88,bd24d556-d548-417b-98fd-71c112c23436 --types agent,team
```

| Flag | Required | Purpose |
|---|---|---|
| `--ids <ids>` | yes | Comma-separated session IDs |
| `--types <types>` | yes | Comma-separated session types, one per ID |
| `--user-id <id>` | no | Delete only sessions this user owns |

The instance rejects the request when `--ids` and `--types` have different counts. A member deletes only their own sessions. There is no `--dry-run`.

---

## See also

- [`agents.md`](agents.md), [`teams.md`](teams.md), [`workflows.md`](workflows.md): pass `--session-id` to continue a session
- [`traces.md`](traces.md): the detailed record of each run
- [`learnings.md`](learnings.md) and [`memories.md`](memories.md): what agents keep across sessions
