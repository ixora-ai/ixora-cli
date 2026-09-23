# `ixora schedules`

Cron-based scheduled HTTP calls — typically used to trigger agent / team / workflow runs on a recurring basis.

> **Experimental (gated).** The `schedules` group is hidden from `ixora --help` by default. Enable it with `ixora features enable schedules` (or set `IXORA_FEATURE_SCHEDULES=1`); see `ixora features list`.

```bash
ixora schedules list
ixora schedules get <id>
ixora schedules create --name ... --cron "..." --endpoint ... --method POST [options]
ixora schedules update <id> [options]
ixora schedules delete <id>
ixora schedules pause <id>
ixora schedules resume <id>
ixora schedules runs <id>
ixora schedules get-run <id> <run_id>
ixora schedules trigger <id>
```

---

## `list`

```bash
ixora schedules list
ixora schedules list --enabled
ixora schedules list --json id,name,cron,enabled
```

| Flag | Purpose |
|---|---|
| `--enabled` | Filter to enabled schedules only |
| `--limit <n>` | Default `20` |
| `--page <n>` | Default `1` |

Output columns: `ID`, `NAME`, `CRON`, `ENABLED`, `DISABLED_REASON`, `OWNER`, `NEXT_RUN_AT`. `--json` rows carry the same keys (`user_id` for the owner).

---

## `get <id>`

```bash
ixora schedules get sch_abc
ixora schedules get sch_abc --json
```

Default fields: `ID`, `Name`, `Owner`, `Managed By`, `Cron`, `Endpoint`, `Method`, `Target`, `Enabled`, `Disabled Reason`, `Timezone`, `Next Run At`, `Created`.

| Field | Meaning |
|---|---|
| `Owner` | User id that created the schedule (the API key id on an ixora stack). |
| `Managed By` | Component that owns the schedule, when it was created by one (e.g. the agent builder) rather than by hand. |
| `Target` | `<type>:<id>` of the agent, team, or workflow the endpoint points at. Stamped only when a component (e.g. the agent builder) created the schedule; blank for every schedule created by hand, including with `schedules create`. |
| `Disabled Reason` | Set when the **server** disabled the schedule: `target_archived:<type>:<id>` after the target was deleted, `endpoint_drift:<endpoint>!=<type>:<id>` when the endpoint no longer matches the target. Blank for schedules paused by hand. |

