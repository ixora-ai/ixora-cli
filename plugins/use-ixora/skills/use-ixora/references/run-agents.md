# Run agents and teams

Choosing the agent, running it from a script or in the background, and handling approval pauses. Flags: [agents.md](../docs/runtime/agents.md), [teams.md](../docs/runtime/teams.md), [chat.md](../docs/runtime/chat.md).

## Choose the agent

List what the instance offers; the descriptions say what each is for:

```bash
ixora agents list --json
ixora teams list --json
```

An instance with the built-in pack has these. When the instance sets `IXORA_SYSTEM_ID`, each id ends with `--<that value>`, such as `ibmi-agent--prod`:

| Id | Use for |
|---|---|
| `ibmi-agent` | General Db2 for i SQL, CL, IBM documentation and web questions. The default choice. |
| `ibmi-sysadmin-agent` | Jobs, job logs, performance, PTFs, CVEs, system configuration |
| `ibmi-security-agent` | Security posture: user profiles, authorities, exposure |
| `ibmi-knowledge-agent` | Answers from uploaded documents and the web. No IBM i tools, so nothing to bind. |
| `ibmi-team` | A request that spans several specialists. Slower: a leader delegates and summarizes. |
| `superagent` | Ixora Assistant. Picks and runs other agents, teams and workflows itself, and uses the Company tools and Platform Builder. Its answer is prose, and an agent it runs that pauses brings the approval back to its own conversation. |

Prefer a custom agent built for the user's application when one fits: its named tools were written for that task, and the read-only ones do not pause for approval. Use the team only when one question needs more than one specialist. Running an agent directly gives you its run id, status and output as JSON; going through Ixora Assistant adds a model's choice of agent and a summary on top.

A run with an agent profile that has no connection for you is refused with `409 profile_unbound` and the command that fixes it. To check before a scripted run:

```bash
ixora agents get <agent_id> --json | jq '.runtime | {runnable, schedulable, unbound, bind_command, model}'
```

- `runnable: false`: an agent profile has no connection for you. Set a default connection (it covers built-in agents and agents whose running version you applied), or ask the agent's owner (an admin for a built-in agent) to run `bind_command`.
- `schedulable: false`: some profile is unbound, so schedules, Routines and Tasks cannot use the agent, even when `runnable` is true for you.

## Run it

From your shell or a script, run in the foreground with `-o compact`. It prints one JSON summary: `status`, `run_id`, `session_id`, `agent_id`, `content`, `pending_tool`, `metrics`.

```bash
ixora agents run ibmi-agent 'Which jobs are waiting on a message reply?' -o compact
```

- The message is one argument. Single-quote it; write an apostrophe as `'\''`.
- A run that ended in `ERROR` exits `2` in every output format, with `status` `ERROR` in the output.
- Ask a follow-up in the same conversation with `--session-id <session_id>` from the first result.
- Compare a model once with `--model <provider:model-id>` from `ixora models list`, on a foreground run. The agent's default does not change. `teams run` has no `--model`.
- `--stream` is for a person watching a terminal. From your shell it only changes the output shape.

Teams take the same form: `ixora teams run ibmi-team '<message>' -o compact`, and so does Ixora Assistant: `ixora teams run superagent '<message>' -o compact`. The assistant may run other agents before it answers, so a foreground run waits up to 600 seconds: pass `--timeout` above 600 for a longer wait, or run it with `--background`.

## Approval pauses

`validate_and_run_sql` (ad-hoc SQL), `run_cl` (CL commands) and `run_write_tool` (named tools that change data) pause for approval, as does a toolkit tool listed under `confirm` in the toolkit or the agent's manifest. The run exits `4` and nothing has run yet. Named read-only tools never pause.

The user decides, not you. Show them the pending call, then continue with their answer.

**An agent run.** `pending_tool` in the output holds the call; `agent_id`, `run_id` and `session_id` are in the same output.

