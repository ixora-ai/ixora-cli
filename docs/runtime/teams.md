# `ixora teams`

A team is a group of agents led by a coordinating model. `ixora teams` lists teams, runs them, and manages their runs. Teams come from the instance's packs or are stored as [components](components.md); this group does not create, edit, or delete them.

```bash
ixora teams list
ixora teams get [team_id]
ixora teams set-model [team_id [provider:model-id]] [--member <member_id>]
ixora teams run <team_id> '<message>' [--stream | --background] [--bypass-confirmations]
ixora teams runs [run_id] [--watch]
ixora teams continue <team_id> <run_id> --session-id <session_id> ['<message>'] [--requirements <json>]
ixora teams resume <team_id> <run_id>
ixora teams cancel <team_id> <run_id>
ixora teams compact <team_id> <session_id>
```

Team runs work like [agent runs](agents.md). This page covers what differs. Examples use `ibmi-team`, the built-in team. On an instance that sets `IXORA_SYSTEM_ID`, its id carries that suffix, such as `ibmi-team--prod`. List yours with `ixora teams list`.

---

## IBM i connections in a team run

Each IBM i tool call runs on a connection chosen for the agent that makes the call:

1. The connection bound to that agent with `ixora agents bind`.
2. Otherwise, your default connection (`ixora connections default`). It covers built-in agents and agents you applied.

A team leader with IBM i tools has its own slot. An admin binds it like a built-in agent: `ixora agents bind ibmi-team <connection>`. A member is bound under its member id (the `Members` row of `teams get`), not the id `ixora agents list` shows. When neither rule gives a connection, the tool call is refused and the error names the command that fixes it.

Scheduled team runs use bindings only. See [`schedules`](schedules.md). For connections and bindings, see [`connections`](connections.md).

---

## `list`

```bash
ixora teams list
ixora teams list --json id,name,mode
```

- Columns: `ID`, `NAME`, `MODE`, `DESCRIPTION`. `MODE` is how the leader works with its members, for example `coordinate` or `route`.
- `--limit <n>` (default `20`) and `--page <n>` (default `1`) page the list.

---

## `get <team_id>`

```bash
ixora teams get ibmi-team
ixora teams get ibmi-team --json members
```

The table shows `ID`, `Name`, `Mode`, `Description`, `Model`, and `Members`: the member IDs, nested teams' members included. JSON output returns the whole team, including `members[]` and `tools[]`.

---

## `set-model [team_id] [model]`

Switch a running team's leader model, or one member's model with `--member`. The change applies from the next run and lasts until the instance restarts. Admin only: it needs the `teams:write` scope, which members do not hold.

```bash
ixora teams set-model ibmi-team anthropic:claude-opus-4-6
ixora teams get ibmi-team              # the Members row lists member IDs
ixora teams set-model ibmi-team anthropic:claude-opus-4-6 --member <member_id>
ixora teams set-model                  # in a terminal: choose the team, then the model
```

- `[team_id]`: omit it in a terminal to choose from the instance's teams (`ixora teams list`). With no teams, it says to create one (`ixora components create --type team`).
- `[model]` is `provider:model-id`. Omit it in a terminal to choose from the instance's catalog (`ixora models list`).
- Outside a terminal, or with `-o json` or `-o compact`, `set-model` never prompts: pass the team id and the model. A missing one is an error (exit `1`).
- `--member <member_id>` targets a member, nested members included. Run `ixora teams get <team>` to see member IDs. They are not the ids `ixora agents list` shows. An empty value is rejected, and an unknown member fails with ``Team '<team>' or member '<member>' not found. Run `ixora teams get <team>` to see member IDs.``
- A model outside the instance's catalog is refused with `400 model_not_in_catalog`, as with `agents set-model`: the message names `ixora models add`, which an admin runs to add it. A model the instance cannot build is refused with `model_unavailable`. Both print the server's message and exit `1`.
- To change the model of every team leader and member that has no model of its own, set the instance default with [`ixora models default`](models.md), with no restart. `IXORA_LEADER_MODEL` and `IXORA_TEAM_MODEL`, when the instance environment sets them, pin team leaders and members instead; they change only with a restart.

