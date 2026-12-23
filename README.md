# ixora

The CLI for Ixora, an open source, self-hostable agent runtime for databases, including IBM i. It drives a running Ixora instance, local or remote: agents, teams, database connections, sessions, traces, and more. It does not start or stop instances: a local one runs from a release's compose file with Docker or Podman ([Run Ixora locally](docs/local-instance.md)).

> [!TIP]
> Full documentation is in [`docs/`](docs/README.md). Start with [Getting started](docs/getting-started.md).

## Install

```sh
npm install -g @ibm/ixora
```

To run without a global install: `npx @ibm/ixora <command>`.

Requirements:

- Node.js 22 or later
- An Ixora instance, or Docker or Podman with Compose to run one locally
- An API key for a model provider: Anthropic, OpenAI, Google, or a custom API provider such as DeepSeek or xAI. OpenAI-compatible servers may need none.
- A database for agents to work on, and a login for them to use: an IBM i running the [Mapepire](https://mapepire-ibmi.github.io/) server (port 8076), or Postgres, MySQL, SQLite, or another source type of [MCP Toolbox for Databases](https://github.com/googleapis/genai-toolbox). IBM i, Postgres, MySQL, and SQLite are verified end to end; the other Toolbox types are not verified

## Quick start

Start a local instance with Docker or Podman ([Run Ixora locally](docs/local-instance.md)), or get an invite code for a remote one. Then:

```sh
ixora instances add --id local --agentos-url http://127.0.0.1:18000 --invite   # register it and sign in
ixora models providers add anthropic                         # store a model provider key (admin)
ixora models default anthropic:claude-sonnet-4-6             # the model agents run on
ixora connections add shop --type postgres --host db.example.com --port 5432 --database shop --user devuser   # store a database login; prompts for the password
ixora agents init agents/order-status --source-type postgres  # a starter agent.yaml with one source, main
ixora agents apply agents/order-status --connection main=shop  # run its source on the stored connection
ixora agents run order-status 'Which tables hold orders?'
```

For an IBM i, store the connection with `--type ibmi` and start from `ixora agents init <dir> --source-type ibmi`:

```sh
ixora connections add devuser@acmedev --type ibmi --host acmedev.example.com --user DEVUSER
ixora agents init agents/order-holds --source-type ibmi
ixora agents apply agents/order-holds --connection main=devuser@acmedev
```

`ixora connections add` prompts for the password and stores it encrypted on the instance; for an IBM i it also shows the Mapepire server's TLS certificate for you to trust. See [Getting started](docs/getting-started.md).

## Commands

`ixora --help` lists every group. Each group has a page in [`docs/`](docs/README.md).

### Management

| Command | Description |
|---|---|
| `instances list\|info\|add\|remove\|default` | List, inspect, register, and target instances, each labeled local or remote |
| `whoami` | Show who the CLI is signed in as: user or service account, role, scopes |
| `login` / `logout` | Sign in with a password or one-time code (stores a sign-in key) / revoke the sign-in key |
| `ui` | Open the web UI signed in as you (single-use link, valid 60 s) |
| `users list\|invite\|role\|edit\|disable\|enable\|reset\|remove` | Manage the people who sign in (admin) |
| `control-plane connect\|status\|disconnect` | Let people signed in to os.agno.com use the instance as their own Ixora user (admin) |
| `roles list\|show\|create\|edit\|delete\|reset\|scopes` | Define roles, the named scope sets users and service accounts hold; `list`, `show` and `scopes` are open to everyone, the rest need admin |
| `service-accounts` (`sa`) `create\|role\|list\|revoke\|rotate` | Manage service accounts: `agno_pat_` tokens that hold a role, for scripts, CI, and products |
| `mcp add <client>` | Connect an MCP client (`claude-code`, `bob`, `langflow`, `generic`): mint a service account that holds a role and print the client's configuration |
| `mcp tools add\|list\|update\|remove\|builtin` | Publish agents and teams as named tools for MCP clients, and turn the built-in tools on or off (admin) |
| `connections add\|list\|get\|check\|update\|remove` | Stored database connections (IBM i, Postgres, MySQL, SQLite, …), personal or instance-wide; secrets kept in the instance vault, an IBM i certificate pinned |
| `toolkits add\|list\|get\|update\|remove\|test` | External MCP servers agents call (data leaves the instance), in personal or instance scope; header values kept in the instance vault |
| `secrets set\|list\|remove` | Instance secrets such as integration API keys, stored in the vault (admin; applied at restart) |
| `interfaces add slack\|list\|remove slack` | Slack bots that let people message an agent or team; credentials kept in the vault (admin; applied at restart) |
| `audit [changes\|decisions]` | Read the instance's audit trail: role and assignment changes, and what each request was allowed or denied (admin) |
| `features list\|enable\|disable` | Turn gated command groups on or off |

### Development

| Command | Description |
|---|---|
| `explore schemas\|tables\|columns\|related\|describe\|validate\|sql\|services\|tool` | Read a database as one of your connections (`-c <connection>`, required) while building agents: an IBM i read-only, a Toolbox type within the login's grants |
| `skills install\|list\|update` | Install the Ixora skills bundle into your coding agent |

### Runtime

| Command | Description |
|---|---|
| `chat` | Interactive chat TUI for agents, teams, and workflows, with inline approvals; opens Ixora Assistant (the team `superagent`) when the instance serves it (terminal only) |
| `agents list\|get\|run\|runs\|continue\|pending\|resume\|cancel` | Run agents, continue paused runs, and manage background runs |
| `agents init\|apply\|diff\|sources\|call\|prebuilt\|inspect\|versions\|rollback\|set-model\|set-approval\|delete` | Create, apply, and version `ixora/v3` manifest agents; see an agent's database sources, call one of its tools, and list the prebuilt toolsets; inspect an agent's effective settings; set an agent's default model and approval mode, and the instance's default approval mode; archive an agent |
| `agents skills push\|list\|get\|delete` / `agents toolsets list\|get` | Platform skills that manifests reference, in personal or instance scope; the IBM i toolsets a `prebuilt` entry names (the reserved `sql`, `discovery` and `cl`, and the curated ones) |
| `teams apply\|diff\|create\|delete\|list\|get\|run\|runs\|continue\|resume\|cancel\|compact\|set-model` | Define teams of applied agents from a team manifest, run and manage them |
| `acp --agent <id>` / `acp --team <id>` | Serve an agent or team to an Agent Client Protocol client (Zed, JetBrains, `acpx`) over stdio; tool approvals become the client's permission requests |
| `workflows list\|get\|run\|runs\|continue\|resume\|cancel` | Run and manage workflows (**gated**) |
| `sessions list\|get\|create\|update\|delete\|delete-all\|runs\|compactions\|browse` | Manage sessions; `browse` is interactive |
| `traces list\|get\|stats\|search\|browse` | Inspect traces; `browse` is interactive |
| `memories list\|get\|create\|update\|delete\|delete-all\|topics\|stats\|optimize` | Manage memories |
| `learnings list\|get\|create\|update\|delete\|users\|delete-user` | Manage learnings |
| `filesystems list\|files\|entries\|read\|search\|stores\|private\|public` | Browse the files agents keep across runs; make a shared store private or public |
| `knowledge bases\|create\|get\|update\|set-embedder\|remove\|upload\|list\|search\|status\|delete\|delete-all\|config` | Create and manage knowledge bases and their content |
| `evals list\|get\|run\|delete` | Manage eval runs (**gated**) |
| `approvals list\|get\|resolve` | Manage approvals (**gated**) |
| `schedules list\|get\|create\|update\|delete\|pause\|resume\|runs\|get-run\|trigger` | Manage schedules (**gated**) |
| `company show\|set\|apply` / `company goals\|sources\|routines\|projects\|tasks\|attention` | Company OS: company details, Goals, their Sources and Routines, Projects, Tasks, the context a Task's run is given, the files agents write, and what waits on a person; `tasks start` runs a Task and waits for it; `tasks answer` answers a run's question; `apply` sets up a Goal from a file |
| `metrics get\|refresh\|refresh-status` | View and refresh metrics |
| `databases migrate` | Re-run schema migrations on every database (`--all`) or one |
| `registries list` | List registry items |
| `components list\|get\|create\|update\|delete\|restore` / `components config list\|create\|update\|delete` | Manage components (`delete` archives; `restore` undoes it) |
| `models list\|add\|remove` | List the instance's model catalog; add and remove models with no restart (`add`, `remove`: admin) |
| `models default [model]` | Show or set the instance's default model; `--clear` goes back to the environment default (setting: admin) |
| `models providers list\|add\|update\|check\|remove` | Manage the model providers (API keys, custom API providers, OpenAI-compatible servers) models run on, with no restart (admin) |
| `status` | Show where you stand: who you are, each agent and the connections it runs on, and what needs attention |
| `health` | Ping `/health` and report status, uptime, and latency |
| `docs list\|show\|spec` | Inspect the raw HTTP API through `/openapi.json` |

### Gated command groups

`workflows`, `evals`, `approvals`, and `schedules` are off by default: hidden from `--help` and not runnable.

```sh
ixora features list                 # every gated group and its state
ixora features enable schedules     # persists to ~/.ixora/config.yaml
IXORA_FEATURE_WORKFLOWS=1 ixora workflows list   # this invocation only
```

A disabled command prints how to enable it and exits non-zero. Precedence: `IXORA_FEATURE_<NAME>` (environment), then `~/.ixora/config.yaml`, then off. See [docs/features.md](docs/features.md).

## Targeting an instance

Runtime commands run against one instance. With one configured, they target it. With two or more:

```sh
ixora --instance prod agents list   # one command
ixora instances default prod        # every command from now on
ixora instances default --clear     # back to requiring --instance
```

`--instance` always wins over the default. Register an instance, local or remote, with `ixora instances add`; it offers to sign in. See [docs/runtime/access.md](docs/runtime/access.md) and [docs/instances.md](docs/instances.md).

## Global options

| Option | Purpose |
|---|---|
| `-i, --instance <name>` | Target a configured instance |
| `--url <url>` | Target an AgentOS URL directly, skipping instance resolution |
| `--key <key>` | Credential for this command: a service-account token (`agno_pat_…`) or a sign-in key (`ixp_…`) |
| `--key-stdin` | Read that credential from stdin instead (or set `IXORA_KEY`), keeping it off the command line |
| `--allow-insecure-http` | Allow credentials over plain `http://` to a host other than this machine (refused by default) |
| `-o, --output <format>` | `table`, `wide`, `json`, or `compact`; tables in a terminal, JSON when piped |
| `--json [fields]` | JSON output; `--json id,name` projects fields |
| `--timeout <seconds>` | Request timeout |
| `--no-color` | Disable color |

See [docs/global-options.md](docs/global-options.md) and [docs/output-formats.md](docs/output-formats.md).

## Skills for coding agents

The `@ibm/ixora` package includes two skills: `use-ixora` (drive Ixora with this CLI) and `build-ixora-agent` (build and test an agent for any source type). Install them into your coding agent:

```sh
ixora skills install                              # this project; --global for your user directory
ixora skills install --agent claude-code cursor   # specific coding agents
ixora skills update                               # re-sync from the installed @ibm/ixora; --yes updates all
```

No GitHub access is needed. Upgrade the CLI to get newer skills. See [docs/skills.md](docs/skills.md).

With access to the private `ixora-ai/ixora-cli` repository, you can also install from the Claude Code marketplace:

```sh
claude plugin marketplace add ixora-ai/ixora-cli
claude plugin install use-ixora@ixora-cli
```

## Development

```sh
git clone https://github.com/ixora-ai/ixora-cli.git
cd ixora-cli
npm install
npm run build
npm link                    # puts `ixora` on your PATH

npx vitest run --dir tests  # tests
npm run dev -- <command>    # run without building
```

## License

Apache License 2.0. See [LICENSE](LICENSE).