```bash
ixora agents pending <run_id>                                   # the tool, its arguments, the original prompt
ixora agents continue <agent_id> <run_id> --session-id <session_id> --confirm -o compact
ixora agents continue <agent_id> <run_id> --session-id <session_id> --reject 'Use the read-only report instead' -o compact
```

- A continued run can pause again on the next call. Repeat until `status` is `COMPLETED`.
- `--bypass-confirmations` on `run` approves every such call without asking, writes and CL commands included. Use it only when the user asked for an unattended run.
- This form reads the pending calls from the server, so it works on any machine and for a run this CLI did not see pause: a Task's or Routine's run, or one started elsewhere or by Ixora Assistant. `agents pending` reads a paused-run cache that is local to this machine, lasts 24 hours and holds only runs this CLI saw pause.
- A person continues only runs they started. Another person's run is refused as not found, for an admin too: the server loads the run under the caller's own user id.

**A team run.** Teams have no `--confirm`. `teams continue <team_id> <run_id> --session-id <session_id> --requirements '<json>'` takes the paused run's `requirements[]` from its `--json` output, with `tool_execution.confirmed` set to `true` or `false` on each pending entry. A message alone does not resolve the pause. See [teams.md](../docs/runtime/teams.md).

**Ixora Assistant.** When an agent or team the assistant ran pauses, the assistant's own run pauses on its tool `continue_paused_run`, and `teams run superagent` exits `4`. Stderr shows `Tool: continue_paused_run` with `Args:` holding the agent's pending calls: show those to the user. Resolve it as any team run, with `teams continue superagent <run_id> --session-id <session_id> --requirements '<json>'`. `confirmed: true` runs the agent's calls and the reply carries the assistant's answer; `confirmed: false`, with an optional `confirmation_note`, makes the platform reject the agent's pending calls with that note and resume the agent's run without them: none of them runs, and the assistant reports the rejection. In `ixora chat` the same approval is an inline prompt. Only the conversation that started the agent's run can approve or reject it there; a paused workflow cannot be approved through the assistant.

**A Company Routine or Task run.** `company routines trigger` and `company tasks start` print the executor run's pending calls and the continue command for its kind (agent, team or workflow), and exit `4`. They add the executor run to the background-run cache, so `ixora agents runs <run_id>` (or `teams runs`, `workflows runs`) polls it, and `--json` shows the `requirements[]` to resolve. Continuing it finishes the work; the Task then moves to In review.

## Background runs

```bash
ixora agents run ibmi-sysadmin-agent 'Summarize QSYSOPR messages from the last 24 hours' --background
ixora agents runs <run_id>            # poll: status and result
ixora agents runs <run_id> --watch    # wait until it finishes or pauses
```

- `--background` returns `{run_id, session_id, status}` at once. It cannot be combined with `--stream`.
- The run goes through the instance's durable queue. It stays `PENDING` until a worker takes it, and runs in one session execute one at a time: a run waiting behind another names it (`waiting on run: <run_id>`). When the queue is full, `run --background` exits `2` with `The instance's job queue is full, so the run was not started.`
- A background run cannot take `--model` (`model_not_supported_in_background`). A run interrupted by a restart of the instance ends in `ERROR` and is not retried.
- IBM i calls in a background run use the connections of the person or service account who started it, as a foreground run would.
- `runs` reads a local cache (7 days). A run started on another machine, or by a schedule, is not found there; find it with `ixora traces list --run-id <run_id>`. A run that `continue` sent through the queue, or that `routines trigger` or `tasks start` reported paused, is added to the cache.
- `--bypass-confirmations` must be set on `run`, and on a background run nothing approves until `runs <run_id> --watch` drives it. `--watch` cannot add the flag; without it, `--watch` stops at the first pause with exit `4`.
- Continuing a paused background run goes through the queue too: `continue` returns `status: PENDING` and the poll command instead of the result, even with `--stream`. Poll it with `runs <run_id>`.
