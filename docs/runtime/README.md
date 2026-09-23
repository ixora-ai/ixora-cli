# Runtime Commands

Talk directly to the AgentOS server running on the targeted instance. Every command in this section is a top-level group on the `ixora` binary (no `stack` prefix).

```bash
ixora agents list
ixora traces get <id>
ixora knowledge search "..."
ixora sessions list
```

---

## Targeting an instance

Every runtime command picks one AgentOS endpoint to talk to. Resolution order:

1. `--url <url>` → use it directly (skip all instance lookup).
2. `--instance <id>` → resolve that instance from `~/.ixora/ixora-systems.yaml`.
3. Configured default (`ixora instances default <id>`) — if it's in the available set.
4. Exactly one available instance → use it.
5. Otherwise → error asking for `--instance`.

Externals always count as "available" (no container check).

```bash
ixora agents list                              # implicit — uses the only available, or the default
ixora --instance prod agents list                # one-off override
ixora instances default prod                     # persistent default
ixora --url http://localhost:18099 agents list # ad-hoc endpoint
ixora --key sk-xxx --url http://… agents list  # ad-hoc endpoint with key
```

See [`../global-options.md`](../global-options.md) and [`../stack/systems.md`](../stack/systems.md) for the rules in full.

---

## Pages

### Agent execution

- [`chat`](chat.md) — interactive chat TUI: streamed runs, entity picker, slash commands, inline tool confirmations (TTY only)
- [`agents`](agents.md) — list, get, run, continue (with `--confirm`/`--reject`), resume SSE, cancel; plus init / apply / diff (the manifest), bind (profile slots → connections), versions / rollback, set-model (persistent override), delete (archives — undo with `components restore`)
- [`teams`](teams.md) — list, get, run, continue, resume, cancel, set-model (leader or `--member`)
- [`workflows`](workflows.md) — list, get, run, continue, resume, cancel — experimental; enable with `ixora features enable workflows`

### Connections and access

- [`connections`](connections.md) — add, list, get, check, update, remove: stored IBM i sign-ons agents run under (password in the instance vault, TLS certificate pinned on first use); default: your default connection, which runs unbound profile slots of your own runs
- [`explore`](explore.md) — read the IBM i as one of your connections, read-only: schemas, tables, columns, related objects, DDL, a statement, SQL services, or a manifest's SQL tool
- [Access](access.md) — `login`, `logout`, `whoami`, `ui`; `users` invite, role, disable, enable, reset (admin); `service-accounts` (`sa`) scopes, create, list, revoke, rotate
- [`secrets`](secrets.md) — set, list, remove instance secrets such as provider API keys (admin; applied at restart)

### Observability

- [`status`](status.md) — overall AgentOS resources (databases, agents, knowledge, interfaces)
- [`health`](health.md) — ping `/health`, report uptime + latency (exits non-zero when unhealthy)
- [`traces`](traces.md) — list, get, stats, search
- [`metrics`](metrics.md) — get aggregated metrics, refresh, refresh-status

### State & data

- [`sessions`](sessions.md) — list, get, create, update, delete, runs
- [`memories`](memories.md) — list, get, create, update, delete, topics, stats, optimize
- [`learnings`](learnings.md) — list, get, create, update, delete, users, delete-user (agno 3.0 learning stores)
- [`knowledge`](knowledge.md) — upload, list, get, search, status, delete, config

### Governance

- [`approvals`](approvals.md) — list, get, resolve (approve/reject) — experimental; enable with `ixora features enable approvals`
- [`evals`](evals.md) — list, get, run, delete — experimental; enable with `ixora features enable evals`

### Scheduling

- [`schedules`](schedules.md) — list, get, create, update, pause, resume, runs, get-run, trigger — experimental; enable with `ixora features enable schedules`

### Infrastructure

- [`components`](components.md) — list, get, create, update, delete (archive), restore, config (agents/teams/workflows as data)
- [`models`](models.md) — list available models in AgentOS (agents, team members, configured catalog)
- [`databases`](databases.md) — migrate (`--all` or one `<db_id>`)
- [`registries`](registries.md) — list registry items
- [`docs`](docs.md) — inspect the raw HTTP API via `/openapi.json`

---

## Common conventions

All list commands accept:

| Flag | Default | Purpose |
|---|---|---|
| `--limit <n>` | `20` | Page size |
| `--page <n>` | `1` | Page number |
| `--sort-by <field>` | — | Sort field (where supported) |
| `--sort-order asc\|desc` | — | Sort direction |

All commands respect the [output flags](../output-formats.md) `--json [fields]` and `-o table|wide|json|compact`. Examples assume a TTY (table output) — pipe to anything else and the CLI auto-switches to JSON.

`run` / `continue` commands support:

| Flag | Effect |
|---|---|
| `--stream` | Stream the response as SSE events |
| `--session-id <id>` | Use a specific session for conversation context |
| `--user-id <id>` | Tag the run with a user ID |

If an SSE stream drops, reconnect with the corresponding `resume` subcommand on `agents` / `teams` / `workflows`.

---

## Worked examples

### Run an agent and follow its trace

```bash
RUN_JSON=$(ixora agents run sql-agent 'list largest tables' --json)
RUN_ID=$(echo "$RUN_JSON" | jq -r '.run_id')
TRACE_ID=$(ixora traces list --run-id "$RUN_ID" -o json | jq -r '.data[0].trace_id')   # a run id is not a trace id
ixora traces get "$TRACE_ID"
```

### Approve a paused tool call

```bash
ixora agents run sql-agent 'drop temp table' --stream
# ... agent pauses on a destructive tool call
ixora agents continue sql-agent <run_id> --confirm
# Or reject with a note:
ixora agents continue sql-agent <run_id> --reject "use a soft delete instead"
```

### Search knowledge with hybrid search

```bash
ixora knowledge search "DB2 indexing" --search-type hybrid --max-results 10
```

### Daily metrics for the last week

```bash
ixora metrics get --start-date 2026-05-08 --end-date 2026-05-15
```
