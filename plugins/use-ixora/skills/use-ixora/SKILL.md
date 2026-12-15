---
name: use-ixora
description: >
  Ixora, an agent runtime for databases, including IBM i (Postgres, MySQL,
  SQLite and other MCP Toolbox sources), and its `ixora` CLI: runs agents and teams and handles
  their approval pauses, chats with Ixora Assistant, uploads documents
  (markdown, PDF) to an Ixora knowledge base and searches it, lists and
  changes Company OS Goals, Routines, Projects and Tasks (by status, such
  as backlog), and manages database connections, schedules, traces,
  sessions, toolkits, models, users, roles, and a local instance run with
  Docker or Podman. Reads the Ixora docs site for the CLI reference,
  guides and examples, and `--help` for the installed version. Use it whenever a
  request mentions Ixora, the ixora CLI, AgentOS or Ixora Assistant, or works
  with something kept in Ixora: its knowledge base, a Company Goal,
  Project, Routine or Task, or an Ixora agent, team, run, trace, session,
  connection or schedule, even in passing. Creating or changing an agent or
  team manifest (agent.yaml, team.yaml, SQL tools for an agent) belongs to
  build-ixora-agent.
allowed-tools: Bash(ixora:*), Bash(docker:*), Bash(podman:*), Bash(jq:*), Bash(cat:*), Bash(ls:*), Bash(grep:*), Bash(head:*), Bash(tail:*), Bash(which:*), Bash(command:*), Bash(curl:*), Bash(sed:*), WebFetch
---

# use-ixora

## What Ixora is

Ixora is an open source, self-hostable agent runtime for databases, including IBM i. An **instance** is one Ixora server, an API that hosts agents, teams and workflows. A **local** instance runs on this machine from a release's `compose.yaml` with Docker or Podman; a **remote** one runs elsewhere. Two clients use the same API:

- The **`ixora` CLI** covers the platform with deterministic commands and JSON output; the Company wiki and the queue's admin routes have no command (`ixora docs` shows the raw API). The CLI never starts, stops or configures an instance: a local one is managed with `docker compose` or `podman compose`. The runtime groups drive an instance, local or remote.
- **Ixora Assistant** (the team `superagent`) is the default agent of every instance. It runs any agent, team or workflow the person may run and holds the Company OS tools, all under that person's scopes. `ixora chat` opens it; `ixora chat --agent <id>` chats with one agent. Its member **Platform Builder** creates agents, teams and workflows from the chat. The other way to make an agent or a team is a manifest applied with `ixora agents apply` or `ixora teams apply` (build-ixora-agent).

How the parts relate:

