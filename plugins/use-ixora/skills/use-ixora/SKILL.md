---
name: use-ixora
description: >
  Operate Ixora with the `ixora` CLI: install and run the local stack, target
  and sign in to instances, store IBM i connections, run agents and teams and
  handle their approval pauses, investigate runs through traces and sessions,
  manage knowledge bases, learnings, schedules and toolkits (external MCP
  servers agents call), and administer users, roles, service accounts, MCP
  client connections, the audit trail, the model catalog and model providers,
  and instance secrets. Use it whenever the user mentions Ixora, the ixora CLI, AgentOS, the
  Ixora stack, or an Ixora agent, team, run, trace, session, connection,
  binding, toolkit, schedule or knowledge base, even in passing. Building or
  changing an agent manifest belongs to build-ibmi-agent.
allowed-tools: Bash(ixora:*), Bash(docker:*), Bash(podman:*), Bash(jq:*), Bash(cat:*), Bash(ls:*), Bash(grep:*), Bash(head:*), Bash(tail:*), Bash(which:*), Bash(command:*)
---

# use-ixora

Ixora runs IBM i agents on AgentOS. The `ixora` CLI manages a local Docker or Podman stack (`ixora stack …`) and drives any running instance, local or remote, through its API (every other command group).

The CLI's flag reference ships with this skill in [docs/](docs/README.md). `ixora <group> <command> --help` works without an instance, and `ixora help --json` prints the whole command tree.

## Terms

