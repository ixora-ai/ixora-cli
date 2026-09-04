# `ixora teams`

Manage and execute teams — coordinated groups of agents.

```bash
ixora teams list
ixora teams get <team_id>
ixora teams set-model <team_id> [<provider:model-id>] [--member <agent_id>]
ixora teams run <team_id> "<message>" [--background] [--bypass-confirmations]
ixora teams runs [<run_id>] [--watch]
ixora teams continue <team_id> <run_id> ["<message>"] [--requirements <json>]
ixora teams resume <team_id> <run_id>
ixora teams cancel <team_id> <run_id>
```

The mechanics mirror [`agents`](agents.md). This page calls out only the team-specific differences.

---

## `list`

```bash
ixora teams list
ixora teams list --json id,name,mode
```

| Flag | Default | Purpose |
|---|---|---|
| `--limit <n>` | `20` | Results per page |
| `--page <n>` | `1` | Page number |

Output columns: `ID`, `NAME`, `MODE`, `DESCRIPTION`. `MODE` reflects how the team coordinates (e.g. router, collaborator).

---

## `get <team_id>`

```bash
ixora teams get security-team
ixora teams get security-team --json
```

Default fields: `ID`, `Name`, `Mode`, `Description`, `Model`.

---

## `set-model <team_id> [<model>] [--member <agent_id>]`

Switch a **live** team's leader model — or one member's with `--member` — for
model A/B testing. Applies to the next run; lasts until the stack restarts
(persist the leader default with
[`ixora stack models set --team-leader`](../stack/models.md), or the member
default with `--team-member`).

```bash
ixora teams set-model ibmi-team anthropic:claude-opus-4-6
ixora teams set-model ibmi-team openai:gpt-4o --member ibmi-agent
ixora teams set-model ibmi-team            # interactive picker over GET /models
```

| Argument / flag | Purpose |
|---|---|
| `<team_id>` | Team to retarget |
| `[model]` | `provider:model-id`; omitted in a TTY → picker over the instance's model catalog |
| `--member <agent_id>` | Retarget this member (nested members included) instead of the leader |

---

## `run <team_id> "<message>"`

```bash
ixora teams run security-team "audit job log volumes on QSYS"
ixora teams run security-team "..." --stream
ixora teams run security-team "..." --session-id chat_abc --user-id alice
ixora teams run security-team "..." --background --bypass-confirmations
```

| Flag | Effect |
|---|---|
| `--stream` | Stream the response via SSE. A confirmation pause (`TeamRunPaused`) is reported exactly like a non-stream pause: the pending tools and the [`teams continue --requirements`](#continue-team_id-run_id-message---requirements-json) hint on stderr, exit `4`. |
| `--background` | Dispatch server-side and return immediately with `{run_id, session_id, status}`; poll later with `teams runs`. Requires a database. Mutually exclusive with `--stream`. |
| `--bypass-confirmations` | Auto-approve tool calls that require confirmation. On a foreground run (with or without `--stream`) the CLI drives the paused run to completion inline; on a `--background` run the intent is honored by `teams runs --watch`. |
| `--session-id <id>` | Continue an existing session |
| `--user-id <id>` | Tag the run with a user identifier |

Exit codes match [`agents run`](agents.md#exit-codes): `0` completed, `2` the run errored (`TeamRunError` under `--stream`), `4` paused for a tool confirmation. Teams have no local paused-run cache — take `requirements[]` from the `-o json` output to resolve the pause with `continue`.

---

## `runs [<run_id>]`

List background team runs, or poll/watch one — identical mechanics to
[`agents runs`](agents.md#runs-run_id).

```bash
ixora teams runs                      # list background team runs
ixora teams runs <run_id>             # poll one
ixora teams runs <run_id> --watch     # poll until terminal
```

Background runs are tracked at `~/.ixora/agentos-background-runs/<run_id>.json`
(7-day TTL). See [`agents runs`](agents.md#runs-run_id) for flags, exit codes,
and the `nohup` watch recipe.

---

## `continue <team_id> <run_id> ["<message>"] [--requirements <json>]`

Continue a paused team run. Two things can go back to the team, separately or together:

- **`--requirements <json>`** — resolve the pause. The team route reads the paused run's `requirements[]` (not the agent route's tool results): take that array from the paused run's JSON output (`-o json`), set `tool_execution.confirmed` to `true` / `false` (optionally `tool_execution.confirmation_note`) on each pending entry, keep every entry's `id` and `tool_execution.tool_call_id`, and send the whole array.
- **`"<message>"`** — a follow-up message appended to the run before it resumes.

There is no `--confirm` / `--reject` shortcut and no local paused-run cache for teams; `teams run --bypass-confirmations` auto-approves inline.

```bash
ixora teams run ibmi-team "..." -o json > paused.json                  # exit 4 when paused
run=$(jq -r .run_id paused.json)
reqs=$(jq -c '.requirements | map(if .tool_execution.confirmed == null then .tool_execution.confirmed = true else . end)' paused.json)
ixora teams continue ibmi-team "$run" --requirements "$reqs"           # approve
ixora teams continue ibmi-team "$run" "expand on finding #3"           # follow-up message
```

> **Tool-confirmation pauses: approve with `--requirements` alone.** A message alone does not resolve the pending confirmation (the run pauses again on the same requirement), and a message *combined* with `--requirements` is placed by AgentOS before the tool's result, so the next model call is rejected (`tool_use` without `tool_result`) and the run ends in `ERROR`. Send the follow-up afterwards as a new `teams run --session-id <id>` turn.

| Flag | Effect |
|---|---|
| `--requirements <json>` | The paused run's `requirements[]` resent as issued, with `tool_execution.confirmed` stamped on each pending entry. Must be a JSON array. |
| `--stream` | Stream the response. |
| `--session-id <id>` | Override the session. |
| `--user-id <id>` | Tag with a user. |

---

## `resume <team_id> <run_id>`

Reconnect to a dropped SSE stream.

```bash
ixora teams resume security-team run_abc
ixora teams resume security-team run_abc --last-event-index 12
ixora teams resume security-team run_abc --session-id chat_session
```

Same flags as [`agents resume`](agents.md#resume-agent_id-run_id).

---

## `cancel <team_id> <run_id>`

```bash
ixora teams cancel security-team run_abc
```

---

## See also

- [`agents.md`](agents.md) — single-agent execution and approval flow
- [`workflows.md`](workflows.md) — deterministic step-based execution
- [`traces.md`](traces.md), [`sessions.md`](sessions.md)
