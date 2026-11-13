# `ixora chat`

A full-screen chat in your terminal. It streams agent, team, and workflow runs
with live output, renders tool calls, and asks you inline to approve tools that
need confirmation.

```bash
ixora chat                                       # Ixora Assistant, or a picker when the instance has none
ixora chat --agent                               # pick an agent
ixora chat --agent ibmi-agent--default
ixora chat --team ibmi-team--default
ixora chat --workflow <workflow_id>
ixora chat --agent ibmi-agent--default --session <session_id>   # resume a session
ixora chat --agent ibmi-agent--default --bypass-confirmations
```

`agents run` sends one message per command. `chat` keeps the conversation
open: each message runs against the active agent, team, or workflow in the same
session, and the transcript stays on screen.

---

## Terminal only

`chat` needs an interactive terminal on both stdin and stdout. Piping either
side exits `1`:

```text
$ echo "hi" | ixora chat --agent ibmi-agent--default
Error: 'ixora chat' requires an interactive terminal. For scripted runs use `ixora agents run`.
```

For scripts, CI, and automation, use [`ixora agents run`](agents.md#run-agent_id-message).
It has `--stream`, `--background`, `--bypass-confirmations`, and JSON output.

`chat` ignores `-o` and `--json`. It honors `--no-color` and `NO_COLOR`.

---

## Flags

| Flag | Effect |
|---|---|
| `--agent [id]` | Chat with this agent. Without an id, pick an agent. |
| `--team [id]` | Chat with this team. Without an id, pick a team. |
| `--workflow [id]` | Run this workflow. Without an id, pick a workflow. |
| `--session <id>` | Resume a session. Its earlier runs load into the transcript. |
| `--bypass-confirmations` | Approve every tool that needs confirmation, with no prompt. For demos and trusted runs. |

`--agent`, `--team`, and `--workflow` exclude each other. Without any of them,
chat opens Ixora Assistant (the team `superagent`) when the instance serves it, and
the picker otherwise. `--session` alone always opens the picker: a session
resumes under the agent, team, or workflow you choose there, so choose the one
that created it. An unknown id exits `1` with a not-found error that names the
list command (`ixora agents list`, `ixora teams list`, or
`ixora workflows list`).

The [instance-targeting flags](../global-options.md) apply: `--instance`,
`--url`, `--key`, `--timeout`, `--no-color`.

---

## Picking an instance

`chat` resolves its instance in the [same order as every runtime
command](README.md#targeting-an-instance): `--url`, then `--instance`, then the
configured default, then the only available instance. One difference: when two
or more instances are available and no default decides, `chat` asks you to
pick one instead of failing. The configured default is listed first.
Cancelling the prompt (`Ctrl+C` or `Esc`) exits with code `130`.

---

## The picker

A tabbed picker opens in place of the input line when you pass `--agent`,
`--team`, or `--workflow` without an id (starting on that tab), or when you run
`ixora chat` with no flag on an instance without Ixora Assistant or with only
`--session`. It lists the
agents, teams, and workflows on the instance.

- Type to search.
- `Tab` switches between agents, teams, and workflows.
- `Enter` picks. `Esc` cancels.

Switch later without leaving chat with `/agents`, `/teams`, or `/workflows`.
The session and instance pickers work the same way.

---

## Slash commands

Type `/` at the start of the input line to autocomplete.

| Command | Effect |
|---|---|
| `/agents [id]` | List agents, or switch to one. |
| `/teams [id]` | List teams, or switch to one. |
| `/workflows [id]` | List workflows, or switch to one. |
| `/sessions [id]` | List sessions, or resume one. |
| `/new` | Start a new session. |
| `/clear` | Clear the screen and start a new session. |
| `/instance [name]` | Show or switch the instance. |
| `/status` | Show the instance, the active agent, team, or workflow, and the session. |
| `/tools` | List the active agent's or team's tools. Tools that need confirmation are flagged. |
| `/help` | List the commands. |
| `/exit` | Leave chat. |

---

## Screen and keys

- Your messages render on a full-width grey bar.
- Tool calls render as tinted sections: the call, the tail of its output, and
  its duration.
- The status bar under the input line shows the connected agent, team, or
  workflow and the instance on the left. On the right it shows the session's
  token totals (`↑input ↓output`) and the model.

| Key | Effect |
|---|---|
| `Enter` | Send the message. |
| `Esc` | Cancel the run in progress. The stream stops and the run is cancelled on the server. Chat stays open. |
| `Ctrl+C` | Clear the input line. Press twice within one second to leave chat. |

---

## Tool confirmations

Some tools pause a run until you approve them: `validate_and_run_sql`,
`run_cl`, and `run_write_tool` (see [`agents.md`](agents.md#when-the-agent-pauses-for-approval)).
`chat` shows the tool name and arguments above the input line, with long
arguments cut to a preview. The transcript stays visible. For each tool, pick:

- **Approve**: run the tool.
- **Reject**: do not run it.
- **Reject with note**: do not run it, and tell the agent why. The note becomes
  `confirmation_note`.
- **Approve all**: approve this tool and every other tool in the same pause.
  Shown only when the pause holds several tools.

A rejection still reaches the agent. The run always continues with your
decision (`confirmed: false`, plus the note), so the agent can adapt instead of
the run staying paused. With `--bypass-confirmations`, every such tool is
approved and no prompt appears.

A pause that needs something other than a confirmation (user input, or an
external approval) cannot be answered in chat. The run stays paused, and chat
names the `continue` command and `ixora approvals list` to resolve it with.

### When Ixora Assistant hands off work

Ixora Assistant runs other agents and teams as separate runs. When one of them
pauses for a tool confirmation, the approval appears in Ixora Assistant's
conversation, as a prompt for its tool `continue_paused_run`. The tool's
`calls` argument holds the agent's pending calls (tool name and arguments, such
as the SQL statement).

- **Approve** runs the pending calls. Ixora Assistant answers with the agent's
  result in the same conversation. A new pause prompts again.
- **Reject** or **Reject with note** ends the pending calls without running
  them, and Ixora Assistant passes the note to the agent.
- What runs is the call the agent is paused on. If `calls` does not match it,
  nothing runs. `--bypass-confirmations` approves `continue_paused_run` with no
  prompt.
- Only the conversation that started the agent's run can approve it. A paused
  workflow, or a call that waits for input or an admin's approval, cannot be
  approved here.
- If a pending call is still waiting after you reject, ask Ixora Assistant in
  the same conversation to reject it.

For scripts, `ixora teams run superagent` exits `4` at the same approval. See
[`teams.md`](teams.md#approve-a-run-ixora-assistant-handed-off).

---

## Sessions

Each chat threads its runs through one session, so the agent or team keeps the
conversation context.

- `--session <id>` resumes a session at startup and replays its earlier runs.
- `/new` starts a new session.
- `/sessions` lists sessions. `/sessions <id>` resumes one.
- `/status` shows the current session id. Inspect it later with
  `ixora sessions runs <id>`.

---

## Teams and workflows

- **Teams** show each member's output and tool calls in a block under that
  member's name. A member's tool that needs confirmation pauses the team run
  and prompts inline, as for an agent. The decisions go back in the team run's
  `requirements` field, the same shape
  [`teams continue --requirements`](teams.md#continue-team_id-run_id-message) takes.
- **Workflows** run once per message. Each message starts a new workflow run,
  shown step by step (started, output, completed). Workflow runs do not share
  conversation context. `chat --workflow` works while the `workflows` command
  group is disabled.

---

## See also

- [`agents.md`](agents.md): `agents run`, the scriptable counterpart, and how paused runs continue
- [`teams.md`](teams.md), [`workflows.md`](workflows.md): the run commands behind chat
- [`sessions.md`](sessions.md): the sessions chat creates
- [`../global-options.md`](../global-options.md): instance-targeting flags
