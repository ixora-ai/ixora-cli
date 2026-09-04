# `ixora workflows`

Manage and execute workflows — multi-step pipelines that may include deterministic steps as well as agent calls.

> **Experimental (gated).** The `workflows` group is hidden from `ixora --help` by default. Enable it with `ixora features enable workflows` (or set `IXORA_FEATURE_WORKFLOWS=1`); see `ixora features list`.

```bash
ixora workflows list
ixora workflows get <workflow_id>
ixora workflows run <workflow_id> "<message>" [--background] [--bypass-confirmations]
ixora workflows runs [<run_id>] [--watch]
ixora workflows continue <workflow_id> <run_id> '<step_requirements json>'
ixora workflows resume <workflow_id> <run_id>
ixora workflows cancel <workflow_id> <run_id>
```

The pattern mirrors [`agents`](agents.md) and [`teams`](teams.md); only workflow-specific details are covered here.

---

## `list`

```bash
ixora workflows list
ixora workflows list --json id,name
```

Output columns: `ID`, `NAME`, `DESCRIPTION`.

| Flag | Default | Purpose |
|---|---|---|
| `--limit <n>` | `20` | Page size |
| `--page <n>` | `1` | Page number |

---

## `get <workflow_id>`

```bash
ixora workflows get security-assessment
ixora workflows get security-assessment --json
```

Default fields: `ID`, `Name`, `Description`, `Steps` (count), `Workflow Agent` (`Yes` if the workflow uses an orchestration agent).

---

## `run <workflow_id> "<message>"`

```bash
ixora workflows run security-assessment "audit production"
ixora workflows run security-assessment "..." --stream
ixora workflows run security-assessment "..." --session-id audit_2026_05
ixora workflows run security-assessment "..." --background --bypass-confirmations
```

| Flag | Effect |
|---|---|
| `--stream` | Stream the response via SSE. A pause (`WorkflowPaused`) is reported exactly like a non-stream pause: the paused step and the [`workflows continue`](#continue-workflow_id-run_id-step_requirements-json) hint on stderr, exit `4`. |
| `--background` | Dispatch server-side and return immediately with `{run_id, session_id, status}`; poll later with `workflows runs`. Requires a database. Mutually exclusive with `--stream`. |
| `--bypass-confirmations` | Auto-approve tool calls that require confirmation. On a foreground run (with or without `--stream`) the CLI drives the paused run to completion inline; on a `--background` run the intent is honored by `workflows runs --watch`. |
| `--session-id <id>` | Continue an existing session. |
| `--user-id <id>` | Tag with a user identifier. |

Workflows often emit a structured per-step result. With `--stream`, each step's progress arrives as it happens.

---

## `runs [<run_id>]`

List background workflow runs, or poll/watch one — identical mechanics to
[`agents runs`](agents.md#runs-run_id).

```bash
ixora workflows runs                    # list background workflow runs
ixora workflows runs <run_id>           # poll one
ixora workflows runs <run_id> --watch   # poll until terminal
```

Background runs are tracked at `~/.ixora/agentos-background-runs/<run_id>.json`
(7-day TTL). See [`agents runs`](agents.md#runs-run_id) for flags, exit codes,
and the `nohup` watch recipe.

---

## `continue <workflow_id> <run_id> '<step_requirements json>'`

Resume a paused workflow run. The workflow route takes no message; it reads `step_requirements`: the paused run's **whole** `step_requirements[]` (from the paused run's JSON output, `-o json`), every entry keeping its `step_id`, with the decision stamped on the **last** entry — the active requirement; earlier entries are resolved history:

- `confirmed: true | false` for a confirmation pause (`rejection_feedback` optional on reject)
- `user_input: { ... }` for a user-input pause
- `selected_choices: [ ... ]` for a router pause
- `confirmed` on each `executor_requirements[].tool_execution` for an agent/team tool pause inside a step

```bash
ixora workflows run security-assessment "..." -o json > paused.json   # exit 4 when paused
reqs=$(jq -c '.step_requirements | .[-1].confirmed = true' paused.json)
ixora workflows continue security-assessment "$(jq -r .run_id paused.json)" "$reqs"
ixora workflows continue security-assessment run_abc "$reqs" --stream
```

`workflows run --bypass-confirmations` stamps confirmation and executor-tool pauses automatically; a user-input or route-selection pause is left paused (exit 4) for `continue`. So is an error pause (a step with `on_error="pause"` that failed, reported under `error_requirements`): the continue route reads only `step_requirements`, so that retry/skip decision cannot be sent over the API — cancel the run and re-run once the step is fixed.

| Flag | Effect |
|---|---|
| `--stream` | Stream the response. |
| `--session-id <id>` | Override the session. |
| `--user-id <id>` | Tag with a user. |

---

## `resume <workflow_id> <run_id>`

Reconnect a dropped SSE stream.

```bash
ixora workflows resume security-assessment run_abc --last-event-index 8
```

Flags: `--last-event-index <n>`, `--session-id <id>` — see [`agents resume`](agents.md#resume-agent_id-run_id).

---

## `cancel <workflow_id> <run_id>`

```bash
ixora workflows cancel security-assessment run_abc
```

---

## See also

- [`agents.md`](agents.md), [`teams.md`](teams.md)
- [`schedules.md`](schedules.md) — run a workflow on cron
- [`traces.md`](traces.md) — per-step trace inspection
