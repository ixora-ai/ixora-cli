# Run agents and teams

Choosing the agent, running it from a script, and handling approval pauses. Flags: [agents.md](../docs/runtime/agents.md), [teams.md](../docs/runtime/teams.md).

## Choose the agent

List what the instance offers; the descriptions say what each is for:

```bash
ixora agents list -o table
ixora teams list -o table
```

An instance with the built-in pack has these (ids end with the instance id on a stack):

| Id | Use for |
|---|---|
| `ibmi-agent--<id>` | General Db2 for i SQL, CL, IBM documentation and web questions. The default choice. |
| `ibmi-sysadmin-agent--<id>` | Jobs, job logs, performance, PTFs, CVEs, system configuration |
| `ibmi-security-agent--<id>` | Security posture: user profiles, authorities, exposure |
| `ibmi-knowledge-agent--<id>` | Answers from uploaded documents and the web |
| `ibmi-team--<id>` | A request that spans several specialists. Slower: a leader delegates and summarizes. |

Prefer a custom agent built for the user's application when one fits: its named tools were written for that task, and the read-only ones do not pause for approval. Use the team only when one question needs more than one specialist.

A run with an agent profile that has no connection for you is refused with `409 profile_unbound` and the command that fixes it. To check before a scripted or scheduled run:

```bash
ixora agents get <agent_id> -o json | jq '.runtime | {runnable, unbound, bind_command, model}'
```

`runnable: false` means an agent profile has no connection for you. Set a default connection (it runs only your own agents and the built-in agents), or ask the agent's owner (an admin for a built-in agent) to run `bind_command`.

## Run it

From your shell or a script, run in the foreground with `-o compact`. It prints one JSON summary: `status`, `run_id`, `session_id`, `content`, `pending_tool`, `metrics`.

```bash
ixora agents run ibmi-agent--default 'Which jobs are waiting on a message reply?' -o compact
```

- The message is one argument. Single-quote it; write an apostrophe as `'\''`.
- A run that ended in `ERROR` exits `2` in every output format, with `status` `ERROR` in the output.
- Ask a follow-up in the same conversation with `--session-id <session_id>` from the first result.
- Compare a model once with `--model <provider:model-id>` from `ixora models list`. The agent's default does not change. `teams run` has no `--model`.
- `--stream` is for a person watching a terminal. From your shell it only changes the output shape.

Teams take the same form: `ixora teams run ibmi-team--default '<message>' -o compact`.

## Approval pauses

`validate_and_run_sql` (ad-hoc SQL), `run_cl` (CL commands) and `run_write_tool` (named tools that change data) pause for approval, as does a toolkit tool listed under `confirm` in the toolkit or the agent's manifest. The run exits `4` and `pending_tool` holds the call. Named read-only tools never pause.

The user decides, not you. Show them the pending call, then continue with their answer:

```bash
ixora agents pending <run_id>                                   # the tool, its arguments, the original prompt
ixora agents continue <run_id> --confirm -o compact
ixora agents continue <run_id> --reject 'Use the read-only report instead' -o compact
```

- A continued run can pause again on the next call. Repeat until `status` is `COMPLETED`.
- `--bypass-confirmations` on `run` approves every such call without asking, writes and CL commands included. Use it only when the user asked for an unattended run.
- The paused-run cache is local to this machine and lasts 24 hours. `agents pending` lists only runs this CLI saw pause.
- Teams have no `--confirm`: `teams continue` takes the paused run's `requirements[]` with each decision stamped on it. See [teams.md](../docs/runtime/teams.md).

## Background runs

```bash
ixora agents run ibmi-sysadmin-agent--default 'Summarize QSYSOPR messages from the last 24 hours' --background
ixora agents runs <run_id>            # poll: status and result
ixora agents runs <run_id> --watch    # wait until it finishes or pauses
```

- `--background` returns `{run_id, session_id, status}` at once. It cannot be combined with `--stream`.
- `runs` reads a local cache (7 days). A run started on another machine, or by a schedule, is not found there; find it with `ixora traces list --run-id <run_id>`.
- `--bypass-confirmations` must be set on `run`, and on a background run nothing approves until `runs <run_id> --watch` drives it. `--watch` cannot add the flag; without it, `--watch` stops at the first pause with exit `4`.
