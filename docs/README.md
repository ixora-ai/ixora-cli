# ixora CLI documentation

`ixora` (npm package `@ibm/ixora`) drives a running Ixora instance. Ixora is an open source, self-hostable agent runtime for databases, including IBM i. An *instance* is one AgentOS server: the API that hosts the agents. It runs on this machine from a release's compose file (local) or elsewhere (remote); the CLI never starts or stops it. The pages below follow the three sections of `ixora --help`:

- **Management**: the instance list, sign-in and access, roles, MCP clients, database connections, toolkits, secrets, interfaces, the audit trail, feature flags.
- **Development**: building agents, and the skills bundle for your coding agent.
- **Runtime**: running agents, teams and workflows, and reading what they did.

## Start here

- [Getting started](getting-started.md): install the CLI, connect to an instance, run your first agent.
- [Run Ixora locally](local-instance.md): start an instance from a release with Docker or Podman, then register it.
- [Configuration](configuration.md): what lives in `~/.ixora/` and which files you may edit.
- [Global options](global-options.md): the flags every command takes, how the CLI picks an instance, environment variables, exit codes.
- [Output formats](output-formats.md): table, wide, JSON and compact output; field selection; scripting.
- [Troubleshooting](troubleshooting.md): error messages and their fixes.

## Management

- [Instances](instances.md): `instances` (`list`, `info`, `add`, `remove`, `default`), the local/remote label, and which instance a command targets.
- [Access](runtime/access.md): `login`, `logout`, `whoami`, `ui`; `users` (`list`, `invite`, `role`, `edit`, `disable`, `enable`, `reset`, `remove`; admin); `service-accounts`, alias `sa` (`create`, `role`, `list`, `revoke`, `rotate`).
- [Control plane](runtime/control-plane.md): `control-plane` (`connect`, `status`, `disconnect`; admin), sign-in from os.agno.com as your own Ixora user.
- [Roles](runtime/roles.md): `roles` (`list`, `show`, `create`, `edit`, `delete`, `reset`, `scopes`), the named scope sets that users and service accounts hold.
- [MCP clients](runtime/mcp.md): `mcp add`, which mints a role-bound service account and prints the configuration for an MCP client (`claude-code`, `bob`, `langflow`, or `generic`); `mcp tools` (`add`, `list`, `update`, `remove`, `builtin`), which publishes agents and teams as named tools.
- [Audit trail](runtime/audit.md): `audit` (`changes`, `decisions`, admin), who changed which role and what each request was allowed or denied.
- [Connections](runtime/connections.md): `connections` (`add`, `list`, `get`, `check`, `update`, `remove`), the stored database connections (IBM i, Postgres, MySQL, SQLite, and other Toolbox types) that agents' sources run on.
- [Toolkits](runtime/toolkits.md): `toolkits` (`add`, `list`, `get`, `update`, `remove`, `test`), the external MCP servers agents call, in personal or instance scope; header values are kept in the instance's vault.
- [Instance secrets](runtime/secrets.md): `secrets` (`set`, `list`, `remove`, admin), values such as integration API keys, stored in the instance's vault.
- [Interfaces](runtime/interfaces.md): `interfaces` (`add slack`, `list`, `remove slack`, admin), the Slack bots that let people message an agent or team.
- [Features](features.md): `features` (`list`, `enable`, `disable`) and the `IXORA_FEATURE_<NAME>` override for the gated groups.

## Development

- [Explore](runtime/explore.md): `explore`, a look at a database as one of your connections while you build an agent (`schemas`, `tables`, `columns`, `related`, `describe`, `validate`, `sql`, `services`, `tool`).
- [Skills](skills.md): `skills` (`install`, `list`, `update`), the skills bundle for your coding agent.

Custom agents are built with `agents init`, `diff` and `apply`, and teams of them with `teams apply`; see [`agents`](runtime/agents.md) and [`teams`](runtime/teams.md).

## Runtime

