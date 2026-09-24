---
name: use-ixora
description: >
  Operate Ixora with the `ixora` CLI: install and run the local stack, target
  and sign in to instances, store IBM i connections, run agents and teams and
  handle their approval pauses, investigate runs through traces and sessions,
  manage knowledge bases, learnings and schedules, and administer users,
  service accounts and instance secrets. Use it whenever the user mentions
  Ixora, the ixora CLI, AgentOS, the Ixora stack, or an Ixora agent, team, run,
  trace, session, connection, binding, schedule or knowledge base, even in
  passing. Building or changing an agent manifest belongs to build-ibmi-agent.
allowed-tools: Bash(ixora:*), Bash(docker:*), Bash(podman:*), Bash(jq:*), Bash(cat:*), Bash(ls:*), Bash(grep:*), Bash(head:*), Bash(tail:*), Bash(which:*), Bash(command:*)
---

# use-ixora

Ixora runs IBM i agents on AgentOS. The `ixora` CLI manages a local Docker or Podman stack (`ixora stack …`) and drives any running instance, local or remote, through its API (every other command group).

The CLI's flag reference ships with this skill in [docs/](docs/README.md). `ixora <group> <command> --help` works without an instance, and `ixora help --json` prints the whole command tree.

## Getting oriented

When you do not yet know the user's setup, these answer most first questions:

```bash
ixora --cli-version        # not --version; missing CLI: npm install -g @ibm/ixora (Node 22+)
ixora instances            # known instances: kind, URL, default, who you are signed in as on each
ixora whoami               # user, role, scopes and default connection on the target
ixora stack status         # the local stack's containers, when there is one
```

No instances: the user installs a local stack with `ixora stack install` ([docs/getting-started.md](docs/getting-started.md)) or registers a remote one with `ixora instances add`.

## Targeting an instance

A runtime command picks its instance in this order: `--url <url>`, then `-i, --instance <id>`, then the only available instance, then the default set with `ixora instances default <id>`. With several available and no default, it fails with `Multiple instances are available`. External instances always count as available. Full rules: [docs/global-options.md](docs/global-options.md).

`ixora stack` commands act on the local machine and ignore `-i`; the ones that need an instance take its id as an argument (`ixora stack start prod`).

Connections, defaults, bindings and sign-ins are per instance. When the user has more than one, pass the same `-i` to every command in a sequence.

## Signing in and roles

- A local stack signs the CLI in as `admin` at install. No `login` is needed.
- A remote instance: `ixora instances add` registers it and offers to sign in; `ixora login -i <id>` signs in later. Both prompt for a password or a one-time invite code.
- Roles are `admin` and `member`. A member sees only their own sessions, traces, memories and schedules, and the instance ignores a member's `--user-id`. Admin only: `users`, `secrets`, knowledge upload and delete, changes to learnings, `evals`, `metrics`, `databases`, `agents delete`, `teams set-model`, and binding or setting the model of a built-in agent.
- A custom agent belongs to the person who first applied it. Only its owner or an admin applies new versions, binds it, rolls it back or sets its model (`403 not_agent_owner`). Anyone signed in can run any agent.
- Products, CI jobs and scripts use a service account: `ixora sa create <name> --scope <scope>` mints an `agno_pat_…` token that runs as `sa:<name>` on its owner's connections.

A 401 means the credential is missing, expired or revoked: sign in again, or replace the service-account token. A 403 names the scope the caller lacks. Details: [docs/runtime/access.md](docs/runtime/access.md).

## IBM i connections

Agents reach the IBM i through **connections**: sign-ons stored on the instance, with the password in the instance's vault. Nothing in `~/.ixora/.env` reaches the IBM i.

```bash
ixora connections add --host acmedev.example.com --user DEVUSER   # confirms the certificate, prompts for the password
ixora connections list
ixora connections default devuser@acmedev
```

Each profile slot of an agent runs on its binding (`ixora agents bind`), else on the caller's default connection. The default covers only built-in agents and agents whose current version the caller applied: other users' agents and every scheduled run need a binding. A connection added while the user has no default becomes their default. `ixora agents get <id>` shows which connection each slot runs on for you, and prints the `bind` command when a slot has none.