`teams run` has no `--model` flag. A per-run model choice exists only on `agents run --model`.

---

## `run <team_id> '<message>'`

```bash
ixora teams run ibmi-team 'audit job log volumes on QSYS'
ixora teams run ibmi-team 'audit job log volumes on QSYS' --stream
ixora teams run ibmi-team 'audit job log volumes on QSYS' --background --bypass-confirmations
```

| Flag | Effect |
|---|---|
| `--stream` | Stream the response over SSE. |
| `--background` | Start the run on the server and return `{run_id, session_id, status}` at once. Poll it with `teams runs`. Needs a database. Cannot be combined with `--stream`. |
| `--bypass-confirmations` | Approve every tool call that asks for confirmation. A foreground run is driven to completion inline. A background run is driven by `teams runs <run_id> --watch`. |
| `--session-id <id>` | Continue an existing session. |
| `--user-id <id>` | Ignored when the instance requires sign-in (`IXORA_AUTH=token`, the default): the run belongs to the signed-in user. |
| `--dry-run` | Check that the team exists and print the request as JSON without running it. |

Pass the message in single quotes. A trailing double quote can be lost on shell-history recall, and the run then hangs.

Exit codes:

- `0`: the run finished.
- `1`: the request was refused, for example an unknown team or a missing scope.
- `2`: the run ended in `ERROR` (a `TeamRunError` event with `--stream`), in any output format, or the server or network failed.
- `4`: the run paused for a tool confirmation. The pending tools and the `teams continue --requirements` hint print on stderr, with or without `--stream`. Take `requirements[]` from the `-o json` output.

The run's session belongs to you. Members see only their own sessions; admins see all.

---

## `runs [run_id]`

List the background team runs started from this machine, or poll one.

```bash
ixora teams runs
ixora teams runs <run_id>
ixora teams runs <run_id> --watch
```

| Flag | Default | Effect |
|---|---|---|
| `--watch` | off | Poll until the run finishes. Honors `--bypass-confirmations` from `teams run`. |
| `--status <status>` | none | Filter the list by status. |
| `--interval <seconds>` | `3` | Poll interval for `--watch`. |
| `--session-id <id>` | cached | Session to poll with, when the cache has none. |

