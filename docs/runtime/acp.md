# `ixora acp`

`ixora acp` serves one agent or team to an editor or tool that speaks the Agent Client Protocol (ACP), such as Zed, a JetBrains IDE, or the `acpx` command-line client. The client starts the command and exchanges ACP messages with it over stdin and stdout. Each prompt becomes a run on the instance, made with the CLI's stored sign-in, so it runs as you, exactly like `ixora agents run`.

```bash
ixora acp --agent <agent_id>
ixora acp --team <team_id>
```

Give exactly one of `--agent` or `--team`. The global options choose the instance as they do for any command; see [`global-options.md`](../global-options.md). Sign in first with `ixora login`.

---

## Connect a client

`acpx` takes the command with `--agent`:

```bash
acpx --agent 'ixora acp --agent ibmi-agent' exec 'List the libraries that start with ACME'
```

For persistent sessions, name the agent in `~/.acpx/config.json` (or `.acpxrc.json` in a project), then prompt it by name:

```json
{ "agents": { "ixora": { "command": "ixora acp --agent ibmi-agent" } } }
```

```bash
acpx ixora sessions new
acpx --approve-all ixora 'Which jobs in QBATCH use the most CPU?'
```

Zed reads custom agents from `agent_servers` in its `settings.json`:

```json
{
  "agent_servers": {
    "Ixora": { "type": "custom", "command": "ixora", "args": ["acp", "--agent", "ibmi-agent"] }
  }
}
```

To target an instance other than the default, add `-i <instance>` to the arguments, such as `["-i", "prod", "acp", "--agent", "ibmi-agent"]`.

## Approvals

The agent's approval mode on the instance decides whether a tool call waits for approval; the client decides how to answer. `ixora acp` has no approval setting of its own.

- **Confirm mode.** When a run pauses on a confirmation-required tool, such as `run_cl` or `validate_and_run_sql`, the client receives a permission request that shows the full statement or command. The request offers three options: **Allow once**, **Allow `<tool>` for this session**, and **Reject**. A rejection is sent back to the run, so the run finishes instead of waiting.
- **Allow for this session.** This option approves the same tool for the rest of the ACP session without asking again. It lasts as long as the `ixora acp` process and applies to that one session only.
- **Bypass mode.** An agent set to `bypass` with [`agents set-approval`](agents.md) runs its confirmation-required tools without pausing, so the client is not asked about them. A `bypass` set by the agent's owner covers only the owner's runs. A call that needs an administrator's approval still pauses.
- **The client's own policy.** `acpx` approves reads and searches by default (`--approve-reads`); `--approve-all` approves every request, and `--deny-all` rejects every one. `ixora acp` labels every confirmation-required tool as `execute`, never as a read, so the default policy never approves a write on its own.
- **acpx asks only in a terminal.** `acpx … exec` run in a terminal asks you about a request its policy does not cover. A persistent session (`acpx ixora '…'`) runs its prompts in a background process that has no terminal, so acpx rejects those requests without asking, and the agent reports the call as declined. Pass `--approve-all`, or a `--permission-policy`, with each prompt to such a session.
- **An administrator's approval.** A call that needs an administrator's approval is not decided in the client. The run stays paused and the client shows a message; send another message after the approval and the run continues.

A run that pauses for input other than a confirmation, such as a form to fill in, stays paused. The client shows the run ID; answer it with `ixora agents continue` or `ixora teams continue`.

## Sessions

Each ACP session is one session on the instance, with the same ID, so `ixora sessions list` shows it and its history carries across prompts.

- **Load.** A client can reopen an earlier session (`session/load`). `ixora acp` replays its messages and tool calls. When an agent session's last run is still paused on a confirmation, the next prompt asks about it first, then continues it.
- **List.** A client can list your sessions with this agent or team (`session/list`), newest first.
- **Cancel.** Cancelling a prompt in the client cancels the run on the instance.

## Model

For an agent, the client shows a **Model** selector with **Agent default** and the instance's model catalog (`ixora models list`). A choice other than **Agent default** applies to each run in that session and changes nothing on the instance. Teams have no selector.

## What the client sends that `ixora acp` ignores

- **The working directory.** Tools run on the instance and its databases, not on your machine, so the directory the client sends is not used.
- **The client's MCP servers.** The instance's own tools and toolkits serve the agent. Configure external MCP servers with [`toolkits`](toolkits.md).
- **Images and audio.** `ixora acp` accepts text, links, and embedded text files. It turns an embedded file into a fenced block in the message.

## Errors

- A wrong `--agent` or `--team`, an unreachable instance, or an expired sign-in prints an error on stderr before the client connects, and the command exits `1`.
- stdout carries ACP messages only. Every message for a person, such as `ixora acp: serving agent ibmi-agent from local`, goes to stderr.
