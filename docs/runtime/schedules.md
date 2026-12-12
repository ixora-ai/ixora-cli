# `ixora schedules`

A schedule calls an instance endpoint on a cron expression. Most schedules run an agent, team, or workflow: they POST to its run endpoint, such as `/agents/<id>/runs`.

> **Gated.** `schedules` is hidden and disabled by default. Enable it with `ixora features enable schedules`, or set `IXORA_FEATURE_SCHEDULES=1` for one shell. See [`features.md`](../features.md).

```bash
ixora schedules list [--enabled]
ixora schedules get [id]
ixora schedules create --name <name> --cron '<expr>' --endpoint <path> --method POST [options]
ixora schedules update <id> [options]
ixora schedules delete <id>
ixora schedules pause <id>
ixora schedules resume <id>
ixora schedules runs <id>
ixora schedules get-run [id] [run_id]
ixora schedules trigger <id>
```

---

## Before you schedule

1. **Check the instance's scheduler is on.** It is on by default; an operator turns it off with `IXORA_SCHEDULER=false`. Without it, schedules are stored but never fire, and `trigger` fails with `Server unavailable: Scheduler is not running`. To turn it off on a local instance, set it in the `.env` next to its `compose.yaml` and recreate the API container:

   ```bash
   echo 'IXORA_SCHEDULER=false' >> .env
   docker compose up -d api        # or: podman compose up -d api
   ```

2. **Check that the target can run.** A scheduled run uses the connections the agent's sources were applied with, as every run does. `ixora agents get <id>` shows `Runnable: yes` when it can. See [Connections](#connections).

---

## Who owns a schedule

- The owner is the person who created it, or `sa:<name>` for a service account. `get` and `list` show it as `Owner`.
- A fired run runs as the owner: its session and traces belong to the owner. If the owner is disabled, each fire is refused (`401 schedule_owner_inactive`).
- The instance fires every schedule through its own system service account, `scheduler-worker`, which holds the locked `scheduler` role. The owner's scopes still decide what the run may do, and the decision trail shows the owner as the actor ([audit.md](audit.md#decisions)).
- A scheduled request with no owner may not run or continue a stored agent, team or workflow. Each such fire fails with `403 run_owner_required`: `This run has no owner: a schedule or task must belong to a user or service account to run an agent, team or workflow.` The same refusal applies to a Company Task that nobody accepted.
- Members see and manage only their own schedules. Admins see all.
- A member can schedule only the run endpoint of an agent, team, or workflow they can run. Any other endpoint is admin only (`403 Only admins can schedule an endpoint that is not a run endpoint`).

---

## Connections

A scheduled run of an agent runs each source on the connection the agent's manifest was applied with, whoever owns the schedule. It is the same connection a direct run uses. A schedule cannot change it: a payload that names `connections` is refused with `403 override_people_only`, because only a signed-in person may run an agent on other connections.

`create`, and an `update` that changes `--endpoint` or `--method`, is refused when the target could not run. The CLI exits 1 with the instance's message and, where one applies, the command that fixes it:

| Error id | When | Fix |
|---|---|---|
| `source_connection_gone` | A source's connection was removed | `ixora agents apply <manifest> --connection <source>=<name>` |
| `connection_owner_disabled` | A source runs on a personal connection whose owner is disabled | The same apply, naming another connection |
| `agent_needs_apply` | The agent was applied before its sources were stored | `ixora agents apply <manifest>` |
| `agent_needs_conversion` | The agent was applied as `ixora/v2`, or uses IBM i tools without a `sources:` block | Write it as an `ixora/v3` manifest and apply it |

For example:

```text
Error: Source system of agent order-holds has no connection: the one it named was removed. Apply the manifest again, with --connection system=<name> to name another.
  Apply the agent's manifest again and name a connection: ixora agents apply <manifest> --connection <source>=<name>
```

- **Stored team or workflow** (`/teams/<id>/runs`, `/workflows/<id>/runs`): the check runs through every agent it runs.

The instance checks again when the schedule fires, and a refused fire shows the same message under `Error` in `get-run`.