- [Runtime overview](runtime/README.md): instance targeting and shared conventions for these groups.
- [`chat`](runtime/chat.md): a chat screen for agents, teams and workflows, with inline tool approval; opens Ixora Assistant (the team `superagent`) by default. Needs a terminal.
- [`agents`](runtime/agents.md): `list`, `get`, `run`, `runs`, `continue`, `pending`, `resume`, `cancel`; `init`, `apply`, `diff`, `sources`, `call`, `prebuilt`, `inspect`, `versions`, `rollback`, `set-model`, `set-approval`, `delete`; `skills` (`push`, `list`, `get`, `delete`: platform skills) and `toolsets` (`list`, `get`).
- [`teams`](runtime/teams.md): `apply`, `diff`, `create`, `delete`, `list`, `get`, `set-model`, `run`, `runs`, `continue`, `resume`, `cancel`, `compact`.
- [`acp`](runtime/acp.md): serve an agent or team to an Agent Client Protocol client, such as Zed or `acpx`, over stdio.
- [`workflows`](runtime/workflows.md): `list`, `get`, `run`, `runs`, `continue`, `resume`, `cancel`. Gated.
- [`traces`](runtime/traces.md): `list`, `get`, `stats`, `search`, `browse`.
- [`sessions`](runtime/sessions.md): `list`, `get`, `create`, `update`, `delete`, `delete-all`, `runs`, `compactions`, `browse`.
- [`memories`](runtime/memories.md): `list`, `get`, `create`, `update`, `delete`, `delete-all`, `topics`, `stats`, `optimize`.
- [`learnings`](runtime/learnings.md): `list`, `get`, `create`, `update`, `delete`, `users`, `delete-user`, `knowledge`, `promote`.
- [`filesystems`](runtime/filesystems.md): `list`, `files`, `entries`, `read`, `search`, `stores`, `private`, `public`.
- [`knowledge`](runtime/knowledge.md): `upload`, `list`, `get`, `search`, `status`, `delete`, `delete-all`, `config`, `bases`.
- [`evals`](runtime/evals.md): `list`, `get`, `run`, `delete`. Gated.
- [`approvals`](runtime/approvals.md): `list`, `get`, `resolve`. Gated.
- [`schedules`](runtime/schedules.md): `list`, `get`, `create`, `update`, `delete`, `pause`, `resume`, `runs`, `get-run`, `trigger`. Gated.
- [`company`](runtime/company.md): `show`, `set`, `apply`; `goals` (`list`, `get`, `create`, `update`, `delete`, `restore`), `sources` (`list`, `add`, `update`, `remove`, `restore`), `routines` (`list`, `get`, `create`, `update`, `trigger`, `pause`, `resume`, `runs`, `archive`, `restore`), `projects` (`list`, `get`, `create`, `update`, `approve`, `complete`, `cancel`, `delete`, `restore`), `tasks` (`list`, `get`, `create`, `update`, `accept`, `answer`, `start`, `revise`, `review`, `complete`, `cancel`, `backlog`, `cancel-run`, `runs`, `files`, `file`, `delete`, `restore`, `context` (`list`, `add`, `remove`)), `attention` (`list`, `counts`).
- [`metrics`](runtime/metrics.md): `get`, `refresh`, `refresh-status`.
- [`databases`](runtime/databases.md): `migrate`.
- [`registries`](runtime/registries.md): `list`.
- [`components`](runtime/components.md): `list`, `get`, `create`, `update`, `delete`, `restore`; `config` (`list`, `create`, `update`, `delete`).
- [`models`](runtime/models.md): `list`, `add`, `remove`, the model catalog; `default`, the instance's default model; `providers` (`list`, `add`, `update`, `check`, `remove`), the model providers (admin).
- [`status`](runtime/status.md): who you are, what you can run and on which connections, and what needs attention.
- [`health`](runtime/health.md): ping `/health` and report status, uptime and latency.
- [`docs`](runtime/docs.md): `list`, `show`, `spec`, the instance's HTTP API from `/openapi.json`.

Gated groups (`workflows`, `evals`, `approvals`, `schedules`) are off by default and hidden from `--help`. Turn one on with `ixora features enable <group>`.

## Conventions in these pages

- `<required>` is a value you must give; `[optional]` may be left out.
- When a block shows output, the command line starts with `$`.
- `…` marks output shortened to fit.
- `ixora` in text means the installed binary (`npm install -g @ibm/ixora`).