- Columns: `RUN ID`, `RESOURCE`, `STATUS`, `AGE`, `PROMPT`. An unfinished run is re-read from the server, so `STATUS` is current; a run the instance does not answer for keeps the last status the CLI saw.
- The CLI caches each background run in `~/.ixora/agentos-background-runs/<run_id>.json` for 7 days. A run started on another machine, or older than that, is not found.
- Exit codes match [`agents runs`](agents.md).
- On an instance with a durable job queue, a waiting run names the run it waits on, and a paused run is continued through the queue. See [Instances with a durable job queue](agents.md#instances-with-a-durable-job-queue).

---

## `continue <team_id> <run_id> ['<message>']`

Resume a paused team run. Pass `--requirements`, a message, or both, with `--session-id`: the server refuses a continue without the session id, and `teams continue` has no local cache to supply it. Take `run_id` and `session_id` from the paused run's output.

- `--requirements <json>` resolves the pause. Take `requirements[]` from the paused run's `-o json` output. On each pending entry, set `tool_execution.confirmed` to `true` or `false` (optionally `tool_execution.confirmation_note`). Keep every entry's `id` and `tool_execution.tool_call_id`, and send the whole array.
- `'<message>'` is appended to the run before it resumes.

```bash
ixora teams run ibmi-team 'audit job log volumes on QSYS' -o json > paused.json   # exits 4 when paused
run=$(jq -r .run_id paused.json)
session=$(jq -r .session_id paused.json)
reqs=$(jq -c '.requirements | map(if .tool_execution.confirmed == null then .tool_execution.confirmed = true else . end)' paused.json)
ixora teams continue ibmi-team "$run" --session-id "$session" --requirements "$reqs"
```

Approve a tool confirmation with `--requirements` alone:

- A message alone does not resolve the confirmation. The run pauses again on the same requirement.
- A message together with `--requirements` is placed before the tool's result. The next model call is rejected (`tool_use` without `tool_result`) and the run ends in `ERROR`.

Send the follow-up afterwards as a new turn: `teams run --session-id <id>`.

A background run on an instance with a durable job queue is continued in the background. `continue` prints `status: PENDING` (with `-o json`, `{run_id, session_id, status: "PENDING"}`) instead of the result, and the poll command. Poll it with `teams runs <run_id>`. See [Instances with a durable job queue](agents.md#instances-with-a-durable-job-queue).

Teams have no `--confirm` or `--reject` shortcut and no paused-run cache. `teams run --bypass-confirmations` approves inline.

| Flag | Effect |
|---|---|
| `--requirements <json>` | The resolved `requirements[]`. Must be a JSON array. |
| `--stream` | Stream the response. |
| `--session-id <id>` | Session of the run. |
| `--user-id <id>` | Same as on `run`. |

### Approve a run Ixora Assistant handed off

When an agent or team that Ixora Assistant (the team `superagent`) runs pauses for a tool confirmation, Ixora Assistant's run pauses on its tool `continue_paused_run`. `teams run superagent` exits `4`; stderr shows `Tool: continue_paused_run` with `Args:` that hold the agent's pending calls. Resolve it with `continue`:

```bash
ixora teams run superagent 'list the ten largest tables in ACMEDEV' -o json > paused.json   # exits 4 when paused
run=$(jq -r .run_id paused.json)
sid=$(jq -r .session_id paused.json)
reqs=$(jq -c '.requirements | map(if .tool_execution.confirmed == null then .tool_execution.confirmed = true else . end)' paused.json)
ixora teams continue superagent "$run" --session-id "$sid" --requirements "$reqs"
```

- `confirmed: true` runs the agent's pending calls, and the reply holds Ixora Assistant's answer with the agent's result. A new pause exits `4` again.
- `confirmed: false` (optionally with `confirmation_note`) ends the agent's pending calls without running them, and Ixora Assistant passes the note to the agent.

---

## `resume <team_id> <run_id>`

Reconnect to a dropped SSE stream. Missed events are replayed.

```bash
ixora teams resume ibmi-team <run_id>
ixora teams resume ibmi-team <run_id> --last-event-index 12
```

- `--last-event-index <n>`: the last event you received (0-based). Omit it to replay from the start.
- `--session-id <id>`: needed when the server no longer buffers the run and reads it from the database.

---

## `cancel <team_id> <run_id>`

```bash
ixora teams cancel ibmi-team <run_id>
```

The CLI checks that the run exists and is still running before it cancels. It reads the run's session from the background-run cache. For any other run, pass `--session-id <id>`. `--dry-run` prints the plan as JSON without cancelling.

---

## `compact <team_id> <session_id>`

Compacts a team session now. Compaction replaces the older history of the leader's conversation with a summary, so less is sent to the model. A member's own history does not change. The stored transcript does not change.

```bash
ixora teams compact ibmi-team <session_id>
```

- On success the CLI prints the server's message, such as `Compacted 18 messages (15864 -> 3981 tokens).`, and exits `0`.
- The server can decline. Then the CLI prints the status and the server's reason, and exits `1`. The statuses are `not_worth_it`, `nothing_to_fold`, `already_compacted`, `no_history`, `not_enabled` (compaction is not configured on the team) and `summary_failed`.
- No Ixora team configures compaction today, Ixora Assistant (`superagent`) included, and a stored team loses the setting when the instance loads it. So on Ixora the command answers `not_enabled`: `Error: Session <session_id> was not compacted (not_enabled): Compaction is not enabled on this team.`
- `-o json` prints the server's response: `status`, `message`, `compacted`, and `record` with the token counts. A decline also exits `1` there.
- It needs the `teams:run` scope.
- A remote team is refused.
- The instance must run agno 3.3 or later. An older one exits `1` with `<instance> cannot compact a team session: its AgentOS needs agno 3.3 or later.`
- `ixora sessions compactions <session_id> --type team` lists the compactions of a session.

---

## See also

- [`agents`](agents.md): runs, confirmations, bindings
- [`schedules`](schedules.md): run a team on a cron schedule
- [`sessions`](sessions.md) and [`traces`](traces.md): inspect a finished run