A scheduled run always runs the agent's current version.

---

## `list`

```bash
ixora schedules list
ixora schedules list --enabled --json id,name,cron,enabled
```

- `--enabled` shows enabled schedules only. `--limit <n>` (default `20`) and `--page <n>` (default `1`) page the list.
- Columns: `ID`, `NAME`, `CRON`, `ENABLED`, `DISABLED_REASON`, `OWNER`, `NEXT_RUN_AT`. In JSON, the owner is `user_id`.

---

## `get <id>`

```bash
ixora schedules get <id>
```

Fields: `ID`, `Name`, `Owner`, `Managed By`, `Cron`, `Endpoint`, `Method`, `Target`, `Enabled`, `Disabled Reason`, `Timezone`, `Next Run At`, `Created`. `Next Run At` and `Created` are Unix timestamps.

- `Managed By` and `Target` (`<type>:<id>`) are set only when a builder tool created the schedule. `schedules create` leaves them blank.
- `Disabled Reason` is set when the server disabled the schedule:
  - `target_archived:<type>:<id>`: the target was deleted (archived).
  - `endpoint_drift:<endpoint>!=<type>:<id>`: the endpoint no longer matches the schedule's `Target`.

  It is blank for a schedule you paused.

---

## `create`

```bash
ixora schedules create \
  --name 'Nightly storage check' \
  --cron '0 2 * * *' \
  --timezone America/Chicago \
  --endpoint /agents/ibmi-agent/runs \
  --method POST \
  --payload '{"message":"Report the 10 largest tables in QSYS2"}'

ixora schedules create \
  --name 'Daily open orders' \
  --cron '0 7 * * 1-5' \
  --endpoint /agents/postgres-sales/runs \
  --method POST \
  --payload '{"message":"How many orders are open?"}'
```

The first schedule runs an IBM i agent and the second a Postgres agent. Each runs on the connections its agent was applied with.

Required:

| Flag | Value |
|---|---|
| `--name <name>` | Starts with a letter or digit; then letters, digits, spaces, `.`, `_`, `-`. Unique per owner. |
| `--cron <expr>` | Five fields: minute, hour, day of month, month, day of week. |
| `--endpoint <path>` | A path that starts with `/`, not a full URL. |
| `--method <method>` | `GET`, `POST`, `PUT`, `PATCH`, or `DELETE`. Only `POST` to a run endpoint runs a component. |

