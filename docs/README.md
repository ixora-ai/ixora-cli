# ixora CLI documentation

`ixora` (npm package `@ibm/ixora`) installs and runs the local Ixora stack and drives a running Ixora instance. An *instance* is one AgentOS server: the API that hosts the agents. The pages below follow the three sections of `ixora --help`:

- **Management**: the local stack, the instance list, sign-in and access, roles, MCP clients, IBM i connections, toolkits, secrets, the audit trail, feature flags.
- **Development**: building agents and workspaces, and the skills bundle for your coding agent.
- **Runtime**: running agents, teams and workflows, and reading what they did.

## Start here

- [Getting started](getting-started.md): install the CLI, run `ixora stack install`, run your first agent.
- [Configuration](configuration.md): what lives in `~/.ixora/` and which files you may edit.
- [Global options](global-options.md): the flags every command takes, how the CLI picks an instance, environment variables, exit codes.
- [Output formats](output-formats.md): table, wide, JSON and compact output; field selection; scripting.
- [Troubleshooting](troubleshooting.md): error messages and their fixes.

## Management

- [Stack overview](stack/README.md): `ixora stack` and its pages.
  - [Install](stack/install.md): `stack install`, what it asks and writes, the bootstrap sign-in key and the vault key.
  - [Register](stack/register.md): `stack register`, the registry token for the private images on `ghcr.io`.
  - [Lifecycle](stack/lifecycle.md): `start`, `stop`, `restart`, `status`, `logs`, `upgrade`, `uninstall`, `version`.
  - [Instances](stack/systems.md): instances of every kind; `ixora instances` (`list`, `info`, `add`, `remove`, `default`) and `stack add`, `remove`, `list`.
  - [Profiles](stack/profiles.md): `--profile full|headless`, packs, database isolation.
  - [Configuration commands](stack/config.md): `stack config` (`show`, `set`, `edit`) and `stack packs` (`list`, `select`).
  - [Keyring secrets](stack/secrets.md): `stack secrets` and `stack config set --secret`, which keep `.env` values in the OS keyring.
- [Access](runtime/access.md): `login`, `logout`, `whoami`, `ui`, `users` (admin), `service-accounts` (alias `sa`).
- [Roles](runtime/roles.md): `roles` (`list`, `show`, `create`, `edit`, `delete`, `reset`, `scopes`), the named scope sets that users and service accounts hold.
- [MCP clients](runtime/mcp.md): `mcp add`, which mints a role-bound service account and prints the configuration for an MCP client (`claude-code`, `bob`, `langflow`, or `generic`).
- [Audit trail](runtime/audit.md): `audit` (`changes`, `decisions`, admin), who changed which role and what each request was allowed or denied.
- [Connections](runtime/connections.md): `connections` (`add`, `list`, `get`, `check`, `update`, `remove`, `default`), the stored IBM i sign-ons agents run under.
- [Toolkits](runtime/toolkits.md): `toolkits` (`add`, `list`, `get`, `update`, `remove`, `test`), the external MCP servers agents call, in personal or instance scope; header values are kept in the instance's vault.
- [Instance secrets](runtime/secrets.md): `secrets` (`set`, `list`, `remove`, admin), values such as integration API keys, stored in the instance's vault.
- [Features](features.md): `features` (`list`, `enable`, `disable`) and the `IXORA_FEATURE_<NAME>` override for the gated groups.

## Development

- [Explore](runtime/explore.md): `explore`, a read-only look at the IBM i as one of your connections (`schemas`, `tables`, `columns`, `related`, `describe`, `validate`, `sql`, `services`, `tool`).
- [Skills](skills.md): `skills` (`install`, `list`, `update`), the skills bundle for your coding agent.
- [Workspaces](workspace.md): `workspace` (`create`, `up`, `down`, `patch`, `restart`, `config`, `delete`). Gated: enable with `ixora features enable workspace`.

Custom agents are built with `agents init`, `diff`, `apply` and `bind`; see [`agents`](runtime/agents.md).

