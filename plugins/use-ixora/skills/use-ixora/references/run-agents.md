# Run agents and teams

Choosing the agent, running it from a script or in the background, and handling approval pauses. Flags: [ixora agents](https://ixora-docs.mintlify.app/cli/runtime/agents.md), [ixora teams](https://ixora-docs.mintlify.app/cli/runtime/teams.md), [ixora chat](https://ixora-docs.mintlify.app/cli/runtime/chat.md).

## Choose the agent

List what the instance offers; the descriptions say what each is for:

```bash
ixora agents list --json
ixora teams list --json
```

Every instance has Ixora Assistant. The other agents and teams are the ones people applied from manifests, so the list differs per instance:

| Id | Use for |
|---|---|
| `superagent` | Ixora Assistant, the default. Picks and runs other agents, teams and workflows itself, and uses the Company tools and Platform Builder. Its answer is prose, and an agent it runs that pauses brings the approval back to its own conversation. |
| An applied agent | A question about the database it was built for. Its description says what it answers and its sources say which databases it reads (`ixora agents sources <id> --json`). |
| An applied team | A question that spans several applied agents, for example a Postgres database and an IBM i. Slower: a leader delegates and combines the answers. |
| `ibmi-team` | IBM i questions that span the four IBM i example agents (general IBM i work, security, system administration, knowledge). It exists only when someone applied it from the example manifest, after the four agents. |

The IBM i example agents (`ibmi-agent`, `ibmi-sysadmin-agent`, `ibmi-security-agent`, `ibmi-knowledge-agent`) exist on an instance only when someone applied them from the `ibmi-agents` folder of the `ixora-ai/ibmi-examples` repository: `ibmi-agent`, `ibmi-sysadmin-agent` and `ibmi-security-agent` with `ixora agents apply <dir> --connection system=<name>`, and `ibmi-knowledge-agent`, which has no IBM i source, with `ixora agents apply <dir>`. The team `ibmi-team` is applied after them with `ixora teams apply ibmi-agents/ibmi-team`.

Prefer the applied agent built for the user's database when one fits: its named tools were written for that task, and the read-only ones do not pause for approval. Use a team only when one question needs more than one agent. Running an agent directly gives you its run id, status and output as JSON; going through Ixora Assistant adds a model's choice of agent and a summary on top.

To check before a scripted run:

```bash
ixora agents get <agent_id> --json | jq '.runtime | {runnable, model, sources: [.sources[] | {name, type, connection: .connection.name, scope: .connection.scope}]}'
```

`runnable: false` means the agent cannot run for anyone: a source's connection was removed (`source_connection_gone`), its owner is disabled (`connection_owner_disabled`), or the agent needs another apply (`agent_needs_apply`). Ask the agent's owner, or an admin, to apply it again on a connection that exists. Schedules, Routines and Tasks run the agent on the same connections as everyone else.

## Run it

From your shell or a script, run in the foreground with `-o compact`. It prints one JSON summary: `status`, `run_id`, `session_id`, `agent_id`, `content`, `pending_tool`, `metrics`.

```bash
ixora agents run <agent_id> 'Which orders shipped late last week?' -o compact
```

- The message is one argument. Single-quote it; write an apostrophe as `'\''`.
- A run that ended in `ERROR` exits `2` in every output format, with `status` `ERROR` in the output.
- Ask a follow-up in the same conversation with `--session-id <session_id>` from the first result.
- Compare a model once with `--model <provider:model-id>` from `ixora models list`, on a foreground run. The agent's default does not change. `teams run` has no `--model`.
- `--stream` is for a person watching a terminal. From your shell it only changes the output shape.

Teams take the same form: `ixora teams run <team_id> '<message>' -o compact`, and so does Ixora Assistant: `ixora teams run superagent '<message>' -o compact`. The assistant may run other agents before it answers, so a foreground run waits up to 600 seconds: pass `--timeout` above 600 for a longer wait, or run it with `--background`.

## Approval pauses

A named tool declared `confirm: true` (one that changes data), a prebuilt tool the manifest lists under `confirm` (often `execute_sql`, free-form SQL on Postgres or MySQL), and on IBM i `validate_and_run_sql` (ad-hoc SQL) and `run_cl` (CL commands) pause for approval, as does a toolkit tool listed under `confirm` in the toolkit or the agent's manifest. The run exits `4` and nothing has run yet. Named read-only tools never pause. An agent whose approval mode is `bypass` (`ixora agents set-approval`, set by its owner or an admin) runs these calls without pausing; `ixora agents get <agent_id>` shows the mode.

The user decides, not you. Show them the pending call, then continue with their answer.

**An agent run.** `pending_tool` in the output holds the call; `agent_id`, `run_id` and `session_id` are in the same output.

```bash
ixora agents pending <run_id>                                   # the tool, its arguments, the original prompt
ixora agents continue <agent_id> <run_id> --session-id <session_id> --confirm -o compact
ixora agents continue <agent_id> <run_id> --session-id <session_id> --reject 'Use the read-only report instead' -o compact
```

- A continued run can pause again on the next call. Repeat until `status` is `COMPLETED`.
- `--bypass-confirmations` on `run` approves every such call without asking, writes and CL commands included. Use it only when the user asked for an unattended run.
- This form uses the local paused-run cache when it holds the run, and otherwise reads the pending calls from the server, so it works on any machine and for a run this CLI did not see pause: a Task's or Routine's run, or one started elsewhere or by Ixora Assistant. `agents pending` reads a paused-run cache that is local to this machine, lasts 24 hours and holds only runs this CLI saw pause.
- A person continues only runs they started. Another person's run is refused as not found, for an admin too: the server loads the run under the caller's own user id.

**A team run.** `teams continue <team_id> <run_id> --session-id <session_id> --confirm` approves every pending call, and `--reject '<note>'` rejects them all, with an optional note. The pause prints both commands with the ids filled in. For a mixed decision, such as approving one call and rejecting another, pass `--requirements '<json>'` instead: the paused run's `requirements[]` from its `--json` output, with `tool_execution.confirmed` set to `true` or `false` on each pending entry. A message alone does not resolve the pause. See [ixora teams](https://ixora-docs.mintlify.app/cli/runtime/teams.md).

**Ixora Assistant.** When an agent or team the assistant ran pauses, the assistant's own run pauses on its tool `continue_paused_run`, and `teams run superagent` exits `4`. Stderr shows `Tool: continue_paused_run` with `Args:` holding the agent's pending calls: show those to the user. Resolve it as any team run, with `teams continue superagent <run_id> --session-id <session_id> --confirm` or `--reject '<note>'`. `--confirm` runs the agent's calls and the reply carries the assistant's answer; `--reject`, with an optional note, makes the platform reject the agent's pending calls with that note and resume the agent's run without them: none of them runs, and the assistant reports the rejection. In `ixora chat` the same approval is an inline prompt. Only the conversation that started the agent's run can approve or reject it there; a paused workflow cannot be approved through the assistant.

**A Company Routine or Task run.** `company routines trigger` and `company tasks start` print the executor run's pending calls and the continue command for its kind (agent, team or workflow), and exit `4`. They add the executor run to the background-run cache, so `ixora agents runs <run_id>` (or `teams runs`, `workflows runs`) polls it, and `--json` shows the `requirements[]` to resolve. Continuing it finishes the work; the Task then moves to In review.

## Background runs

```bash
ixora agents run <agent_id> 'Summarize the orders placed in the last 24 hours' --background
ixora agents runs <run_id>            # poll: status and result
ixora agents runs <run_id> --watch    # wait until it finishes or pauses
```

- `--background` returns `{run_id, session_id, status}` at once. It cannot be combined with `--stream`.
- The run goes through the instance's durable queue. It stays `PENDING` until a worker takes it, and runs in one session execute one at a time: a run waiting behind another names it (`waiting on run: <run_id>`). When the queue is full, `run --background` exits `2` with `The instance's job queue is full, so the run was not started.`
- A background run cannot take `--model` (`model_not_supported_in_background`). A run interrupted by a restart of the instance ends in `ERROR` and is not retried.
- A background run uses the agent's sources' connections, as a foreground run does, and cannot take `--connection`.
- `runs` reads a local cache (7 days). A run started on another machine, or by a schedule, is not found there; find it with `ixora traces list --run-id <run_id>`. A run that `continue` sent through the queue, or that `routines trigger` or `tasks start` reported paused, is added to the cache.
- `--bypass-confirmations` must be set on `run`, and on a background run nothing approves until `runs <run_id> --watch` drives it. `--watch` cannot add the flag; without it, `--watch` stops at the first pause with exit `4`.
- Continuing a paused background run goes through the queue too: `continue` returns `status: PENDING` and the poll command instead of the result, even with `--stream`. Poll it with `runs <run_id>`.
