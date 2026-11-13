---
name: use-ixora
description: >
  Ixora, the AgentOS for IBM i, and its `ixora` CLI: runs agents and teams and
  handles their approval pauses, chats with Ixora Assistant, uploads documents
  (markdown, PDF) to an Ixora knowledge base and searches it, lists and
  changes Company OS Products, Routines, Projects and Tasks (by status, such
  as backlog), and manages IBM i connections, bindings, schedules, traces,
  sessions, toolkits, models, users, roles and the local stack. Points to
  `--help` and the per-command docs for exact commands. Use it whenever a
  request mentions Ixora, the ixora CLI, AgentOS or Ixora Assistant, or works
  with something kept in Ixora: its knowledge base, a Company Product,
  Project, Routine or Task, or an Ixora agent, team, run, trace, session,
  connection, binding or schedule, even in passing. Creating or changing an
  agent manifest (agent.yaml, SQL tools for an agent) belongs to
  build-ibmi-agent.
allowed-tools: Bash(ixora:*), Bash(docker:*), Bash(podman:*), Bash(jq:*), Bash(cat:*), Bash(ls:*), Bash(grep:*), Bash(head:*), Bash(tail:*), Bash(which:*), Bash(command:*)
---

# use-ixora

## What Ixora is

Ixora is an AgentOS for IBM i. An **instance** is one Ixora server, an API that hosts agents, teams and workflows. A **stack** is an instance run locally in Docker or Podman. Two clients use the same API:

- The **`ixora` CLI** covers the platform with deterministic commands and JSON output; the Company wiki and the queue's admin routes have no command (`ixora docs` shows the raw API). `ixora stack` manages a local stack; the runtime groups drive an instance, local or remote.
- **Ixora Assistant** (the team `superagent`) runs any agent, team or workflow the person may run and holds the Company OS tools, all under that person's scopes. `ixora chat` opens it; `ixora chat --agent <id>` chats with one agent. Its member **Platform Builder** creates agents, teams and workflows from the chat. The other way to make an agent is a manifest applied with `ixora agents apply` (build-ibmi-agent).

How the parts relate:

- **Connections.** Agents reach an IBM i (a **system**) only through connections stored on the instance: host, user profile, and a password kept in the instance's vault. Each person owns their connections and may set a **default connection**.
- **Bindings.** An agent with IBM i tools has **profile slots** (`slot` in JSON). A **binding** attaches a connection to a slot for every user of the agent; a binding with override lets each person use their own default connection instead.
- **Runs.** A run is one agent, team or workflow answering one message in a session, and leaves a trace. Some tool calls pause a run until a person approves them. Background runs go through the instance's **durable queue**.
- **Company OS.** Products, their Sources (git, markdown, websites), Routines (scheduled or on-demand runs on a Product), Projects (outcomes) and Tasks (work in a Project, each done by a run), plus a wiki. **Mini Agent** (`miniagent`) is the default executor of Routines and Tasks; it is never listed and cannot be run directly. Company records are shared across the instance.
- **Roles.** Every user and service account holds one role, a named set of scopes: `admin`, `member`, or a custom role. Members see only their own sessions, traces, memories and schedules. A custom agent belongs to whoever first applied it; only its owner or an admin changes or binds it, and only an admin binds a built-in agent. Scripts, products and MCP clients use service accounts.
- The instance also holds knowledge bases, learnings, memories, toolkits (external MCP servers agents call; they send data outside the instance), models and providers, secrets, and an audit trail.

## Where things are