## Runtime

- [Runtime overview](runtime/README.md): instance targeting and shared conventions for these groups.
- [`chat`](runtime/chat.md): a chat screen for agents, teams and workflows, with inline tool approval; opens Ixora Assistant (the team `superagent`) by default. Needs a terminal.
- [`agents`](runtime/agents.md): `list`, `get`, `run`, `runs`, `continue`, `pending`, `resume`, `cancel`; `init`, `apply`, `diff`, `bind`, `versions`, `rollback`, `set-model`, `set-approval`, `delete`; `skills` (platform skills) and `toolsets`.
- [`teams`](runtime/teams.md): `list`, `get`, `set-model`, `run`, `runs`, `continue`, `resume`, `cancel`.
- [`workflows`](runtime/workflows.md): `list`, `get`, `run`, `runs`, `continue`, `resume`, `cancel`. Gated.
- [`traces`](runtime/traces.md): `list`, `get`, `stats`, `search`, `browse`.
- [`sessions`](runtime/sessions.md): `list`, `get`, `create`, `update`, `delete`, `delete-all`, `runs`, `compactions`, `browse`.
- [`memories`](runtime/memories.md): `list`, `get`, `create`, `update`, `delete`, `delete-all`, `topics`, `stats`, `optimize`.
- [`learnings`](runtime/learnings.md): `list`, `get`, `create`, `update`, `delete`, `users`, `delete-user`.
- [`knowledge`](runtime/knowledge.md): `upload`, `list`, `get`, `search`, `status`, `delete`, `delete-all`, `config`, `bases`.
- [`evals`](runtime/evals.md): `list`, `get`, `run`, `delete`. Gated.
- [`approvals`](runtime/approvals.md): `list`, `get`, `resolve`. Gated.
- [`schedules`](runtime/schedules.md): `list`, `get`, `create`, `update`, `delete`, `pause`, `resume`, `runs`, `get-run`, `trigger`. Gated.
- [`company`](runtime/company.md): `show`, `set`, `apply`; `products` (`list`, `get`, `create`, `update`, `delete`, `restore`), `sources` (`list`, `add`, `remove`), `routines` (`list`, `get`, `create`, `update`, `trigger`, `pause`, `resume`, `runs`, `archive`), `projects` (`list`, `get`, `create`, `update`, `approve`, `complete`, `cancel`, `delete`, `restore`), `tasks` (`list`, `get`, `create`, `update`, `accept`, `start`, `revise`, `review`, `complete`, `cancel`, `backlog`, `cancel-run`, `runs`, `files`, `file`, `delete`, `restore`), `notes` (`list`, `get`).
- [`metrics`](runtime/metrics.md): `get`, `refresh`, `refresh-status`.
- [`databases`](runtime/databases.md): `migrate`.
- [`registries`](runtime/registries.md): `list`.
- [`components`](runtime/components.md): `list`, `get`, `create`, `update`, `delete`, `restore`, `config`.
- [`models`](runtime/models.md): `list`, `add`, `remove`, the model catalog; `default`, the instance's default model; `providers` (`list`, `add`, `update`, `check`, `remove`), the model providers (admin).
- [`status`](runtime/status.md): who you are, what you can run and as whom, and what needs attention.
- [`health`](runtime/health.md): ping `/health` and report status, uptime and latency.
- [`docs`](runtime/docs.md): read the instance's HTTP API from `/openapi.json`.

Gated groups (`workflows`, `evals`, `approvals`, `schedules`, `workspace`) are off by default and hidden from `--help`. Turn one on with `ixora features enable <group>`.

## Maintainer notes

- [Error-message triage](error-message-triage.md): an internal audit of CLI error messages from May 2026. Not user documentation.

## Conventions in these pages

- `<required>` is a value you must give; `[optional]` may be left out.
- When a block shows output, the command line starts with `$`.
- `…` marks output shortened to fit.
- `ixora` in text means the installed binary (`npm install -g @ibm/ixora`).