`ixora explore -c <connection> <command>` reads the IBM i through the instance as one of your own connections, read-only whatever its `access`. Use it to see what an agent on that connection sees: schemas, tables, columns, a SELECT, DDL. Put `--` before a statement.

Details: [docs/runtime/connections.md](docs/runtime/connections.md), [docs/runtime/explore.md](docs/runtime/explore.md).

## Command map

| Task | Commands | Flag reference |
|---|---|---|
| Install, start, stop, upgrade the local stack | `stack install`, `start`, `stop`, `restart`, `status`, `logs`, `upgrade`, `uninstall` | [install](docs/stack/install.md), [lifecycle](docs/stack/lifecycle.md) |
| Stack settings, packs, models; files under `~/.ixora`, ports, service names | `stack config`, `stack packs`, `stack models` | [config](docs/stack/config.md), [profiles](docs/stack/profiles.md), [models](docs/stack/models.md), [configuration](docs/configuration.md) |
| Add or remove instances | `instances`, `stack add`, `stack remove` | [systems](docs/stack/systems.md) |
| Sign in, users, service accounts, web UI | `login`, `logout`, `whoami`, `users`, `sa`, `ui` | [access](docs/runtime/access.md) |
| IBM i sign-ons, read the IBM i | `connections`, `explore` | [connections](docs/runtime/connections.md), [explore](docs/runtime/explore.md) |
| Provider API keys on the instance | `secrets` | [secrets](docs/runtime/secrets.md) |
| Run agents and teams, answer pauses | `agents run`, `runs`, `pending`, `continue`, `resume`, `cancel`; `teams …` | [agents](docs/runtime/agents.md), [teams](docs/runtime/teams.md) |
| Build, version or wire an agent | `agents init`, `diff`, `apply`, `bind`, `versions`, `rollback`, `set-model`, `delete` | build-ibmi-agent skill; [agents](docs/runtime/agents.md) |
| Look into past runs | `traces`, `sessions`, `stack logs` | [traces](docs/runtime/traces.md), [sessions](docs/runtime/sessions.md) |
| Knowledge bases | `knowledge bases`, `upload`, `search`, `list` | [knowledge](docs/runtime/knowledge.md) |
| What agents learned | `learnings`, `memories` | [learnings](docs/runtime/learnings.md), [memories](docs/runtime/memories.md) |
| Recurring runs | `schedules` | [schedules](docs/runtime/schedules.md) |
| Instance overview | `status`, `health`, `models`, `metrics`, `components` | [status](docs/runtime/status.md), [health](docs/runtime/health.md) |
| Raw HTTP API | `docs list`, `show`, `spec` | [docs](docs/runtime/docs.md) |

`workflows`, `evals`, `approvals`, `schedules` and `workspace` are gated: see the first gotcha.

## Reading output

Your shell's stdout is not a terminal, so every command prints JSON unless told otherwise. List commands return full records, which can be large.

- To use values in the next command, project fields: `ixora agents list --json id,name` prints a flat array of just those fields.
- To show the user a result, use `-o table`, or `-o wide` for every column in full.
- Exit codes: `0` success; `1` refused or bad input (401, 403, 409, not found); `2` server, network or stack failure; `4` a run paused for approval. A run that ends in `ERROR` still exits `0` with JSON output, so read its `status`; only `-o table` streams and `runs` polls exit `2` for it.

Output formats in detail: [docs/output-formats.md](docs/output-formats.md). For an error message you have not seen, search [docs/troubleshooting.md](docs/troubleshooting.md) for its text.

## References

- Read [references/run-agents.md](references/run-agents.md) when choosing which agent or team should answer a request, running one from a script or in the background, or handling a run that pauses for approval.
- Read [references/investigate-a-run.md](references/investigate-a-run.md) when a run failed, was refused, is slow, hangs or gave a wrong answer, or when the user wants an agent to stop repeating a mistake.
- Read [references/schedules.md](references/schedules.md) when setting up a recurring run, or when a schedule did not fire or its runs fail.
- Read [references/team-setup.md](references/team-setup.md) when preparing an instance for several people or for a product: invites, shared agents, service accounts, provider keys.