| To work with | Group | Page |
|---|---|---|
| The local stack | `stack` | [stack](docs/stack/README.md) |
| Instances and targeting | `instances` | [instances](docs/stack/systems.md), [global options](docs/global-options.md) |
| Sign-in, users, service accounts | `login`, `whoami`, `users`, `sa` | [access](docs/runtime/access.md) |
| Roles, audit trail, MCP clients | `roles`, `audit`, `mcp` | [roles](docs/runtime/roles.md), [audit](docs/runtime/audit.md), [mcp](docs/runtime/mcp.md) |
| IBM i connections, reading a system | `connections`, `explore` | [connections](docs/runtime/connections.md), [explore](docs/runtime/explore.md) |
| Agents: run, approve, bind, version | `agents` | [agents](docs/runtime/agents.md) |
| Teams, Ixora Assistant, chat | `teams`, `chat` | [teams](docs/runtime/teams.md), [chat](docs/runtime/chat.md) |
| Past runs | `traces`, `sessions` | [traces](docs/runtime/traces.md), [sessions](docs/runtime/sessions.md) |
| Knowledge and what agents learned | `knowledge`, `learnings`, `memories` | [knowledge](docs/runtime/knowledge.md), [learnings](docs/runtime/learnings.md) |
| Company OS | `company` | [company](docs/runtime/company.md) |
| Recurring runs | `schedules` | [schedules](docs/runtime/schedules.md) |
| Toolkits, models, secrets | `toolkits`, `models`, `secrets` | [toolkits](docs/runtime/toolkits.md), [models](docs/runtime/models.md), [secrets](docs/runtime/secrets.md) |
| Overview | `status`, `health`, `metrics` | [status](docs/runtime/status.md) |
| Gated groups, raw HTTP API | `features`, `docs` | [features](docs/features.md), [docs](docs/runtime/docs.md) |

## Finding the rest

- `ixora --help`, `ixora <group> --help` and `ixora <group> <command> --help` work without an instance; `ixora help --json` prints the whole command tree.
- [docs/README.md](docs/README.md) indexes the per-command pages: flags, output, refusals, and mostly the scopes each command needs. Search them and [docs/troubleshooting.md](docs/troubleshooting.md) for the text of an error.
- Read [references/run-agents.md](references/run-agents.md) when choosing which agent or team should answer a request (Ixora Assistant included), running one from a script or in the background, or handling a run that pauses for approval, a Company Task's or Routine's run included.
- Read [references/investigate-a-run.md](references/investigate-a-run.md) when a run failed, was refused, is slow, hangs or gave a wrong answer, or when the user wants an agent to stop repeating a mistake.
- Read [references/schedules.md](references/schedules.md) when setting up a recurring run, or when a schedule did not fire or its runs fail.
- Read [references/team-setup.md](references/team-setup.md) when preparing an instance for several people or for a product (invites, shared agents, service accounts, provider keys), or when someone leaves.
- `ixora status` shows who you are, the connection each agent runs on for you, and what needs attention with the fixing command. `ixora instances` lists instances; `ixora docs` reads the instance's HTTP API.
- Piped output is JSON; `--json id,name` projects fields and `-o table` is for the user. Exit codes: `0` success, `1` refused or bad input, `2` server or network failure or a run that ended in error, `4` paused for approval. `schedules trigger` exits `0` for a paused run, and `company routines trigger` and `company tasks start` exit `1` for a failed or cancelled run.
- Times in JSON: `created_at` in the `-o json` output of `agents run` and `agents runs <run_id>` (teams too), and the `created_at`, `updated_at`, `triggered_at`, `completed_at` and `next_run_at` of schedules and Company records, are epoch seconds in UTC. Convert one with `jq '.created_at | todate'`, not by hand, and give the time as UTC. `sessions` and `traces` output has ISO 8601 times, a run's `created_at` in `sessions runs` included. Tables print readable times: Company tables in UTC (`2026-11-12 14:03`); a relative column (`3h ago`) prints its full UTC time with `-o wide`.

## Rules that are easy to get wrong