- **Connections.** Agents reach a database only through connections stored on the instance. A connection has a **type** (`ibmi`, `postgres`, `mysql`, `sqlite`, or another MCP Toolbox type), a document that says where the database is and which login to use, and secrets kept in the instance's vault. A connection is **personal** (its owner's) or **instance** (an admin's, for everyone). There is no default connection.
- **Sources.** An agent declares its databases as **sources** in its manifest, and each source runs on one connection, chosen when the agent is applied. Everyone who runs the agent, and every schedule, Routine, Task and team, runs it on those connections, so the connection's login is the agent's authority.
- **Runs.** A run is one agent, team or workflow answering one message in a session, and leaves a trace. Some tool calls pause a run until a person approves them. Background runs go through the instance's **durable queue**.
- **Company OS.** Goals (objectives), their Sources (git, GitHub issues and pull requests, markdown, websites, Slack channels) and Routines (scheduled or on-demand runs on a Goal), Projects (outcomes, on a Goal or on their own) and Tasks (work in a Project, each done by a run; with no Project a Task goes into the Default Project), plus a wiki. **Mini Agent** (`miniagent`) is the default executor of Routines and Tasks; it is never listed and cannot be run directly. Company records are shared across the instance. `ixora company attention list` shows what waits on a person: proposals, Task questions, reviews and failed runs.
- **Roles.** Every user and service account holds one role, a named set of scopes: `admin`, `member`, or a custom role. Members see only their own sessions, traces, memories and schedules. A custom agent belongs to whoever first applied it; only its owner or an admin applies to it, rolls it back or sets its model. Scripts, products and MCP clients use service accounts.
- The instance also holds knowledge bases, learnings, memories, toolkits (external MCP servers agents call; they send data outside the instance), models and providers, secrets, and an audit trail.

## Read the docs site

The Ixora docs site, https://ixora-docs.mintlify.app, holds the CLI reference (every command's flags, output, refusals and the scopes it needs), the guides and the examples. It tracks the latest release, so read it instead of relying on memory. Every page is served as markdown when you append `.md` to its path.

- **Search** with a question or keywords. The results come back as markdown, each with the matching section and a `Path:` line naming its page; read the whole page by appending `.md` to that path. A result's `Source:` URL may use the host `ixora-docs.mintlify.site`, which serves the same site.

  ```bash
  curl -sG https://ixora-docs.mintlify.app/.well-known/search --data-urlencode 'q=approve a paused team run' | head -80
  ```

- **Read a page** by appending `.md` to its path. Reference pages are long (`cli/runtime/agents.md` is about 70 KB), so pull the section you need instead of reading the whole page:

  ```bash
  curl -s https://ixora-docs.mintlify.app/cli/runtime/agents.md | grep -n '^## '
  curl -s https://ixora-docs.mintlify.app/cli/runtime/agents.md | sed -n '/^## continue/,/^## /p'
  ```

- **List every page** with its one-line summary at https://ixora-docs.mintlify.app/llms.txt. Do not fetch `llms-full.txt`: it is the whole site in one file, over 1 MB.

The site has six tabs. `home/features` lists every task with the page to start from, so read it when you do not know where a topic lives. Every page ends with a `Next steps` table whose first row is the next page in the sidebar.

| Tab | Paths | Read it for |
|---|---|---|
| Get started | `home/*` | What Ixora is, install, the Quickstart, and how the parts relate |
| Build agents | `guides/build/*`, `guides/manifests/*`, `features/supported-databases` | Writing, testing, and changing agents and teams; every manifest key; which database types work |
| Use agents | `guides/cli/*` (running agents, approvals, inspecting runs, scripting), `guides/automate/*`, `guides/connect/*` | Running and approving, schedules and Company OS, MCP, ACP, the web UI and Slack |
| Deploy and operate | `guides/deploy/*`, `guides/setup/*`, `home/admins-and-members` | Deploying an instance, models, admins and members, and service accounts |
| Examples | `examples/*` | Complete agents and teams for Postgres, MySQL, SQLite and IBM i |
| Reference | `cli/overview`, `cli/instances`, `cli/runtime/<group>` (one page per command group, such as `cli/runtime/connections`) | Exact flags, output fields, exit codes, refusals and scopes |

A local instance is set up from `home/installation`. Global options, output formats and exit codes are in `cli/overview`.

## When the docs site is not enough

- **The installed CLI wins on flags.** The site documents the latest release, and the user's CLI may be older or newer. `ixora <group> <command> --help` shows the flags of the installed version, and `ixora help --json` prints its whole command tree. Both work without an instance or a network. When the site and `--help` disagree, follow `--help` and tell the user which version they run (`ixora --cli-version`).
- **Offline.** If the site cannot be reached, work from `--help` and the reference files below.
- **Error text.** Search the site for the message first; [references/troubleshooting.md](references/troubleshooting.md) maps common error messages to fixes.
- **Hidden groups.** `workflows`, `evals` and `approvals` have no page on the site: read [references/workflows.md](references/workflows.md), [references/evals.md](references/evals.md) and [references/approvals.md](references/approvals.md).
- **Choosing and running an agent.** Read [references/run-agents.md](references/run-agents.md) when choosing which agent or team should answer a request (Ixora Assistant included), running one from a script or in the background, or handling a run that pauses for approval, a Company Task's or Routine's run included.
- **The instance itself.** `ixora status` shows who you are, the agents and teams you may run and whether each is runnable, and what needs attention, with the command that fixes it. `ixora instances` lists instances, and `ixora docs` reads the running instance's own HTTP API.

## Read output as JSON

Always ask the CLI for JSON and parse it; never read or parse the table output.

- End every command you run with `--json`, or `--json id,name` to keep only those fields, and parse the result with `jq`. Do not use `-o table` or `-o wide`: tables shorten ids, cut long values, hide columns and show relative times, so a table is not safe to read or parse. Write your own summary of the parsed JSON for the user.
- Put `--json` last, or before `--`: it takes the next word as its field list. A field list that matches nothing prints a warning on stderr; run with bare `--json` to see the real field names (traces use `trace_id`, not `id`).
- Exit codes: `0` success, `1` refused or bad input, `2` server or network failure or a run that ended in error, `4` paused for approval. `schedules trigger`, `company routines trigger` and `company tasks start` exit `1` for a failed or cancelled run.
- Times in JSON: `created_at` in the `--json` output of `agents run` and `agents runs <run_id>` (teams too), and the `created_at`, `updated_at`, `triggered_at`, `completed_at` and `next_run_at` of schedules and Company records, are epoch seconds in UTC. Convert one with `jq '.created_at | todate'`, not by hand, and give the time as UTC. `sessions` and `traces` output has ISO 8601 times, a run's `created_at` in `sessions runs` included.

## Rules that are easy to get wrong

- **Destructive actions.** Before a command that deletes, archives, revokes or overwrites, say what it changes and wait for the user's go-ahead; run `--dry-run` first where it exists. Never add a flag that skips a prompt or an approval on your own: `--yes` (`-y`) and `--bypass-confirmations`; pass one only when the user asked for it. `docker compose down -v` (or `podman compose down -v`) deletes a local instance's database and vault key: run it only when the user asked for that. A newer image migrates the database when it starts, so suggest a volume backup before an upgrade.
- **Which connection a run uses.** Each source runs on the connection it resolved to when the agent was applied, for every caller, schedule, Routine, Task and team. `ixora agents sources <id> --json` shows them. An agent whose manifest sets `allow_override: true` takes `--connection <source>=<name>` on a foreground `agents run`, for that run only; background runs, schedules and service accounts cannot override. A run is refused with `409 connection_owner_disabled` when a source's connection belongs to a disabled user, and with `source_connection_gone` when the connection was removed: the owner applies the agent again on another connection.
- **Which model a run uses.** `--model` on a foreground `agents run` applies to that run only. Otherwise an agent runs on the first of: its override set with `ixora agents set-model`, the manifest's `model:` when the instance's catalog has it, the instance default (`ixora models default`). `ixora agents get` prints the model with the rule that chose it: `(override)` means `set-model` set it, not the manifest; the others are `(manifest preference)` and `(instance default)`. In JSON it is `runtime.model.rule`: `override`, `manifest` or `default`.
- **Approval pauses.** Ad-hoc SQL, CL, write tools and toolkit tools listed under `confirm` pause the run. The CLI prints the pending calls and exits `4`, and the run waits. `ixora agents continue <agent_id> <run_id> --session-id <session_id> --confirm` (or `--reject '<note>'`) resumes an agent run; a team run takes `ixora teams continue <team_id> <run_id> --session-id <session_id> --confirm` (or `--reject '<note>'`). A paused Routine trigger or Task start also exits `4` and prints its continue command. A person continues only runs they started: another person's run is refused as not found, for an admin too. When Ixora Assistant runs an agent or team that pauses, the approval appears in the assistant's own conversation as its tool `continue_paused_run`, which itself needs approval and shows the agent's pending calls. Approving runs those calls and the assistant answers in the same chat. Rejecting makes the platform reject the paused run's calls with the person's note, so none of them runs. Only the chat that started the run can approve or reject it there, and a paused workflow cannot be approved there. The user decides every approval: show them the pending call and wait. Never pass `--confirm` or `--bypass-confirmations` on your own; `--bypass-confirmations` approves every call, writes and CL included.
- **Approval modes.** Never set an approval mode to `bypass` on your own (`agents set-approval`, `--default` included), and never to get past a pause: under `bypass`, SQL, writes and CL run without asking on the agent's connections. The user decides; give them the command.
- **The durable queue.** Background runs and Task runs are queued. Runs in one session execute one at a time; a full queue makes `--background` exit `2`. Continuing a paused background run is queued too: `continue` returns `PENDING`, and `ixora agents runs <run_id>` follows it.
- **Company OS.** A Task's executor is chosen when it is accepted; `tasks accept` with the executor flags changes it while the Task is Ready, and any later change needs a move back to Backlog. A run that fails or is cancelled leaves the Task In review, like one that completes. A Task in a proposed Project runs only after the Project is approved. A Task's run is given only its brief and the context attached to the Task: attach wiki pages, Goal pages, other Tasks or Task files with `ixora company tasks context add`. A Task whose run asked a question waits until a person answers it with `ixora company tasks answer <id> --answer '<text>'` (`tasks list --needs-input` finds them). Members create Company records and change only the ones they own; an admin changes any. Only an admin adds, edits or restores a GitHub, Slack or disk Source. The Routine template `summary` posts a Goal summary through the instance's Slack bot, and it delivers only when the instance has a Slack bot and the Goal's `metadata.summary` names `slack` and a destination; otherwise each run fails.
- **Where results go.** People read results in the CLI: run history, the Task, traces and sessions. Ixora sends results to no email or webhook. Slack gets two kinds: an Ixora Assistant Slack bot posts the result of a background run or Task it started in the thread that started it, and the Routine template `summary` posts through the instance's Slack bot.
- **Local instances: Docker or Podman.** Find which the user has (`docker compose version`, `podman compose version`) and use that tool for every command; give both forms when you write instructions. Run compose commands in the folder that holds the instance's `compose.yaml`. The setup is download, `.env` with `DB_PASS`, `up -d`, `exec api python -m auth invite admin --role admin`, then `ixora instances add --invite`; the docs site's `home/installation` page has the exact commands. The invite code and password are credentials: the user types them.
- **Gated groups.** `workflows`, `evals`, `approvals` and `schedules` are hidden from `--help` and refuse to run until enabled. `IXORA_FEATURE_<NAME>=1` enables one for a single command; `ixora features enable <name>` changes the user's config, so ask first.
- **Ids and terminals.** Copy agent and team ids from `ixora agents list` and `ixora teams list`. A run id is not a trace id. `chat`, `sessions browse` and `traces browse` need a terminal, so suggest them to the user.
- **Credentials.** The user types every password, invite code, secret and header value: give them the command to run in their own terminal. Never put a credential on a command line or in a file, never pipe one to a `--*-stdin` option yourself, and never read `~/.ixora/.env`.