- **Instance**: an Ixora deployment, local or remote, picked with `--instance`. A **stack** is only a local instance run with `ixora stack`.
- **System**: an IBM i. Never an Ixora instance.
- **Connection**: what the instance signs on to a system with, stored there: host, user profile, password (in the instance's vault), and JDBC options. Its **SQL access level** is the `access` option: `read only`, `read call` (the default), or `all`.
- **User profile**: the IBM i user a connection signs on as.
- **Agent profile**: an entry under an agent manifest's `profiles:` key. Each runs on one connection. Most agents have one, `default`. The CLI's JSON calls it `slot`.
- **Bind**: attach one of your own connections to an agent profile (a **binding**).
- **Override**: a property of a binding (`bind --allow-override`). Each person who runs the agent uses their own default connection instead; people without one, service accounts and schedules use the binding.
- **Default connection**: your connection that runs your own agents and the built-in agents when nothing is bound, and any agent whose binding allows override.
- **Toolkit**: an external MCP server stored on the instance, which agents call from their manifest's `tools.toolkits`. Not a **toolset**, a curated IBM i SQL bundle that runs on the system.
- **Scope**: where a platform skill or toolkit lives: `personal` (one person's; the default for `skills push` and `toolkits add`), `instance` (shared; admins write it), or `builtin` (ships with the image). A bare name resolves for the caller: personal, then instance, then builtin. Names are unique within a scope, not across the instance. `owner/name` names another member's personal skill.
- Two stack settings are neither: the stack's `--profile` (full or headless) picks which containers run, and **pack selection** (`ixora stack packs`, kept in `~/.ixora/profiles/<id>.yaml`) picks which packs (bundles of agents, teams and knowledge bases) an instance loads.

## Getting oriented

When you do not yet know the user's setup, these answer most first questions:

```bash
ixora --cli-version        # not --version; missing CLI: npm install -g @ibm/ixora (Node 22+)
ixora instances            # known instances: kind, URL, default, who you are signed in as on each
ixora instances info <id>  # one instance: API and MCP URLs, health, build, sign-in, models, agents, connections
ixora whoami               # user, role, scopes and default connection on the target
ixora stack status         # the local stack's containers, when there is one
```

No instances: the user installs a local stack with `ixora stack install` ([docs/getting-started.md](docs/getting-started.md)) or registers a remote instance with `ixora instances add`.

## Targeting an instance

A runtime command picks its instance in this order: `--url <url>`, then `-i, --instance <id>`, then the only available instance, then the default set with `ixora instances default <id>`. With several available and no default, it fails with `Multiple instances are available`. External instances always count as available. Full rules: [docs/global-options.md](docs/global-options.md).

`ixora stack` commands act on the local machine and ignore `-i`; the ones that need an instance take its id as an argument (`ixora stack start prod`).

Connections, default connections, bindings and sign-ins are per instance. When the user has more than one instance, pass the same `-i` to every command in a sequence.

## Signing in and roles

- A local stack signs the CLI in as `admin` at install. No `login` is needed.
- A remote instance: `ixora instances add` registers it and offers to sign in; `ixora login -i <id>` signs in later. Both prompt for a password or a one-time invite code.
- Every user and service account holds one role, a named set of scopes: `admin`, `member`, or a role an admin creates with `ixora roles create`. `ixora roles list`, `show` and `scopes` are open to everyone; changing roles is admin only. Editing a role applies to its holders on their next request. Anyone but an admin sees only their own sessions, traces, memories and schedules, and the instance ignores their `--user-id`. With the built-in roles, admin only: `users`, `roles create`, `edit`, `delete` and `reset`, `audit`, `secrets`, `models add` and `remove`, setting or clearing the default with `models default`, `models providers`, `metrics refresh`, `databases`, `teams set-model`, writing instance-scope skills and toolkits, reading other people's personal toolkits (`--owner`, `--all`), and binding or setting the model of a built-in agent. The `member` role also holds the `knowledge`, `learnings`, `evals`, `agents:delete` and `components:delete` scopes, but each handler keeps shared content (admin-uploaded knowledge, learnings with no owner) and another person's agent or component to its owner or an admin.
- A custom agent belongs to the person who first applied it. Only its owner or an admin applies new versions, binds it, rolls it back or sets its model (`403 not_agent_owner`). Anyone signed in can run any agent.
- Platform skills (`ixora agents skills`) and toolkits live in a scope. Your personal ones are yours to push, change and delete (an admin can also delete them). Every member reads every skill and may use another member's in a manifest as `owner/name`; personal toolkits stay private to their owner and admins. Instance ones are everyone's to use and admins' to change. Refusals name the scope.
- Products, CI jobs, scripts and MCP clients use a service account that holds a role: `ixora sa create <name> --role <role>` mints an `agno_pat_…` token that runs as `sa:<name>` on its owner's connections, with the role's scopes within its owner's role. Within its role it sees and runs every published agent, team and workflow, its owner's and the instance's included; it changes only what it created (`sa:<name>` owns it), and its sessions, memories and traces are its own. An admin defines a narrow role first (`ixora roles create <role> --scope <scope>`; `ixora roles scopes` lists the scopes). `ixora mcp add <client> --role <role>` mints one for an MCP client and prints the client's configuration, token included.
- `ixora audit` (admin) lists who changed a role or gave one out, and `ixora audit decisions` what each request was allowed or denied.

A 401 means the credential is missing, expired or revoked: sign in again, or replace the service-account token. A 403 names the scope the caller lacks. Details: [docs/runtime/access.md](docs/runtime/access.md), [docs/runtime/roles.md](docs/runtime/roles.md), [docs/runtime/mcp.md](docs/runtime/mcp.md), [docs/runtime/audit.md](docs/runtime/audit.md).

## IBM i connections

Agents reach a system only through connections stored on the instance. Nothing in `~/.ixora/.env` reaches the system.

```bash
ixora connections add --host acmedev.example.com --user DEVUSER   # confirms the certificate, prompts for the password
ixora connections list
ixora connections default devuser@acmedev
```

Each agent profile runs on its binding (`ixora agents bind`), else on your default connection. Your default connection runs only your own agents and the built-in agents: another user's agent, and every scheduled run, needs a binding. A binding that allows override runs you on your default connection instead, when you have one. A connection you add while you have no default connection becomes it. `ixora agents get <id>` shows which connection each agent profile runs on for you, and prints the `bind` command when one has none. Read [references/team-setup.md](references/team-setup.md#connections-and-bindings) when a binding stopped working after someone else changed the agent, or a default connection stopped running an agent its owner applied.

`ixora explore -c <connection> <command>` reads a system through the instance as one of your own connections, read-only whatever its SQL access level. Use it to see what an agent on that connection sees: schemas, tables, columns, a SELECT, DDL. Put `--` before a statement.

Details: [docs/runtime/connections.md](docs/runtime/connections.md), [docs/runtime/explore.md](docs/runtime/explore.md).

## Toolkits

A toolkit is an external MCP server stored on the instance: a URL, tool filters, and the names of the HTTP headers (API keys, tokens) sent with every request. Agents use it only when their manifest lists it under `tools.toolkits` (build-ibmi-agent covers that side). Every call through a toolkit sends the agent's data to its host, outside the instance.

- `add` makes a personal toolkit: only its owner changes it (an admin can remove it), and only agents its owner applied can call it. An admin adds one that every agent may use with `--scope instance`. To stop members adding personal toolkits, set the instance setting `IXORA_MEMBER_TOOLKITS=false` (on a stack: `ixora stack config set IXORA_MEMBER_TOOLKITS false`, then `ixora stack restart`). Existing ones keep working.
- Everyone sees instance toolkits and the built-in ones; a personal toolkit, URL included, only its owner and admins. No command returns a header value.
- **Every run sends the toolkit's header values, whoever runs the agent**: a personal toolkit's owner's, or an instance toolkit's own. A disabled owner's personal toolkit does not run; an instance toolkit does not depend on the admin who added it.
- A member's personal toolkit may use only an `https` URL whose host resolves to public addresses: no loopback, private, link-local (including the cloud metadata address) or CGNAT address, and none of the stack's own services. An admin's personal toolkit or an instance toolkit may use any `http` or `https` URL. The instance checks the URL again at test time and every time a run connects.
- Stdio MCP servers are not supported. Run one as a sidecar that serves it over HTTP, and add the sidecar's URL (an admin does, when the sidecar is on a private address).
- `web` is built in (scope `builtin`): the Parallel web search that every manifest may list. So is `slack`, agno's Slack tools, but only while the instance has `SLACK_TOKEN`; it posts as the instance's Slack bot for every agent that uses it. Both names are reserved.

```bash
ixora toolkits add tracker https://tracker.example.com/mcp --header Authorization   # prompts for the value
ixora toolkits test tracker -o table   # connects as a run would; lists the tools agents get
ixora toolkits get tracker -o table    # definition, header names, and the agents that use it
```

The server URL is `add`'s second argument (`--server-url` on `update`), and the per-call timeout is `--call-timeout`. `--url` and `--timeout` are global options: they pick the instance and set the CLI's request timeout. Details: [docs/runtime/toolkits.md](docs/runtime/toolkits.md).

## Command map

| Task | Commands | Flag reference |
|---|---|---|
| Install, start, stop, upgrade the local stack | `stack install`, `start`, `stop`, `restart`, `status`, `logs`, `upgrade`, `uninstall` | [install](docs/stack/install.md), [lifecycle](docs/stack/lifecycle.md) |
| Stack settings, pack selection, the stack's `--profile`; files under `~/.ixora`, ports, service names | `stack config`, `stack packs` | [config](docs/stack/config.md), [pack selection](docs/stack/profiles.md), [configuration](docs/configuration.md) |
| Add or remove instances | `instances`, `stack add`, `stack remove` | [instances](docs/stack/systems.md) |
| Sign in, users, service accounts, web UI | `login`, `logout`, `whoami`, `users`, `sa`, `ui` | [access](docs/runtime/access.md) |
| Roles and what they grant | `roles list`, `show`, `create`, `edit`, `delete`, `reset`, `scopes` | [roles](docs/runtime/roles.md) |
| Connect an MCP client to the instance | `mcp add` | [mcp](docs/runtime/mcp.md) |
| Who changed a role, what a request was allowed or denied | `audit`, `audit decisions` | [audit](docs/runtime/audit.md) |
| IBM i connections, read a system | `connections`, `explore` | [connections](docs/runtime/connections.md), [explore](docs/runtime/explore.md) |
| External MCP servers agents call | `toolkits add`, `list`, `get`, `update`, `remove`, `test` | [toolkits](docs/runtime/toolkits.md) |
| The model catalog, the default model and model provider keys on the instance (no restart) | `models list`, `add`, `remove`, `default`; `models providers add`, `update`, `check`, `remove` | [models](docs/runtime/models.md) |
| Other instance secrets (integration keys) | `secrets` | [secrets](docs/runtime/secrets.md) |
| Run agents and teams, answer pauses | `agents run`, `runs`, `pending`, `continue`, `resume`, `cancel`; `teams …` | [agents](docs/runtime/agents.md), [teams](docs/runtime/teams.md) |
| Build, version or bind an agent; platform skills | `agents init`, `diff`, `apply`, `bind`, `versions`, `rollback`, `set-model`, `set-approval`, `delete`; `agents skills` | build-ibmi-agent skill; [agents](docs/runtime/agents.md) |
| Look into past runs | `traces`, `sessions`, `stack logs` | [traces](docs/runtime/traces.md), [sessions](docs/runtime/sessions.md) |
| Knowledge bases | `knowledge bases`, `upload`, `search`, `list` | [knowledge](docs/runtime/knowledge.md) |
| What agents learned | `learnings`, `memories` | [learnings](docs/runtime/learnings.md), [memories](docs/runtime/memories.md) |
| Recurring runs | `schedules` | [schedules](docs/runtime/schedules.md) |
| Company OS: Products, their Sources, Routines, Projects and Tasks | `company` | [company](docs/runtime/company.md) |
| Instance overview | `status`, `health`, `models list`, `metrics`, `components` | [status](docs/runtime/status.md), [health](docs/runtime/health.md) |
| Raw HTTP API | `docs list`, `show`, `spec` | [docs](docs/runtime/docs.md) |

`workflows`, `evals`, `approvals`, `schedules` and `workspace` are gated: see the first gotcha.

## Reading output

Your shell's stdout is not a terminal, so every command prints JSON unless told otherwise. List commands return full records, which can be large.

- To use values in the next command, project fields: `ixora agents list --json id,name` prints a flat array of just those fields.
- To show the user a result, use `-o table`, or `-o wide` for every column in full.
- Exit codes: `0` success; `1` refused or bad input (401, 403, 409, not found); `2` server, network or stack failure, or a run that ended in `ERROR` (in every output format); `4` a run paused for approval.

Output formats in detail: [docs/output-formats.md](docs/output-formats.md). For an error message you have not seen, search [docs/troubleshooting.md](docs/troubleshooting.md) for its text.

## References

- Read [references/run-agents.md](references/run-agents.md) when choosing which agent or team should answer a request, running one from a script or in the background, or handling a run that pauses for approval.
- Read [references/investigate-a-run.md](references/investigate-a-run.md) when a run failed, was refused, is slow, hangs or gave a wrong answer, or when the user wants an agent to stop repeating a mistake.
- Read [references/schedules.md](references/schedules.md) when setting up a recurring run, or when a schedule did not fire or its runs fail.
- Read [references/team-setup.md](references/team-setup.md) when preparing an instance for several people or for a product (invites, shared agents, service accounts, provider keys), or when someone leaves.

## Credentials and destructive actions

These are the fragile parts; follow them as written.

- The user types every password, invite code and secret value, toolkit header values included. `stack install` (which has no unattended mode), `login`, `instances add`, `connections add` and `update`, `secrets set`, `models providers add` and `update`, and `toolkits add` and `update` with `--header` prompt for them: give the user the command to run in their own terminal. Never put a credential on a command line or in a file, and do not pipe one to a `--*-stdin` option yourself; those options are for the user's own scripts.
- Do not read `~/.ixora/.env`. `ixora stack config show` prints its settings with secrets masked.
- Before a command that deletes, revokes or overwrites, say what it will change and wait for the user's go-ahead. Where the command takes `--dry-run`, run that first and show the plan.
- `ixora stack uninstall --purge` deletes the data volumes and all of `~/.ixora`, including the vault keys that decrypt stored IBM i passwords and secrets, and the keyring entries `.env` refers to. Plain `uninstall` keeps them.
- `ixora stack upgrade` migrates the database in place, and without a terminal it does not stop to offer the backup. Back up first as [docs/stack/lifecycle.md](docs/stack/lifecycle.md) describes, unless the user says the data does not matter.
- Never set an approval mode to `bypass` on your own (`agents set-approval`, `agents set-approval --default`), and never to get past a pause: under `bypass`, SQL, write statements and CL run without asking on the caller's IBM i profile. The user decides; give them the command.
- `ixora logout` on a local stack removes the bootstrap `admin` key, and `admin` has no password to sign in with again. `ixora stack restart` issues a new key.

## Gotchas

- `workflows`, `evals`, `approvals`, `schedules` and `workspace` are hidden from `--help` and refuse to run until enabled. Prefix one command with `IXORA_FEATURE_<NAME>=1`; `ixora features enable <name>` turns a group on for good, so ask first. The built-in pack ships no workflows.
- Built-in agent and team ids on a stack end with the instance id: `ibmi-agent--default`, not `ibmi-agent`. Copy ids from `ixora agents list`.
- `chat`, `sessions browse` and `traces browse` need a terminal on stdin and stdout. Suggest them to the user; they fail from your shell.
- Settings apply at restart: after `stack config set`, `secrets set` or `remove`, and `stack packs select`, run `ixora stack restart` (a remote instance's operator restarts it). Model configuration does not: `models add` and `remove`, `models default` and every `models providers` change apply on the next request, with no restart. `stack install` sets up its provider and default model the same way. A provider key in the instance environment (on a local stack, a key in `~/.ixora/.env`) wins over a provider stored with `models providers add`, and changes only with a restart; a default set with `models default` wins over the environment's `IXORA_AGENT_MODEL`.
- A run id is not a trace id: find a run's trace with `ixora traces list --run-id <run_id>`. `traces list --status` takes `OK` or `ERROR`, case-sensitive; `error` matches nothing. `traces search --filter` takes an `op` expression, such as `'{"op":"EQ","key":"agent_id","value":"ibmi-agent--default"}'`, never a bare `{"agent_id": …}`.
- A long foreground run can hit the 60-second request timeout (`Request timed out after 60000ms`). Raise it with `--timeout <seconds>`, or run with `--background`.
- What built-in agents remember lives in `ixora learnings` (`user_memory`, `user_profile`, `entity_memory`, …). They do not use `ixora memories`. A learning you create needs `--namespace ibmi`, and a `learned_knowledge` record created from the CLI never reaches an agent: use `entity_memory` for a fact about a system.
- Knowledge: uploads, search and agent learning embed with OpenAI, so without an `OPENAI_API_KEY` on the instance they fail, even when agents run on another provider. A stack has three knowledge bases, so knowledge commands need `--knowledge-id` (ids from `ixora knowledge bases -o json`; documents for agents go to `User Documents`). `knowledge upload` from the web takes `--from-url`; `--url` there is the global endpoint override and sends the whole request to that host.
- `ixora stack logs api-<id>` is the API log for instance `<id>`. IBM i (Mapepire) errors, boot failures and migration errors land there, including ones that never produce a trace.
- A raw HTTP call to the API takes a service-account token or a 15-minute access token as its bearer, never the `ixp_…` sign-in key the CLI stores. `ixora docs show <operation>` prints a curl for it.
