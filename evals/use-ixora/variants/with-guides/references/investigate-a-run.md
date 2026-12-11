# Investigate a run

How to find out why a run failed, was refused, is slow, hangs or gave a wrong answer, and how to make a fix stick. Flags: [traces.md](../docs/runtime/traces.md), [sessions.md](../docs/runtime/sessions.md). Error messages: [troubleshooting.md](../docs/troubleshooting.md).

Contents:

- Find the run and its trace
- Read the trace
- Match the symptom
- Reproduce the database side
- Make the fix stick

Work from the evidence the user already has (a run id, an error message, a session) and go only as deep as the question needs.

## Find the run and its trace

A run result carries `run_id` and `session_id`. Without them, start from the newest traces:

```bash
ixora traces list --limit 10 -o table
ixora traces list --status ERROR --agent-id <agent_id> -o table
ixora sessions runs <session_id> -o table                 # every run in one conversation
ixora traces list --run-id <run_id> --json trace_id,status,duration
```

A member sees only their own traces and sessions. A run by another user, or by a service account (`sa:<name>`), needs an admin, who can filter with `--user-id`.

A run refused before it started (exit `1` with `409 connection_owner_disabled`, `409 source_connection_gone`, `409 agent_needs_apply`, `403`, or `404`) has no trace: the CLI's message is the whole story.

## Read the trace

Save the trace once to a scratch file, then query the file:

```bash
ixora traces get <trace_id> -o json > trace.json
jq '{status, duration, error, total_spans, error_count, input, output}' trace.json
jq -r '[.tree[] | recurse(.spans[]?)] | .[] | [.type, .name, .duration, .status] | @tsv' trace.json
```

- `LLM` spans are model calls. `metadata` holds `model`, `input_tokens` and `output_tokens`.
- `TOOL` spans are tool calls. `metadata.tool_name` and `metadata.parameters` hold the call; the SQL is in the parameters.
- A TOOL span's `output` is the tool's result. An IBM i tool's result is JSON, and a failure comes back as `"ok": false` with `error.code`, and the span's own `status` stays `OK`. So look inside the outputs, not only at `status`:

```bash
jq -r '[.tree[] | recurse(.spans[]?)] | .[] | select(.type == "TOOL" and ((.output // "") | test("\"ok\": ?false"))) | .output' trace.json
```

- An IBM i tool result also names where it ran: `meta.connection` and `meta.ran_as` (`USER@SYSTEM`). A Toolbox tool (Postgres, MySQL, SQLite and the other types) returns its rows only; `ixora agents sources <agent_id>` shows the connection each source runs on.

## Match the symptom

