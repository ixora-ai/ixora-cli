# `ixora mcp`

Every instance serves MCP (the Model Context Protocol) at `<api-url>/mcp`, over streamable HTTP. An MCP client connected to it can run the instance's agents, teams, and workflows and read sessions. `ixora mcp add` connects a client: it mints a service account that holds a role and prints the client's configuration. `ixora mcp tools` chooses which agents and teams clients see as tools of their own.

```bash
ixora mcp add <client> [--role <role>] [--name <account>] [--server <key>] [--allow-privileged] [--expires-in-days <n> | --never-expires]
```

| `<client>` | Prints |
|---|---|
| `claude-code` | A `claude mcp add --transport http …` command |
| `bob` | A `mcpServers` JSON block for IBM Bob's `.bob/mcp.json` |
| `langflow` | A `mcpServers` JSON block for Langflow's MCP server import |
| `generic` | The URL, transport, and header, for any other client |

`ixora instances info` prints the instance's MCP URL.

---

## `add <client>`

```bash
ixora mcp add claude-code --role mcp-client -i prod
```

```text
Success: Created service account mcp-claude-code-devuser (role mcp-client, 8 scopes), expires 2026-12-31 00:09 UTC.
The configuration below holds its token, shown once.
Run the command to add the server to Claude Code.
claude mcp add --transport http ixora https://ixora-api.example.com/mcp --header "Authorization: Bearer agno_pat_5vNq3XkR9tLm2WcY7bP0dJ4hF8sA1gE6uZ3iO5nK7qT"
The account runs as sa:mcp-claude-code-devuser, role mcp-client; an agent it runs uses the agent's own connections. Rotate: `ixora sa rotate mcp-claude-code-devuser`. Revoke: `ixora sa revoke mcp-claude-code-devuser`.
```