Optional (defaults are the server's):

| Flag | Default | Value |
|---|---|---|
| `--payload <json>` | none | Request body. For a run endpoint, each key becomes a form field; `message` is the input. The scheduler overrides `stream`, `background`, and `user_id` (set to the owner), and drops `version`. |
| `--timezone <tz>` | `UTC` | IANA time zone. |
| `--timeout-seconds <n>` | `3600` | How long one run may take, 1 to 86400. |
| `--max-retries <n>` | `0` | Retries after a failed run, 0 to 10. A run the instance already accepted is not retried when its result cannot be read. |
| `--retry-delay-seconds <n>` | `60` | Wait between retries, 1 to 3600. |
| `--description <text>` | none | Free text. |

- A new schedule is enabled at once.
- Invalid JSON in `--payload` fails before any request is sent. An invalid cron expression or time zone fails with `422`. A duplicate name, or a target that is archived, fails with `409`.
- Output: `ID`, `Name`, `Cron`, `Enabled`. `--json` prints the whole schedule, with the cron expression as `cron`.

---

## `update <id>`

Takes the same flags as `create`, all optional. Only the flags you pass change.

```bash
ixora schedules update <id> --cron '*/15 * * * *'
ixora schedules update <id> --payload '{"message":"Report the 20 largest tables in QSYS2"}'
```

Every flag you pass is sent, zero and empty values included: `--max-retries 0` turns retries off. As on `create`, the CLI rejects a `--method` outside the list and a `--retry-delay-seconds` below `1` before sending anything.

---

## `delete <id>`

```bash
ixora schedules delete <id>
ixora schedules delete <id> --dry-run
```

`--dry-run` checks that the schedule exists and prints the plan as JSON without deleting.

---

## `pause <id>` and `resume <id>`

`pause` disables a schedule without deleting it. `resume` enables it again.

```bash
ixora schedules pause <id>
ixora schedules resume <id>
```

`resume` is refused with `409` (the CLI exits 1 with the detail) while:

- the target is archived, or
- the endpoint no longer matches the schedule's `Target`.

Read `Disabled Reason` in `get` first. After `ixora agents delete <agent_id>`, the agent's schedules show `target_archived:agent:<agent_id>`. To bring them back:

1. Restore the agent: `ixora components restore <agent_id>`.
2. Apply its manifest again, with its secrets: `ixora agents apply <dir>`. The delete removed an `ixora/v3` agent's sources.
3. Resume each schedule: `ixora schedules resume <id>`.

To aim a schedule elsewhere instead, change it with `update <id> --endpoint <path>`, then resume it.

---

## `runs <id>`

```bash
ixora schedules runs <id>
ixora schedules runs <id> --json
```

Columns: `ID`, `ATTEMPT`, `STATUS`, `RUN_ID`, `TRIGGERED_AT`, `COMPLETED_AT`. `STATUS` is `running`, `success`, `failed`, `paused`, or `cancelled`. A run that reaches a tool needing confirmation stops as `paused`. `RUN_ID` is the AgentOS run id; use it with [`traces`](traces.md).

---

## `get-run <id> <run_id>`

```bash
ixora schedules get-run <id> <run_id>
```

Fields: `ID`, `Schedule ID`, `Attempt`, `Status`, `Status Code`, `Run ID`, `Session ID`, `Triggered At`, `Completed At`, `Error`.

---

## `trigger <id>`

Run a schedule now, whatever its cron expression, and wait for the result.

```bash
ixora schedules trigger <id>
ixora schedules trigger <id> --timeout 120
```

- Output: `Run ID`, `Schedule ID`, `Attempt`, `Status`, `Agent Run ID`, `Triggered At`.
- A run that does not succeed, a refused fire included, exits `1` with `Error: Schedule run <status> (HTTP <code>): <detail>.` A run that waits for approval exits `4`.
- A paused schedule is refused (`API error (409): Schedule is disabled`). Resume it first.
- The server answers only when the run finishes. It polls the run every 30 seconds, so even a short run takes about 30 seconds.
- Without `--timeout`, the CLI waits for the schedule's `--timeout-seconds` plus 60 seconds. `--timeout <seconds>` waits less.
- When the wait runs out, the run keeps going on the server. The CLI exits 1:

  ```text
  Error: Timed out waiting for the run to finish; the schedule is still running server-side. Check it with `ixora schedules runs <id>`, or re-run with a larger --timeout <seconds>.
  ```

- `--dry-run` checks that the schedule exists and prints the plan as JSON without triggering.

---

## Examples

### Schedule an agent and test it

```bash
ixora agents get postgres-sales            # Runnable: yes
SID=$(ixora schedules create \
  --name 'Daily open orders' --cron '0 7 * * 1-5' \
  --endpoint /agents/postgres-sales/runs --method POST \
  --payload '{"message":"How many orders are open?"}' --json | jq -r '.id')
ixora schedules trigger "$SID"
ixora schedules runs "$SID"
```

An IBM i agent is scheduled the same way, for example `--endpoint /agents/ibmi-agent/runs` with `--payload '{"message":"Report the 10 largest tables in QSYS2"}'`.

If the result is wrong, `pause` the schedule, fix it with `update`, and `resume` it.

### List failed runs of enabled schedules

```bash
ixora schedules list --enabled --json id \
  | jq -r '.[].id' \
  | while read -r id; do
      ixora schedules runs "$id" --json \
        | jq -r --arg id "$id" '.data[] | select(.status == "failed") | "\($id) \(.id) \(.run_id)"'
    done
```

---

## See also

- [`agents`](agents.md): `get` and `apply --connection`, and the run endpoints schedules call
- [`teams`](teams.md) and [`workflows`](workflows.md)
- [`traces`](traces.md): follow a schedule run's `RUN_ID`
