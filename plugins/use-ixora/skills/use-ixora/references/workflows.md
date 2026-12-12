# `ixora workflows`

A workflow is a multi-step pipeline. Its steps can run agents, teams, or plain functions. `ixora workflows` lists workflows, runs them, and manages their runs.

> **Gated.** `workflows` is hidden and disabled by default. Enable it with `ixora features enable workflows`, or set `IXORA_FEATURE_WORKFLOWS=1` for one shell. See [ixora features](https://ixora-docs.mintlify.app/cli/features.md).

```bash
ixora workflows list
ixora workflows get [workflow_id]
ixora workflows run <workflow_id> '<message>' [--stream | --background] [--bypass-confirmations]
ixora workflows runs [run_id] [--watch]
ixora workflows continue <workflow_id> <run_id> '<step_requirements json>'
ixora workflows resume <workflow_id> <run_id>
ixora workflows cancel <workflow_id> <run_id>
```

The Core pack ships no workflows, so `workflows list` is empty until a pack or a stored [component](https://ixora-docs.mintlify.app/cli/runtime/components.md) adds one. Examples use `nightly-audit`; substitute an id from `ixora workflows list`.

Workflow runs work like [agent](https://ixora-docs.mintlify.app/cli/runtime/agents.md) and [team](https://ixora-docs.mintlify.app/cli/runtime/teams.md) runs. This page covers what differs. Each agent in a workflow runs on its own sources and the connections it was applied with, as in a [team run](https://ixora-docs.mintlify.app/cli/runtime/teams.md). A code-defined agent with IBM i tools has no connection to run on, so in a code-defined workflow each of its IBM i tool calls fails. Scheduled workflow runs use the same connections; see [`schedules`](https://ixora-docs.mintlify.app/cli/runtime/schedules.md).

---

## `list`

```bash
ixora workflows list
ixora workflows list --json id,name
```

- Columns: `ID`, `NAME`, `DESCRIPTION`.
- `--limit <n>` (default `20`) and `--page <n>` (default `1`) page the list.

---

## `get <workflow_id>`

```bash
ixora workflows get nightly-audit
ixora workflows get nightly-audit --json
```

The table shows `ID`, `Name`, `Description`, `Steps` (a count), and `Workflow Agent` (`Yes` when an agent orchestrates the steps). JSON output returns the whole workflow.

---

## `run <workflow_id> '<message>'`

```bash
ixora workflows run nightly-audit 'audit production'
ixora workflows run nightly-audit 'audit production' --stream
ixora workflows run nightly-audit 'audit production' --background --bypass-confirmations
```

| Flag | Effect |
|---|---|
| `--stream` | Stream each step's progress over SSE. |
| `--background` | Start the run on the server and return `{run_id, session_id, status}` at once. Poll it with `workflows runs`. Needs a database. Cannot be combined with `--stream`. |
| `--bypass-confirmations` | Approve confirmation and tool-confirmation pauses. A foreground run is driven inline; a background run is driven by `workflows runs <run_id> --watch`. |
| `--session-id <id>` | Continue an existing session. |
| `--user-id <id>` | Ignored when the instance requires sign-in (`IXORA_AUTH=token`, the default): the run belongs to the signed-in user. |
| `--dry-run` | Check that the workflow exists and print the request as JSON without running it. |

Exit codes:

- `0`: the run finished, or you streamed it and it was cancelled.
- `1`: the request was refused, for example an unknown workflow or a missing scope.
- `2`: the run ended in `ERROR`, in any output format. With `--stream`, the CLI prints the `WorkflowError` message.
- `4`: the run paused. The paused step and the `workflows continue` hint print on stderr, with or without `--stream`. Read `step_requirements[]` from the `-o json` output.

---

## `runs [run_id]`

List the background workflow runs started from this machine, or poll one.

```bash
ixora workflows runs
ixora workflows runs <run_id>
ixora workflows runs <run_id> --watch
```

Flags, columns, the 7-day cache in `~/.ixora/agentos-background-runs/`, and exit codes are the same as [`teams runs`](https://ixora-docs.mintlify.app/cli/runtime/teams.md).

---

## `continue <workflow_id> <run_id> '<step_requirements json>'`

Resume a paused workflow run. The route takes no message. It reads `step_requirements`:

1. Take the paused run's whole `step_requirements[]` from its `-o json` output. Every entry keeps its `step_id`.
2. Stamp the decision on the last entry, the active one. Earlier entries are resolved history.
3. Send the whole array.

The decision depends on the pause:

| Pause | Set on the last entry |
|---|---|
| Confirmation | `confirmed: true` or `false` (optionally `rejection_feedback` on reject) |
| User input | `user_input: { ... }` |
| Route selection | `selected_choices: [ ... ]` |
| Agent or team tool inside a step | `confirmed` on each `executor_requirements[].tool_execution` |

```bash
ixora workflows run nightly-audit 'audit production' -o json > paused.json   # exits 4 when paused
reqs=$(jq -c '.step_requirements | .[-1].confirmed = true' paused.json)
ixora workflows continue nightly-audit "$(jq -r .run_id paused.json)" "$reqs"
```

`--bypass-confirmations` resolves confirmation and tool-confirmation pauses only. It leaves these paused (exit `4`):

- A user-input or route-selection pause: resolve it with `continue`.
- An error pause: a step with `on_error="pause"` failed, and the run reports it under `error_requirements`. The continue route reads only `step_requirements`, so the retry or skip decision cannot be sent over the API. Cancel the run and run it again once the step is fixed.

`continue` takes `--stream`, `--session-id <id>`, and `--user-id <id>` (same meaning as on `run`).

A background run on an instance with a durable job queue is continued in the background. `continue` prints `status: PENDING` (with `-o json`, `{run_id, session_id, status: "PENDING"}`) instead of the result, and the poll command. Poll it with `workflows runs <run_id>`. See "Continue a queued run" in [ixora agents](https://ixora-docs.mintlify.app/cli/runtime/agents.md).

---

## `resume <workflow_id> <run_id>`

Reconnect to a dropped SSE stream. Missed events are replayed.

```bash
ixora workflows resume nightly-audit <run_id> --last-event-index 8
```

`--last-event-index <n>` and `--session-id <id>` work as on [`teams resume`](https://ixora-docs.mintlify.app/cli/runtime/teams.md).

---

## `cancel <workflow_id> <run_id>`

```bash
ixora workflows cancel nightly-audit <run_id>
```

The CLI checks that the run exists and is still running before it cancels. It reads the run's session from the background-run cache. For any other run, pass `--session-id <id>`, which `ixora sessions list --type workflow --component-id <workflow_id>` shows. Without one, the CLI says it has no session id for the run and exits `1`. `--dry-run` prints the plan as JSON without cancelling.

---

## See also

- [`agents`](https://ixora-docs.mintlify.app/cli/runtime/agents.md) and [`teams`](https://ixora-docs.mintlify.app/cli/runtime/teams.md)
- [`schedules`](https://ixora-docs.mintlify.app/cli/runtime/schedules.md): run a workflow on a cron schedule
- [`traces`](https://ixora-docs.mintlify.app/cli/runtime/traces.md): inspect each step of a run