| Flag | Purpose |
|---|---|
| `--role <role>` | The role the account holds; see [`roles list`](roles.md#list). With no `--role`, a terminal asks you to choose |
| `--name <account>` | The service account's name. Default: `mcp-<client>-<you>`, with `.` in your name replaced by `-` and the whole name cut to 63 characters, such as `mcp-claude-code-devuser` |
| `--server <key>` | The server's key in the client configuration. Default: the name the instance gives its MCP server, else `ixora` |
| `--allow-privileged` | Allow a role that grants write, delete, or `service_accounts` scopes |
| `--expires-in-days <n>` | Lifetime of the token, 1 to 3650 days; default 90 |
| `--never-expires` | The token never expires |

- **Output.** The configuration, with the token inline, goes to stdout alone, followed by one newline. Everything else goes to stderr: what was minted, where to put the configuration, that the token is shown once, and how to rotate or revoke the account. `ixora mcp add … > file` and `… | pbcopy` hold only the configuration.
- **The token is shown once.** Nothing is written to disk, and no later response shows it. To get a new one, run `ixora sa rotate <account>`: the old token stops working.
- **`-o json` or `--json`** prints one object and nothing on stderr: `{client, server, url, service_account, token, config}`. `config` is the text that table output prints to stdout. A pipe alone keeps the text form.
- **The account.** It is an ordinary [service account](access.md#service-accounts-sa) named `--name`, owned by you, that holds the role. It runs as `sa:<name>`, with its own sessions, memories, and traces. List, rotate, and revoke it with `ixora sa list`, `sa rotate`, and `sa revoke`.
- **What the client reaches.** Within the role, the account lists and runs every published agent, team, and workflow, yours and the instance's included, as `sa:<name>`. It changes only what it creates. Its sessions are its own.
- **Database access.** An agent the client runs uses the agent's own connections: each source runs on the connection the agent was applied with, as it does for every caller. A service account cannot run an agent on other connections.
- **The role is the ceiling.** The client can do only what the role's scopes allow, and only within your own role. `403 role_exceeds_owner` means the role grants a scope yours does not.
- **No admin tokens.** A role that holds `agent_os:admin` is refused before anything is minted: `` `ixora mcp add` does not mint admin tokens: the client config would hold a standing admin credential. Pick another role, or mint one yourself with `ixora sa create`. `` An admin's role is not offered in the picker.
- **A privileged role.** When the role grants write or delete scopes and you did not pass `--allow-privileged`, a terminal asks `Role <role> grants write or delete scopes (<n>). Grant them to <account>?`. A no prints `Nothing changed.` and exits `0`. Without a terminal, the instance refuses (`400 privileged_scopes`) and the CLI adds `Re-run with --allow-privileged.`
- **No `--role`, no terminal.** ``Pass --role <role>. List roles with `ixora roles list`.`` The command fails before any request. A redirected stdout counts as no terminal for the picker, so pass `--role` when you write to a file.
- **The server key.** The CLI reads the instance's public server card, `GET <api-url>/mcp/server-card`, with no credential and a 5 second limit. The card's `title` is the server's name: `ixora`, or `ixora-<name>` for an instance with another name. A card that cannot be read, or has no title, gives `ixora`. The CLI reads the card before it mints, so nothing can fail between creating the token and printing it.
- **An existing account.** `409 service_account_exists` prints ``<name> exists. Rotate its token with `ixora sa rotate <name>` (the old token stops working), or pass --name.`` A name that another user's account has held prints `<name> belongs to another user. Pass --name <account>.`

### Client configurations

`claude-code`:

```text
claude mcp add --transport http ixora https://ixora-api.example.com/mcp --header "Authorization: Bearer agno_pat_…"
```

`bob`. Merge the server into `.bob/mcp.json` under `mcpServers`. Do not replace the file: other servers live there.

```json
{
  "mcpServers": {
    "ixora": {
      "type": "http",
      "url": "https://ixora-api.example.com/mcp",
      "headers": {
        "Authorization": "Bearer agno_pat_…"
      }
    }
  }
}
```

`langflow`. Import it as an MCP server. Langflow times a tool call out after 30 seconds, so a client flow leaves `background` on in `run_agent` and `run_team`, and reads a run that takes longer with `get_run`.

```json
{
  "mcpServers": {
    "ixora": {
      "url": "https://ixora-api.example.com/mcp",
      "headers": {
        "Authorization": "Bearer agno_pat_…"
      }
    }
  }
}
```

`generic`:

```text
URL: https://ixora-api.example.com/mcp
Transport: streamable HTTP
Header: Authorization: Bearer agno_pat_…
```

A card title with a space or another character a shell would split is quoted in the `claude-code` command.

---

## Publish agents as tools

```bash
ixora mcp tools add --agent <id> | --team <id> [--as <tool>] [--description <text>]
ixora mcp tools list [--all]
ixora mcp tools update <tool> [--as <tool>] [--description <text>]
ixora mcp tools remove [tool]
ixora mcp tools builtin on|off
```

A published agent or team is a tool of its own on `/mcp`, next to `run_agent`. A client's model chooses it by its name and description and sends only a message, with no agent id to look up.

```bash
ixora mcp tools add --agent order-holds --as explain_order_hold \
  --description 'Explains why a customer order is on hold. Give it an order number.'
```

```text
Success: Published agent order-holds as the MCP tool explain_order_hold on local. A client sees it when its role can run the agent.
```

| Command | Does |
|---|---|
| `add` | Publishes one agent (`--agent`) or team (`--team`). `--as` names the tool; the default is the id. `--description` is what the client reads to choose the tool; the default is the agent's or team's own description |
| `list` | The published tools you can run. `--all` adds the built-in tools. A table ends with whether the built-in tools are on |
| `update` | Renames the tool or changes its description. `--description ''` shows the agent's or team's own again |
| `remove` | Withdraws the tool. The agent or team stays. With no name, a terminal asks you to choose |
| `builtin on\|off` | Serves or hides the built-in tools for every client of the instance (admin) |

- **A tool's arguments.** `message`; `background`, as on `run_agent`; and `session_id`, to go on from an earlier result.
- **Who publishes.** The owner of the agent or team, or an admin. Each agent or team has at most one tool. Only a published version can be a tool, and a built-in component such as Ixora Assistant cannot.
- **Who sees it.** A client whose role can run the agent (`agents:run`, or `agents:<id>:run`). Publishing grants nothing: the role still decides. `list` follows the same rule. Give the role the `:read` scope too: `get_run`, which returns a run longer than 20 seconds, needs both.
- **No restart.** A change applies to a client's next request. A client that keeps its tool list, such as Claude Code, shows it after it reconnects.
- **The tool follows the agent.** It runs the agent's current version. Deleting the agent or team deletes its tool.
- **Tool names.** At most 64 letters, digits, `-` and `_`, starting with a letter or `_`, and not the name of a built-in tool.
- **`builtin off`.** Clients see only the published tools, and `get_run`, `continue_run`, and `cancel_run`, which then work only on runs of published agents and teams. It changes what every client is offered. It does not take a scope away: a token whose role can run other agents still can over the HTTP API.

---

## Roles for MCP clients

An MCP client needs a role of its own. `member` holds far more than a client does, so an admin defines a narrow one once, and anyone who holds those scopes uses it:

```bash
ixora roles create mcp-client \
  --scope config:read --scope agents:read --scope agents:run \
  --scope teams:read --scope teams:run \
  --scope workflows:read --scope workflows:run --scope sessions:read \
  --description 'MCP clients that run agents and teams' -i prod
ixora mcp add claude-code --role mcp-client -i prod
```

Each tool checks the account's scopes:

| Tool | Scopes it needs |
|---|---|
| `get_agentos_config` | `config:read` |
| `run_agent` | `agents:run` |
| `run_team` | `teams:run` |
| A published tool | `agents:run` or `teams:run`, or the `:run` scope of that one agent or team |
| `run_workflow` | `workflows:run` |
| `continue_run`, `cancel_run` | the `:run` scope of the run's kind |
| `get_sessions`, `get_session_runs` | `sessions:read` |
| `get_run` | the `:read` and `:run` scopes of the run's kind |

- A role scoped to one agent needs `config:read`, `agents:order-holds:read`, and `agents:order-holds:run`. The client can then run only that agent, and `get_agentos_config` lists only that agent.
- `agents:read`, `teams:read`, and `workflows:read` let `get_agentos_config` list agents, teams, and workflows. `agents:read` and `teams:read` also let the client poll background runs.
- A call the role does not cover is refused. `ixora audit decisions` records it.

---

## What the client sees

- **Nine tools.** `get_agentos_config` lists the agents, teams, and workflows the account can read, with their ids. `run_agent`, `run_team`, and `run_workflow` run one. `get_run` returns the result of a run. `continue_run` and `cancel_run` resume a paused run or cancel one. `get_sessions` and `get_session_runs` read the account's sessions.
- **The `background` parameter.** `run_agent` and `run_team` run in the background by default. The call returns the result when the run ends within about 20 seconds. A longer run returns status `RUNNING` with its ids, and `get_run` waits for the result. With `background=false`, the call waits until the run ends.
- **MCP Tasks.** A client that supports them gets a background run of an agent or a team as a task.
- **Instructions.** The server sends the client a short instruction text: call `get_agentos_config` first, call `get_run` while a run is `RUNNING`, resolve a `PAUSED` run's requirements and call `continue_run`, and where database tools run.
- **A paused run.** A run that reaches free-form SQL, a CL command, or a write tool pauses. When an agent's or a team's run pauses during the call, a client that supports elicitation asks you. The question holds the whole call, and a client can fold a long one on screen. In any other case the call returns status `PAUSED` with the pending call. The client resumes it with `continue_run`, and decides whether to ask you first.
- **The agents' database tools are not exposed.** An agent calls them for you.
- **The server card.** `curl <api-url>/mcp/server-card` lists the tools without a token.
- **Authentication.** Every request needs `Authorization: Bearer <token>`. Without it, the endpoint answers `401`. On an instance with authentication off (`IXORA_AUTH=none`, local development only), `mcp add` fails with `409 auth_disabled`.
- **The host name.** The bearer token protects the endpoint on whatever host name clients use. There is no host allow-list.

---

## Errors

| Message | Status and id | Fix |
|---|---|---|
| ``Pass --role <role>. List roles with `ixora roles list`.`` | none | Pass `--role`, or run in a terminal |
| `` `ixora mcp add` does not mint admin tokens: … `` | none | Use a role without `agent_os:admin` |
| ``No role '<name>'. List roles with `ixora roles list`.`` | `404 role_not_found` | Check the name. A member cannot see roles beyond those they can grant and their own |
| `Role '<role>' grants scopes <you>'s role does not: <list>.` | `403 role_exceeds_owner` | Choose a role within yours |
| `Role '<role>' grants privileged scope(s): <list>. …` | `400 privileged_scopes` | Add `--allow-privileged` |
| ``<name> exists. Rotate its token with …`` | `409 service_account_exists` | Rotate it, or pass `--name` |
| `<name> belongs to another user. Pass --name <account>.` | `409 service_account_name_taken` | Pass `--name` |
| `A member's service account expires within 90 days: …` | `403 service_account_lifetime` | A member's `--expires-in-days` is at most 90, and `--never-expires` is for admins |
| ``Give the agent or team to publish: --agent <id> or --team <id> …`` | none | Pass one of them to `mcp tools add` |
| `Published agent '<id>' not found. …` | `404 agent_not_found`, `team_not_found` | Check the id with `ixora agents list`. A draft must be published first |
| `MCP tool '<tool>' not found. …` | `404 mcp_tool_not_found` | Check the name with `ixora mcp tools list` |
| `… is already published as '<tool>'.` | `409 mcp_tool_exists` | Change that tool with `mcp tools update` |
| `An MCP tool named '<tool>' already exists.` | `409 mcp_tool_name_taken` | Pass another `--as` |
| `The agent '<id>' has no description. …` | `422 description_required` | Pass `--description` |
