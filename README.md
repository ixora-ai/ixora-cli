# ixora

> [!IMPORTANT]
> **v1-dev branch.** This branch builds `ixora-v1` (`@ibm/ixora-v1`, not published), a development build of the 1.0 CLI that runs beside the released `ixora` 0.7.x. Install it from source and read [docs/v1-dev.md](docs/v1-dev.md) first. The rest of this README describes the release (`ixora`, `~/.ixora`, ports 18000 / 15432 / 13000); on this build those are `ixora-v1`, `~/.ixora-v1`, and 38000 / 35432 / 33000.

The CLI for Ixora, AI agents for IBM i. It installs and runs the local Ixora stack, and it drives the running AgentOS: agents, IBM i connections, sessions, traces, and more.

> [!TIP]
> Full documentation is in [`docs/`](docs/README.md). Start with [Getting started](docs/getting-started.md).

## Install

```sh
npm install -g @ibm/ixora
```

To run without a global install: `npx @ibm/ixora stack install`.

Requirements:

- Node.js 22 or later
- Docker or Podman, with Compose, running
- An API key for a model provider: Anthropic, OpenAI, Google, or a custom API provider such as DeepSeek or xAI. Ollama and OpenAI-compatible servers need none.
- An IBM i running the [Mapepire](https://mapepire-ibmi.github.io/) server (port 8076), and a user profile for agents to run as

## Quick start

```sh
ixora stack install                                          # interactive: model provider, packs; starts the stack, sets the default model
ixora whoami                                                 # you are signed in as admin on a local stack
ixora connections add --host acmedev.example.com --user DEVUSER   # store an IBM i sign-on; the first becomes your default
ixora agents list                                            # built-in ids end in --default on the first stack
ixora agents run ibmi-agent--default 'What OS version is this IBM i running?'
ixora agents continue <run_id> --confirm                     # approve each SQL statement or CL command the agent runs
```

The installer never asks for IBM i credentials. `ixora connections add` shows the Mapepire server's TLS certificate for you to trust, prompts for the password, and stores it encrypted on the instance. See [Getting started](docs/getting-started.md).

## Commands

`ixora --help` lists every group. Each group has a page in [`docs/`](docs/README.md).

### Stack: `ixora stack ...`

Manage the local stack. These commands do not take `--instance`; they target an instance by id where it matters (`ixora stack start <id>`).

| Command | Description |
|---|---|
| `stack install` | First-time setup (interactive) |
| `stack register` | Store the registry token for the private images and log in to ghcr.io |
| `stack start\|stop\|restart [target]` | Start, stop, or restart all services, one instance by id, or one service |
| `stack status` | Show the stack profile, image version, and container status |
| `stack upgrade [version]` | Pull images and restart |
| `stack uninstall` | Stop services and remove images (`--purge` also removes volumes, `~/.ixora`, and its keyring entries) |
| `stack logs [service]` | Tail service logs |
| `stack version` | Show CLI and image versions |
| `stack config show\|set\|edit` | View and edit `~/.ixora/.env` |
| `stack secrets status` | Show OS keyring availability and which keys are keyring references |
| `stack packs list\|select [instance]` | List packs and choose which are enabled on an instance |
| `stack add` / `stack remove <id>` / `stack list` | Add, remove, or list local stack instances |

Options on `ixora stack` (for example `ixora stack start --profile headless` or `ixora stack install --runtime podman`):

| Option | Purpose |
|---|---|
| `--profile <name>` | `full` (default) or `headless`; see [Stack profiles](#stack-profiles) |
| `--runtime <name>` | Force `docker` or `podman` |

These options belong to the commands listed and go after the command name (`ixora stack install --no-pull`):

| Option | Command | Purpose |
|---|---|---|
| `--packs <ids>` | `install` | Comma-separated pack ids, or `all`; skips the pack picker |
| `--image-version <tag>` | `install`, `upgrade` | Pin the image version; it must be in the CLI's major |
| `--no-pull` | `install`, `upgrade` | Skip pulling images |
| `--purge` | `uninstall` | Also remove volumes, `~/.ixora`, and the keyring entries `.env` refers to |

### Management

| Command | Description |
|---|---|
| `instances list\|info\|add\|remove\|default` | List, inspect, register, and target every instance: stack, external, workspace |
| `whoami` | Show who the CLI is signed in as: user or service account, role, scopes, default connection |
| `login` / `logout` | Sign in with a password or one-time code (stores a sign-in key) / revoke the sign-in key |
| `ui` | Open the web UI signed in as you (single-use link, valid 60 s) |
| `users list\|invite\|role\|disable\|enable\|reset\|remove` | Manage the people who sign in (admin) |
| `roles list\|show\|create\|edit\|delete\|reset\|scopes` | Define roles, the named scope sets users and service accounts hold; `list`, `show` and `scopes` are open to everyone, the rest need admin |
| `service-accounts` (`sa`) `create\|role\|list\|revoke\|rotate` | Manage service accounts: `agno_pat_` tokens that hold a role, for scripts, CI, and products |
| `mcp add <client>` | Connect an MCP client (`claude-code`, `bob`, `langflow`, `generic`): mint a service account that holds a role and print the client's configuration |
| `connections add\|list\|get\|check\|update\|remove\|default` | Stored IBM i sign-ons that agents run under; the TLS certificate is pinned and the password kept in the instance vault |
| `toolkits add\|list\|get\|update\|remove\|test` | External MCP servers agents call (data leaves the instance), in personal or instance scope; header values kept in the instance vault |
| `secrets set\|list\|remove` | Instance secrets such as integration API keys, stored in the vault (admin; applied at restart) |
| `audit [changes\|decisions]` | Read the instance's audit trail: role and assignment changes, and what each request was allowed or denied (admin) |
| `features list\|enable\|disable` | Turn gated command groups on or off |

### Development

| Command | Description |
|---|---|
| `explore schemas\|tables\|columns\|related\|describe\|validate\|sql\|services\|tool` | Read the IBM i as one of your connections, read-only, while building agents |
| `skills install\|list\|update` | Install the Ixora skills bundle into your coding agent |
| `workspace create\|up\|down\|patch\|restart\|config\|delete` | Scaffold and run standalone AgentOS projects from starter templates (**gated**) |

### Runtime

| Command | Description |
|---|---|
| `chat` | Interactive chat TUI for agents, teams, and workflows, with inline approvals; opens Ixora Assistant (the team `superagent`) when the instance serves it (terminal only) |
| `agents list\|get\|run\|runs\|continue\|pending\|resume\|cancel` | Run agents, continue paused runs, and manage background runs |
| `agents init\|apply\|diff\|bind\|versions\|rollback\|set-model\|set-approval\|delete` | Create, apply, and version manifest agents; bind profile slots to connections; set an agent's default model and approval mode, and the instance's default approval mode; archive an agent |
| `agents skills push\|list\|get\|delete` / `agents toolsets` | Platform skills that manifests reference, in personal or instance scope; the curated IBM i toolset catalog |
| `teams list\|get\|run\|runs\|continue\|resume\|cancel\|set-model` | Run and manage teams |
| `workflows list\|get\|run\|runs\|continue\|resume\|cancel` | Run and manage workflows (**gated**) |
| `sessions list\|get\|create\|update\|delete\|delete-all\|runs\|compactions\|browse` | Manage sessions; `browse` is interactive |
| `traces list\|get\|stats\|search\|browse` | Inspect traces; `browse` is interactive |
| `memories list\|get\|create\|update\|delete\|delete-all\|topics\|stats\|optimize` | Manage memories |
| `learnings list\|get\|create\|update\|delete\|users\|delete-user` | Manage learnings |
| `knowledge bases\|upload\|list\|get\|search\|status\|delete\|delete-all\|config` | Manage knowledge bases |
| `evals list\|get\|run\|delete` | Manage eval runs (**gated**) |
| `approvals list\|get\|resolve` | Manage approvals (**gated**) |
| `schedules list\|get\|create\|update\|delete\|pause\|resume\|runs\|get-run\|trigger` | Manage schedules (**gated**; scheduled runs need bindings) |
| `company show\|set\|apply` / `company products\|sources\|routines\|projects\|tasks\|notes` | Company OS: company details, Products, their Sources, Routines, Projects, Tasks and the files agents write; `tasks start` runs a Task and waits for it; `apply` sets up a Product from a file |
| `metrics get\|refresh\|refresh-status` | View and refresh metrics |
| `databases migrate` | Re-run schema migrations on every database (`--all`) or one |
| `registries list` | List registry items |
| `components list\|get\|create\|update\|delete\|restore\|config` | Manage components (`delete` archives; `restore` undoes it) |
| `models list\|add\|remove` | List the instance's model catalog; add and remove models with no restart (`add`, `remove`: admin) |
| `models default [model]` | Show or set the instance's default model; `--clear` goes back to the environment default (setting: admin) |
| `models providers list\|add\|update\|check\|remove` | Manage the model providers (API keys, custom API providers, OpenAI-compatible servers) models run on, with no restart (admin) |
| `status` | Show where you stand: who you are, each agent and the IBM i user it runs as, and what needs attention |
| `health` | Ping `/health` and report status, uptime, and latency |
| `docs` | Inspect the raw HTTP API through `/openapi.json` |

### Gated command groups

`workflows`, `evals`, `approvals`, `schedules`, and `workspace` are off by default: hidden from `--help` and not runnable.

```sh
ixora features list                 # every gated group and its state
ixora features enable schedules     # persists to ~/.ixora/config.yaml
IXORA_FEATURE_WORKFLOWS=1 ixora workflows list   # this invocation only
```

A disabled command prints how to enable it and exits non-zero. Precedence: `IXORA_FEATURE_<NAME>` (environment), then `~/.ixora/config.yaml`, then off. See [docs/features.md](docs/features.md).

## Targeting an instance

Runtime commands run against one instance. With one available, they target it. With two or more:

```sh
ixora --instance prod agents list   # one command
ixora instances default prod        # every command from now on
ixora instances default --clear     # back to requiring --instance
```

`--instance` always wins over the default. Register an AgentOS running elsewhere with `ixora instances add`; it offers to sign in. See [docs/runtime/access.md](docs/runtime/access.md) and [docs/stack/systems.md](docs/stack/systems.md).

## Stack profiles

`--profile` chooses which containers run. The choice is saved in `~/.ixora/.env` and reused by later `stack` commands.

| Profile | Containers |
|---|---|
| `full` (default) | Database, API, web UI |
| `headless` | Database and API; no web UI |

The old names `mcp`, `api`, and `cli` still work as aliases for `headless`, with a warning. Each stack instance gets its own database by default. See [docs/stack/profiles.md](docs/stack/profiles.md).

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

The `@ibm/ixora` package includes two skills: `use-ixora` (drive Ixora with this CLI) and `build-ibmi-agent` (build and test an IBM i agent). Install them into your coding agent:

```sh
ixora skills install                              # this project; --global for your user directory
ixora skills install --agent claude-code cursor   # specific coding agents
ixora skills update                               # re-sync from the installed @ibm/ixora; --yes updates all
```

No GitHub access is needed. Upgrade the CLI to get newer skills. See [docs/skills.md](docs/skills.md).

With access to the private `ibmi-agi/ixora-cli` repository, you can also install from the Claude Code marketplace:

```sh
claude plugin marketplace add ibmi-agi/ixora-cli
claude plugin install use-ixora@ixora-cli
```

## Development

```sh
git clone https://github.com/ibmi-agi/ixora-cli.git
cd ixora-cli
npm install
npm run build
npm link                    # puts `ixora` on your PATH

npx vitest run --dir tests  # tests
npm run dev -- <command>    # run without building
```
