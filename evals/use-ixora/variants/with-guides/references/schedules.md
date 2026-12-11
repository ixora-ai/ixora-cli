# Schedule a recurring run

Setting up a schedule end to end, and finding out why one did not fire. Flags: [schedules.md](../docs/runtime/schedules.md).

A schedule calls an instance endpoint on a cron expression, usually an agent's, team's or workflow's run endpoint. A Company Routine is the other way to run work on a cron: it belongs to a Goal and is managed with `ixora company routines` ([company.md](../docs/runtime/company.md#routines)). Both fire through the same scheduler, run as their owner, and run the agent on the connections its sources were applied with, as every run does.

## Set one up

Each step depends on the one before it:

- [ ] **Enable the command group.** `schedules` is gated. Prefix each command with `IXORA_FEATURE_SCHEDULES=1`, or ask the user before running `ixora features enable schedules`.
- [ ] **Check the instance's scheduler is on.** `IXORA_SCHEDULER` defaults to `true`; an operator can turn it off (`IXORA_SCHEDULER=false` in the `.env` next to a local instance's `compose.yaml`, then `docker compose up -d api`). Without it, schedules are stored but never fire, and `trigger` fails with `Scheduler is not running`.
- [ ] **Check the target can run.** `ixora agents get <agent_id> --json` shows `runtime.runnable` and the connection each source runs on. A schedule is refused at `create` for an agent that cannot run (a source's connection removed or its owner disabled, or an agent that needs another apply); the agent's owner or an admin applies it again first. The connection's login is what the scheduled run can do, so it should have only the authority the task needs.
- [ ] **Create it.** `--endpoint` is the run path, not a URL; the payload's `message` is the prompt. Leave `model` out of the payload: the scheduler submits background runs, which cannot take a per-run model, so a schedule whose payload names one for an agent run is refused.

  ```bash
  ixora schedules create --name 'Nightly order summary' --cron '0 6 * * *' \
    --timezone America/Chicago --method POST \
    --endpoint /agents/<agent_id>/runs \
    --payload '{"message":"Summarize the orders placed in the last 24 hours"}' -o json
  ```

- [ ] **Fire it once and check the result.** A new schedule is enabled at once. `trigger` runs it now and waits for the result, at least 30 seconds; it refuses a paused schedule.

  ```bash
  ixora schedules trigger <schedule_id> -o json     # the agent's run id is in the result
  ixora schedules runs <schedule_id> -o table
  ixora traces list --run-id <run_id> -o table      # then traces get, as for any run
  ```

  If the result is wrong, change the schedule with `update`.

## Design notes

- A scheduled run runs as the schedule's owner, the person or service account that created it. If the owner is disabled or the service account revoked, each fire is refused.
- A member can schedule only the run endpoint of an agent, team or workflow they can run. Other endpoints are admin only.
- Scheduled runs go through the instance's durable queue, like any background run.
- Nothing approves a scheduled run. A run that calls a tool that pauses (a `confirm: true` tool, a prebuilt tool under `confirm` such as `execute_sql`, or on IBM i `validate_and_run_sql` and `run_cl`) stops as `paused` and waits for a person; `trigger` reports it with exit `0`. To resolve one, take `Run ID` and `Session ID` from `ixora schedules get-run <id> <run_id>` and show the user the pending call: `ixora agents continue <agent_id> <run_id> --session-id <session_id> --confirm` reads it from the server (`--reject '<note>'` to refuse it). An agent with free-form SQL writes it whenever its named tools do not answer a question, so a scheduled run of one can pause. For a dependable schedule, target an agent whose named read-only tools handle the whole task (build-ixora-agent builds one).
- The result stays on the instance: Ixora sends no notification and delivers no output to Slack, email or a webhook. Read it with `schedules runs`, `get-run` and `traces`. An agent can post its own result only through a tool it calls, such as the built-in `slack` toolkit on an instance with `SLACK_TOKEN`.
- `--timezone` defaults to `UTC`. `Next Run At` in `get` is a Unix timestamp.
- A scheduled run always runs the agent's current version.
- A schedule on the built-in `ibmi-team` is refused with `connection_required` until an admin applies `ibmi-agent`.

## When a schedule does not fire or fails

| Check | Meaning |
|---|---|
| `ixora schedules get <id>`: disabled, with a `disabled_reason` | `target_archived:…`: the agent was deleted. `endpoint_drift:…`: the endpoint no longer matches its target. `resume` refuses both; see [schedules.md](../docs/runtime/schedules.md) to restore the agent or re-point the schedule |
| Disabled, no reason | Someone paused it: `ixora schedules resume <id>` |
| `trigger` fails with `Scheduler is not running` | `IXORA_SCHEDULER` is off on the instance |
| `schedules runs` shows `failed` | `ixora schedules get-run <id> <run_id>`, field `Error`: `source_connection_gone` or `connection_owner_disabled` (a source's connection was removed or its owner disabled), `schedule_owner_inactive` (the schedule's owner was disabled), or the agent's own error |
| `schedules runs` shows `paused` | The run reached an approval tool (see design notes) |
