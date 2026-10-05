# `ixora traces`

A trace is the recorded execution of one run: its status, duration, input and output, and the tree of spans (model calls and tool calls) behind it. `ixora traces` is read-only.

```bash
ixora traces list [--run-id <id>] [--session-id <id>] [--agent-id <id>] [--status OK|ERROR]
ixora traces browse [filters]
ixora traces get [trace_id]
ixora traces stats [--agent-id <id>] [--start-time <t>] [--end-time <t>]
ixora traces search --filter '<json>' [--group-by run|session]
```

Every subcommand takes `--db-id <id>` to pick a database when the instance has more than one. Without it, the instance uses its first database.

A trace ID (32 hex characters) is not a run ID. To find the trace of a run, use `ixora traces list --run-id <run_id>`.

## Who sees which traces

- A member sees only their own traces. The instance ignores a member's `--user-id`, and adds the member's own user ID to every `search` filter.
- An admin sees every trace. `--user-id <name>` filters by owner.
- A service account works as `sa:<name>` and sees only its own traces.
- With `IXORA_AUTH=none` (local development), every caller is the admin `local`.

See [`access.md`](access.md) for roles and service accounts.

---

## `list`

```bash
ixora traces list
ixora traces list --status ERROR
ixora traces list --agent-id ibmi-agent--default --limit 50
ixora traces list --run-id 5b3321d3-229f-4901-883a-0303e32c5445 --json trace_id,status,duration
```

| Flag | Default | Purpose |
|---|---|---|
| `--run-id <id>` | — | Filter by run ID |
| `--session-id <id>` | — | Filter by session ID |
| `--user-id <id>` | — | Filter by owner (admins only; see above) |
| `--agent-id <id>` | — | Filter by agent ID |
| `--status <status>` | — | `OK` or `ERROR`. Case-sensitive: `ok` matches nothing |
| `--limit <n>` | `20` | Results per page |
| `--page <n>` | `1` | Page number |

Columns: `TRACE_ID`, `NAME`, `STATUS`, `DURATION`, `START_TIME`. `START_TIME` shows a relative time (`5m ago`); `-o wide` shows the full timestamp.

---

## `browse`

Opens a full-screen, interactive list of traces. Select a trace to see its span tree.

```bash
ixora traces browse
ixora traces browse --status ERROR
```

Flags: `--run-id`, `--session-id`, `--user-id`, `--agent-id`, `--status`, and `--db-id`, as for `list`. `--limit <n>` (default `20`) sets how many rows each page fetch loads. The next page loads when you reach the last row.

- The list shows `TRACE` (first 8 characters of the ID), `NAME`, `STATUS`, `DURATION`, and `STARTED`.
- The detail pane shows the trace's status, duration, span and error counts, agent or team, owner, session, run, input, output, and error. Below them is the span tree: each span's start offset, duration, type, and name. Model spans add the model and token counts; tool spans add the tool's parameters.

The keys are the same as [`sessions browse`](sessions.md#browse): `j`/`k` or arrows to move, `Enter` to open, `Esc` to go back, `/` to filter, `w` for wide, `y` to copy the ID, `r` to refresh, `q` to quit.

`browse` needs a terminal. With piped input or output, or with `-o json`, it exits `1` with `browse needs a terminal; use 'ixora traces list -o json'`.

---

## `get <trace_id>`

```bash
ixora traces get 22b84f747b856ec6fa26a782697bcb3a
ixora traces get 22b84f747b856ec6fa26a782697bcb3a -o json
```

The table shows `Trace ID`, `Name`, `Status`, `Duration`, `Start Time`, `End Time`, and `Error`. `-o json` returns the full trace, including input, output, and the span tree (`tree`).

---

## `stats`

Trace counts per session.

```bash
ixora traces stats
ixora traces stats --agent-id ibmi-agent--default
ixora traces stats --start-time 2026-09-01T00:00:00Z --end-time 2026-09-08T00:00:00Z
```

| Flag | Default | Purpose |
|---|---|---|
| `--user-id <id>` | — | Filter by owner (admins only) |
| `--agent-id <id>` | — | Filter by agent ID |
| `--team-id <id>` | — | Filter by team ID |
| `--workflow-id <id>` | — | Filter by workflow ID |
| `--start-time <time>` | — | Sessions with traces after this time: ISO 8601 with a time zone |
| `--end-time <time>` | — | Sessions with traces before this time: ISO 8601 with a time zone |
| `--limit <n>` | `20` (server) | Results per page |
| `--page <n>` | `1` (server) | Page number |

Columns: `SESSION_ID`, `USER_ID`, `AGENT_ID`, `TOTAL_TRACES`, `FIRST_TRACE`, `LAST_TRACE`.

---

## `search`

Searches traces with a filter expression.

```bash
ixora traces search --filter '{"op":"EQ","key":"status","value":"ERROR"}'
ixora traces search --filter '{"op":"GT","key":"duration_ms","value":30000}' --json trace_id,duration
ixora traces search --group-by session \
  --filter '{"op":"AND","conditions":[{"op":"EQ","key":"agent_id","value":"ibmi-agent--default"},{"op":"EQ","key":"status","value":"ERROR"}]}'
```

| Flag | Default | Purpose |
|---|---|---|
| `--filter <json>` | — | Filter expression as JSON (below). Omit it to match every trace |
| `--group-by <field>` | `run` | `run` returns traces; `session` returns per-session counts |
| `--limit <n>` | `20` | Results per page |
| `--page <n>` | `1` | Page number |

A filter is a JSON object with an `op`:

- Compare a field: `{"op":"EQ","key":"<field>","value":<value>}`. Operators: `EQ`, `NEQ`, `GT`, `GTE`, `LT`, `LTE`, `CONTAINS` (case-insensitive substring), `STARTSWITH`.
- Match a list: `{"op":"IN","key":"<field>","values":[...]}`.
- Combine: `{"op":"AND","conditions":[...]}`, `{"op":"OR","conditions":[...]}`, `{"op":"NOT","condition":{...}}`.
- Fields: `trace_id`, `name`, `status`, `start_time`, `end_time`, `duration_ms`, `run_id`, `session_id`, `user_id`, `agent_id`, `team_id`, `workflow_id`, `created_at`.

Invalid JSON fails before any request: `Invalid JSON for --filter`, exit `1`. A JSON object without `op` is refused by the instance: `Invalid filter dictionary: must contain 'op' key`.

Columns: `TRACE_ID`, `NAME`, `STATUS`, `DURATION`. With `--group-by session`, the columns are those of `stats`.

---

## Examples

Recent failures:

```bash
ixora traces list --status ERROR --json trace_id,name,start_time
```

Traces per agent for one week:

```bash
ixora traces stats --start-time 2026-09-01T00:00:00Z --end-time 2026-09-08T00:00:00Z -o json \
  | jq '.data[] | {agent_id, total_traces}'
```

Runs slower than 30 seconds:

```bash
ixora traces search --filter '{"op":"GT","key":"duration_ms","value":30000}' --json trace_id,name,duration
```

---

## See also

- [`agents.md`](agents.md): run an agent to produce a `run_id`
- [`sessions.md`](sessions.md): the runs in a session (`ixora sessions runs <id>`)
- [`metrics.md`](metrics.md): daily totals across all runs