## Credentials and destructive actions

These are the fragile parts; follow them as written.

- The user types every password, invite code and secret value. `stack install` (which has no unattended mode), `login`, `instances add`, `connections add` and `update`, and `secrets set` prompt for them: give the user the command to run in their own terminal. Never put a credential on a command line or in a file.
- Do not read `~/.ixora/.env`. `ixora stack config show` prints its settings with secrets masked.
- Before a command that deletes, revokes or overwrites, say what it will change and wait for the user's go-ahead. Where the command takes `--dry-run`, run that first and show the plan.
- `ixora stack uninstall --purge` deletes the data volumes and all of `~/.ixora`, including the vault keys that decrypt stored IBM i passwords and secrets. Plain `uninstall` keeps both.
- `ixora stack upgrade` migrates the database in place, and without a terminal it does not stop to offer the backup. Back up first as [docs/stack/lifecycle.md](docs/stack/lifecycle.md) describes, unless the user says the data does not matter.
- `ixora logout` on a local stack removes the bootstrap `admin` key, and `admin` has no password to sign in with again. `ixora stack restart` issues a new key.

## Gotchas

- `workflows`, `evals`, `approvals`, `schedules` and `workspace` are hidden from `--help` and refuse to run until enabled. Prefix one command with `IXORA_FEATURE_<NAME>=1`; `ixora features enable <name>` turns a group on for good, so ask first. The built-in pack ships no workflows.
- Built-in agent and team ids on a stack end with the instance id: `ibmi-agent--default`, not `ibmi-agent`. Copy ids from `ixora agents list`.
- `chat`, `sessions browse` and `traces browse` need a terminal on stdin and stdout. Suggest them to the user; they fail from your shell.
- Settings apply at restart: after `stack config set`, `secrets set` or `remove`, and `stack packs select`, run `ixora stack restart` (a remote instance's operator restarts it). `stack models set` switches running teams at once, but agents pick up a new base model only after `ixora stack restart`.
- On a local stack, a provider key in `~/.ixora/.env` (set at install or with `stack config set`) wins over an instance secret with the same name.
- "Profile" means four things: the stack profile (`--profile full|headless`, which containers run), a pack subset (`~/.ixora/profiles/<id>.yaml`), an IBM i user profile, and an agent's profile slot, which a connection fills. Ask when the request is ambiguous.
- A run id is not a trace id. Find a run's trace with `ixora traces list --run-id <run_id>`.
- `traces list --status` takes `OK` or `ERROR`, case-sensitive; `error` matches nothing. `traces search --filter` takes an `op` expression, such as `'{"op":"EQ","key":"agent_id","value":"ibmi-agent--default"}'`, never a bare `{"agent_id": …}`.
- A long foreground run can hit the 60-second request timeout (`Request timed out after 60000ms`). Raise it with `--timeout <seconds>`, or run with `--background`.
- What built-in agents remember lives in `ixora learnings` (`user_memory`, `user_profile`, `entity_memory`, …). They do not use `ixora memories`. A learning you create needs `--namespace ibmi`, and a `learned_knowledge` record created from the CLI never reaches an agent: use `entity_memory` for a fact about the system.
- Knowledge uploads, knowledge search and agent learning embed with OpenAI. Without an `OPENAI_API_KEY` on the instance they fail, even when agents run on another provider.
- A stack has three knowledge bases, so knowledge commands need `--knowledge-id`. Get ids with `ixora knowledge bases -o json`; documents for agents go to `User Documents`.
- `--url` is the global endpoint override. `knowledge upload` from the web takes `--from-url`; `--url` there sends the whole request to that host.
- `ixora stack logs api-<id>` is the API log for instance `<id>`. IBM i (Mapepire) errors, boot failures and migration errors land there, including ones that never produce a trace.
- A raw HTTP call to the API takes a service-account token or a 15-minute access token as its bearer, never the `ixp_…` sign-in key the CLI stores. `ixora docs show <operation>` prints a curl for it.
