# Schedule a recurring run

Setting up a schedule end to end, and finding out why one did not fire. Flags: [schedules.md](../docs/runtime/schedules.md).

## Set one up

Each step depends on the one before it:

- [ ] **Enable the command group.** `schedules` is gated. Prefix each command with `IXORA_FEATURE_SCHEDULES=1`, or ask the user before running `ixora features enable schedules`.
- [ ] **Turn on the instance's scheduler.** It is off by default (`IXORA_SCHEDULER`). Without it, schedules are stored but never fire. On a local stack: `ixora stack config set IXORA_SCHEDULER true`, then `ixora stack restart`. On a remote instance, its operator sets it.
- [ ] **Bind every profile slot of the target.** Scheduled runs use bindings only, never a default connection, so `create` is refused until `ixora agents get <agent_id>` shows `SCHEDULABLE yes`. Only the agent's owner, or an admin for a built-in agent, can bind. Bind to a connection whose user profile has only the authority the task needs.
- [ ] **Create it.** `--endpoint` is the run path, not a URL; the payload's `message` is the prompt.

  ```bash
  ixora schedules create --name 'Nightly QSYSOPR summary' --cron '0 6 * * *' \
    --timezone America/Chicago --method POST \
    --endpoint /agents/ibmi-sysadmin-agent--default/runs \
    --payload '{"message":"Summarize QSYSOPR messages from the last 24 hours"}' -o json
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
- Nothing approves a scheduled run. A run that calls `validate_and_run_sql`, `run_cl` or `run_write_tool` stops as `paused`. Built-in agents write ad-hoc SQL whenever their curated tools do not cover a question, so a scheduled run of one can pause. For a dependable schedule, target an agent whose task is covered by named read-only tools (build-ibmi-agent builds one).
- `--timezone` defaults to `UTC`. `Next Run At` in `get` is a Unix timestamp.
- A scheduled run always runs the agent's current version.

## When a schedule does not fire or fails

| Check | Meaning |
|---|---|
| `ixora schedules get <id>`: disabled, with a `disabled_reason` | `target_archived:…`: the agent was deleted. `endpoint_drift:…`: the endpoint no longer matches its target. `resume` refuses both; see [schedules.md](../docs/runtime/schedules.md) to restore the agent or re-point the schedule |
| Disabled, no reason | Someone paused it: `ixora schedules resume <id>` |
| `trigger` fails with `Scheduler is not running` | `IXORA_SCHEDULER` is off on the instance |
| `schedules runs` shows `failed` | `ixora schedules get-run <id> <run_id>`, field `Error`: `bindings_required` (a slot lost its binding), `schedule_owner_inactive` (the owner was disabled), or the agent's own error |
| `schedules runs` shows `paused` | The run reached an approval tool (see design notes) |