- **Destructive actions.** Before a command that deletes, archives, revokes or overwrites, say what it changes and wait for the user's go-ahead; run `--dry-run` first where it exists. Never add a flag that skips a prompt or an approval on your own: `--yes` (`-y`), `--force` (`workspace`) and `--bypass-confirmations`, nor `--purge` on `ixora stack uninstall`, which deletes the data volumes and all of `~/.ixora`, vault keys included; pass one only when the user asked for it. `ixora stack upgrade` migrates the database in place and, without a terminal, does not stop for a backup. `ixora logout` on a local stack removes the `admin` sign-in key, which only `ixora stack restart` replaces.
- **Which connection a run uses.** An unbound slot runs on the caller's default connection only when the agent is built in or the caller applied the version that runs; any other agent needs `ixora agents bind`. Scheduled, Routine and Task runs use bindings only, never a default connection, override or not, and an unbound slot refuses them (`409 bindings_required`).
- **Which model a run uses.** `--model` on a foreground `agents run` applies to that run only. Otherwise an agent runs on the first of: its override set with `ixora agents set-model`, the manifest's `model:` when the instance's catalog has it, the instance default (`ixora models default`). `ixora agents get` prints the model with the rule that chose it: `(override)` means `set-model` set it, not the manifest; the others are `(manifest preference)` and `(instance default)`. In JSON it is `runtime.model.rule`: `override`, `manifest` or `default`.
- **Approval pauses.** Ad-hoc SQL, CL, write tools and toolkit tools listed under `confirm` pause the run. The CLI prints the pending calls and exits `4`, and the run waits. `ixora agents continue <agent_id> <run_id> --session-id <session_id> --confirm` (or `--reject '<note>'`) resumes an agent run; a team run takes `ixora teams continue <team_id> <run_id> --session-id <session_id> --requirements '<json>'`. A paused Routine trigger or Task start also exits `4` and prints its continue command. A person continues only runs they started: another person's run is refused as not found, for an admin too. When Ixora Assistant runs an agent or team that pauses, the approval appears in the assistant's own conversation as its tool `continue_paused_run`, which itself needs approval and shows the agent's pending calls. Approving runs those calls and the assistant answers in the same chat. Rejecting makes the platform reject the paused run's calls with the person's note, so none of them runs. Only the chat that started the run can approve or reject it there, and a paused workflow cannot be approved there. The user decides every approval: show them the pending call and wait. Never pass `--confirm` or `--bypass-confirmations` on your own; `--bypass-confirmations` approves every call, writes and CL included.
- **Approval modes.** Never set an approval mode to `bypass` on your own (`agents set-approval`, `--default` included), and never to get past a pause: under `bypass`, SQL, writes and CL run without asking on the caller's IBM i profile. The user decides; give them the command.
- **The durable queue.** Background runs and Task runs are queued. Runs in one session execute one at a time; a full queue makes `--background` exit `2`. Continuing a paused background run is queued too: `continue` returns `PENDING`, and `ixora agents runs <run_id>` follows it.
- **Company OS.** A Task's executor is chosen while it is in Backlog; to change it later, move the Task back to Backlog. A Task in a proposed Project runs only after the Project is approved. Members hold only the Company `:read` scopes, so they change no Company record. The Routine template `summary` fails on every run, because Ixora configures no messaging interface.
- **Results stay on the instance.** Ixora delivers no run, Routine or Task result to Slack, email or a webhook; people read results in the CLI: run history, the Task, traces and sessions.
- **Gated groups.** `workflows`, `evals`, `approvals`, `schedules` and `workspace` are hidden from `--help` and refuse to run until enabled. `IXORA_FEATURE_<NAME>=1` enables one for a single command; `ixora features enable <name>` changes the user's config, so ask first.
- **Ids and terminals.** Built-in agent and team ids on a stack carry the instance id (`ibmi-agent--default`); copy ids from `ixora agents list`. A run id is not a trace id. `chat`, `sessions browse` and `traces browse` need a terminal, so suggest them to the user.
- **Credentials.** The user types every password, invite code, secret and header value: give them the command to run in their own terminal. Never put a credential on a command line or in a file, never pipe one to a `--*-stdin` option yourself, and never read `~/.ixora/.env`.