| Symptom | Look at | Usual cause |
|---|---|---|
| `error.code` `PREFLIGHT_*` in a tool output | the tool parameters | The agent's call was refused before it reached the system: a write above the connection's SQL access level, a tool outside the agent's scope, bad input |
| `SQL_ERROR` with `details.sql_state` `42704` | the statement | Object not found: wrong library, or the connection's library list lacks it |
| `SQL_ERROR` with `sql_state` `42501` | `meta.ran_as` | The user profile lacks authority to the object |
| `RUNTIME_MAPEPIRE_UNREACHABLE`, `_TIMEOUT`, `_AUTH_FAILED` | `ixora connections check <name>` | The IBM i, its Mapepire daemon, or the stored password |
| `source_connection_gone`, `connection_owner_disabled`, `agent_needs_apply` | `ixora agents get <id>` | A source's connection was removed, its owner is disabled, or the agent needs another apply. The agent's owner or an admin applies it again on a connection that exists (see [team-setup.md](team-setup.md#connections-and-sources)) |
| The agent never calls a toolkit's tools, or says it has none | `ixora toolkits test <name>`, then the API log (`docker compose logs api` or `podman compose logs api` on a local instance) | The toolkit was left out of the run, and only the API log says why: its server was unreachable, its URL was refused, a name in its or the manifest's `include_tools`/`exclude_tools` is not a tool the server offers, it is a personal toolkit and the agent's current version was applied by someone else, or its owner is disabled (`toolkits test` then fails with `toolkit_owner_disabled`). The agent runs without it |
| Slow run | span durations | See below |
| Answer is wrong or thin, no errors | TOOL outputs | See below |
| Run never finishes | `status` in `ixora sessions runs <session_id>` | `PAUSED`: waiting for approval (see [run-agents.md](run-agents.md)). `PENDING`: waiting in the queue, behind another run in its session or for a worker. A dropped stream: `ixora agents resume`. Stuck: `ixora agents cancel` |
| Exit `2`, a 5xx, no trace | The API log: `docker compose logs api` or `podman compose logs api` on a local instance | The API itself: boot, migration, model provider key, container |
| `Model provider '<name>' is not configured on this instance` | `ixora models list -o table` (`PROVIDER` `missing`), `ixora models providers list` | The model's provider was never added or was removed. An admin adds it with `ixora models providers add <name>`, or run another model |

**Slow runs.** Add up where the time went. Many LLM spans means the agent looped: often a tool kept failing and the model retried, so read those outputs first. One slow LLM span points at the model or provider; compare once with `ixora agents run <id> '<same message>' --model <provider:model-id>`. A slow TOOL span points at the statement: reproduce it with `ixora explore` (below), whose JSON result carries the time in `ixora.elapsed_ms`. Find slow runs across the instance with `ixora traces search --filter '{"op":"GT","key":"duration_ms","value":30000}' -o table`.

**Wrong or thin answers.** Compare what the tools returned with what the agent said. Few rows or null columns without an error often mean missing authority: catalog views (IBM i, Postgres and MySQL alike) return only the objects the login can see. Check which connection ran (`agents sources`, or `meta.connection` on IBM i) and whether that login should see more.

## Reproduce the database side

Run the agent's statement as the same connection. On IBM i, `explore sql` runs only a read; on other types it runs whatever the login's grants allow, so run only queries:

```bash
ixora explore -c <connection> sql --limit 20 -- '<statement>'
ixora explore -c <connection> columns <SCHEMA> <TABLE>
```

A statement with a string literal or `$` in a name goes through a file: `ixora explore -c <connection> sql -- "$(cat stmt.sql)"`. You can explore as your own connections and the instance connections. When the run used another user's connection, compare with a connection of yours on the same database, and ask its owner to check theirs.

## Make the fix stick

| The agent… | Fix | Who |
|---|---|---|
| lacks a fact about this system (a table's meaning, a column quirk) | `ixora learnings create --namespace ibmi --type entity_memory …` ([learnings.md](../docs/runtime/learnings.md)) | admin |
| lacks reference material (runbooks, manuals) | `ixora knowledge upload <file> --knowledge-id <User Documents id>`; the knowledge agent and manifests that list `User Documents` read it | admin |
| learned something wrong | `ixora learnings list --namespace ibmi -o table`, then `ixora learnings delete <learning_id>` | admin |
| runs as a login without the right authority (or, on IBM i, library list) | fix the grants on the database, or on IBM i `ixora connections update <name> --option libraries=…`; then `ixora connections check <name>` | connection owner |
| has wrong instructions or tools (custom agent) | change the manifest and re-apply: build-ixora-agent skill | agent owner or admin |
| forgets earlier turns, or runs on settings you did not expect | `ixora agents inspect <id> --changed` shows what differs from agno's defaults (`add_history_to_context` is off by default); set `options:` in the manifest and re-apply | agent owner or admin |
| does better on another model | `ixora agents set-model <id> <provider:model-id>` | agent owner or admin |

A code-defined agent's instructions (a pack declares one; the default deployment ships none) cannot be changed. Teach it through learnings and knowledge, or build a custom agent.