Check `Disabled Reason` before re-arming a schedule the server disabled; see [`pause` / `resume`](#pause-id--resume-id).

---

## `create`

Create a new schedule that POSTs to an AgentOS endpoint on a cron expression.

```bash
ixora schedules create \
  --name "Hourly tables audit" \
  --cron "0 * * * *" \
  --endpoint /agents/sql-agent/runs \
  --method POST \
  --payload '{"message":"list largest tables"}'

ixora schedules create \
  --name "Nightly security audit" \
  --cron "0 2 * * *" \
  --timezone America/Chicago \
  --endpoint /workflows/security-assessment/runs \
  --method POST \
  --payload '{"message":"audit production"}' \
  --max-retries 3 --retry-delay-seconds 60 --timeout-seconds 600
```

### Required flags

| Flag | Notes |
|---|---|
| `--name <name>` | Display name |
| `--cron <expr>` | Standard cron expression (5 fields: minute hour day month weekday) |
| `--endpoint <url>` | URL or path the schedule will hit |
| `--method <m>` | HTTP method: `GET`, `POST`, etc. |

### Optional flags

| Flag | Default | Purpose |
|---|---|---|
| `--description <desc>` | — | Free-form description |
| `--payload <json>` | — | Request body |
| `--timezone <tz>` | `UTC` | IANA timezone |
| `--timeout-seconds <n>` | — | Per-run timeout |
| `--max-retries <n>` | — | Retry count on failure |
| `--retry-delay-seconds <n>` | — | Delay between retries |

Invalid JSON for `--payload` errors client-side.

A schedule that runs an agent (`--endpoint /agents/<id>/runs`) needs a [binding](agents.md#bind-agent_id-slotconnection) for every profile slot of the agent: a scheduled run never uses anyone's default connection. Without them, `create` (and an `update` that changes the endpoint) exits 1 with the instance's reason and the `ixora agents bind` line that fixes it. `ixora agents get <id>` shows `SCHEDULABLE yes` once every slot is bound.

A code-defined team or workflow (`--endpoint /teams/<id>/runs`, `/workflows/<id>/runs`) is checked the same way, through every IBM i agent it runs: the reason lists the unbound slots as `<agent>/<slot>` and joins the bind lines with `&&`. A stored team or workflow names its members only when it runs, so it is not checked at `create`; its unbound slots are refused at fire time, by each tool call.

---

## `update <id>`

Same flags as `create`, all optional. Only supplied flags are mutated.

```bash
ixora schedules update sch_abc --cron "*/15 * * * *"
ixora schedules update sch_abc --payload '{"message":"new prompt"}' --timezone UTC
```

---

## `delete <id>`

```bash
ixora schedules delete sch_abc
```

---

## `pause <id>` / `resume <id>`

Disable or re-enable a schedule without deleting it.

```bash
ixora schedules pause sch_abc
ixora schedules resume sch_abc
```

`resume` exits 1 with the server's `409` detail while the schedule's target agent/team/workflow is archived or still a draft, or while its endpoint has drifted from the target. A target that was hard-deleted (which is what `ixora agents delete` does) passes that check, so the schedule re-arms and fails again on its next tick — read `get`'s `Disabled Reason` first, then restore the target or repoint the schedule with `update <id> --endpoint ...` before resuming.

---

## `runs <id>`

List the run history for a schedule.

```bash
ixora schedules runs sch_abc
ixora schedules runs sch_abc --json
```

Output columns: `ID`, `ATTEMPT`, `STATUS`, `RUN_ID`, `TRIGGERED_AT`, `COMPLETED_AT`.

---

## `get-run <id> <run_id>`

Inspect a single schedule run.

```bash
ixora schedules get-run sch_abc run_xyz
ixora schedules get-run sch_abc run_xyz --json
```

Default fields: `ID`, `Schedule ID`, `Attempt`, `Status`, `Status Code`, `Run ID`, `Session ID`, `Triggered At`, `Completed At`, `Error`.

---

## `trigger <id>`

Run a schedule **right now**, regardless of its cron expression, and wait for it to finish.

```bash
ixora schedules trigger sch_abc
ixora schedules trigger sch_abc --timeout 120
```

Returns the completed run's `id`, `schedule_id`, `attempt`, `status`, agent run `run_id`, and `triggered_at`. Useful for smoke-testing a schedule definition before waiting for the next cron tick.

The server only answers once the run is terminal: it submits the run in the background and polls it every 30 s, so even a quick agent run takes about half a minute to come back and a real one (tool calls, IBM i queries) longer. Without `--timeout` the CLI therefore waits for the schedule's own `--timeout-seconds` bound (plus one poll interval) rather than the usual request timeout; pass `--timeout <seconds>` to wait less. If the wait runs out the run is **not** cancelled — the CLI says so and exits 1:

```
Error: Timed out waiting for the run to finish; the schedule is still running server-side. Check it with `ixora schedules runs sch_abc`, or re-run with a larger --timeout <seconds>.
```

| Flag | Purpose |
|---|---|
| `--dry-run` | Verify the schedule exists and emit the plan as JSON without triggering |

---

## Common flows

### Build a schedule, dry-run it, then enable

```bash
SID=$(ixora schedules create \
  --name "Test" --cron "0 3 * * *" \
  --endpoint /agents/sql-agent/runs --method POST \
  --payload '{"message":"hello"}' --json | jq -r '.id')

ixora schedules pause "$SID"               # don't fire on cron yet
ixora schedules trigger "$SID"             # run once now
ixora schedules runs "$SID"                # check it
ixora schedules resume "$SID"              # arm it
```

### Find failing schedules from the last day

```bash
ixora schedules list --enabled --json id \
  | jq -r '.[].id' \
  | while read id; do
      ixora schedules runs "$id" --json \
        | jq --arg id "$id" -r '.data[] | select(.status == "failed") | "\($id) \(.id) \(.status)"'
    done
```

---

## See also

- [`agents.md`](agents.md) / [`workflows.md`](workflows.md) — the endpoints schedules typically call
- [`traces.md`](traces.md) — drill into the trace via the schedule run's `run_id`
