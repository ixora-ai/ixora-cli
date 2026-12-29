# `ixora company`

Company OS organizes an instance's work. A **Goal** is an objective the company works toward. Each Goal has **Sources** it reads (git repositories, GitHub issues and pull requests, markdown files, websites, Slack channels) and **Routines** (runs of an agent, team, or workflow, on a cron schedule or on demand, that work on that one Goal). **Projects** are outcomes, and **Tasks** are units of work in a Project, each carried out by a run. A Project or a Task serves a Goal or stands on its own. `ixora company` reads and changes all of them, shows what waits on a person and the **Findings** agents reported, and sets up a first Goal from a file.

```bash
ixora company show
ixora company set [--name <name>] [--description <text>]
ixora company goals list | get [id] | create | update <id> | delete <id> | restore <id>
ixora company sources list | add | update <id> | remove <id> | restore <id>
ixora company routines list | get [id] | create | update <id> | trigger <id> | pause <id> | resume <id> | cancel <id> | runs <id> | archive <id> | restore <id>
ixora company projects list | get [id] | create | update <id> | approve <id> | complete <id> | cancel <id> | delete <id> | restore <id>
ixora company tasks list | get [id] | create | update <id> | accept <id> | answer <id> | start <id> | revise <id> | review <id> | complete <id> | cancel <id> | backlog <id> | cancel-run <id> | runs <id> | files [id] | file [id] [path] | delete <id> | restore <id>
ixora company tasks context list <id> | add <id> | remove <id> <entry_id>
ixora company attention list | counts
ixora company findings list | get <id> | ack [id]
ixora company apply <file> [--dry-run]
```

---

## Before you start

- **The instance must run with a company configured.** Otherwise every command exits `1` with `<instance> does not serve Company OS: its AgentOS runs without a company configured.`
- **Routines need the scheduler.** A scheduled Routine fires only when the instance's scheduler is on, and `trigger` fails with `Server unavailable: Scheduler is not running` without it. See [Before you schedule](schedules.md#before-you-schedule).
- **The instance must run agno 3.3.3 or later.** `findings` and the `report-finding` skill need agno 3.3.4 or later, which Ixora 1.1.2 runs.
- **Times** in tables are UTC (`2026-11-12 14:03`). In JSON they are epoch seconds, as the server sends them.

## Who can do what

Each route checks a scope; `ixora roles show <role>` lists what a role holds.

| Commands | Scopes |
|---|---|
| `show` | `company:read` |
| `set` | `company:write` |
| `goals list`, `get` | `goals:read` |
| `goals create`, `update` | `goals:write` |
| `goals delete`, `restore` | `goals:delete` |
| `sources list` / `add`, `update` / `remove` | `sources:read` / `sources:write` / `sources:delete`. A `github` or `slack` Source, and a Source read from the server's disk, also need the admin role |
| `routines list`, `get` | `routines:read` (`runs` also needs `schedules:read`) |
| `routines create`, `update`, `trigger`, `pause`, `resume` | `routines:write` and `schedules:write`, plus permission to run the Routine's executor |
| `routines cancel` | `routines:write` and `schedules:write`, plus permission to run the Routine's executor |
| `routines archive` | `routines:delete` and `schedules:delete` |
| `projects list`, `get` | `projects:read` |
| `projects create`, `update`, `approve`, `complete`, `cancel` | `projects:write` |
| `projects delete`, `restore` | `projects:delete` |
| `tasks list`, `get`, `runs` | `tasks:read` |
| `tasks files`, `file` | `tasks:read` and `wiki:read` |
| `tasks create`, `update` | `tasks:write` |
| `tasks revise`, `review`, `complete`, `cancel`, `backlog` | `tasks:read` and `tasks:write` |
| `tasks accept` | `tasks:read` and `tasks:write`, plus permission to run the executor it names |
| `tasks answer` | `tasks:read` and `tasks:write`, plus permission to run the Task's executor |
| `tasks cancel-run` | `tasks:read` and `tasks:write`, plus permission to run the Task's executor |
| `tasks start` | `tasks:read`, `tasks:write` and `wiki:read`, plus permission to run the Task's executor |
| `tasks delete` | `tasks:read` and `tasks:delete` |
| `tasks restore` | `tasks:delete` |
| `tasks context list` | `tasks:read` |
| `tasks context add` | `tasks:read`, `tasks:write` and `wiki:read` |
| `tasks context remove` | `tasks:write` |
| `attention list`, `counts` | `tasks:read`. `finding` items also need `findings:read` |
| `findings list`, `get` | `findings:read` |
| `findings ack` | `findings:read` and `findings:write` |
| `apply` | `goals:write`; `sources:write` when the file has Sources, and the admin role when one is read from the server's disk; `routines:write` and `schedules:write` when it has Routines. In a table, `apply` also reads `company-setup` first to report what it added; without `goals:read` it still applies and prints a shorter summary. |

Company records are shared to read: every user with the read scope sees every Goal, Source, Routine, Project, and Task.

A record belongs to the user who created it (`Created by`, `Owner`). The member role can create Goals, Projects, Tasks, and Routines, and change only what the member owns. An admin changes any record. A custom role follows the member rows: holding a Company `:write` or `:delete` scope does not let it change another user's record or write the company wiki; only `admin` does.

| Action | A member can when |
|---|---|
| Create a Goal; create a Project or Task, in any Goal or with no Goal | Always |
| Edit, archive, or restore a Goal (restore: also every Project and Task its archive took); write its wiki; add, edit or archive its Sources; create a Routine in it | They own the Goal |
| Archive a Goal or Project | They own it and every live Project and Task in it (archiving takes those too) |
| `apply` | No Goal exists yet, or they own the `company-setup` Goal |
| Edit, pause, resume, trigger, or archive a Routine | They own the Routine |
| Acknowledge a Finding; create or edit a Routine that has the `report-finding` skill | Never with the shipped member role, which lacks `findings:write` |
| Edit, approve, complete, cancel, archive, or restore a Project (restore: also every Task its archive took) | They own the Project |
| Edit, accept, answer, start, review, cancel, archive, or restore a Task; attach or remove its context | They own the Task |
| Write the company wiki; delete a Routine for good | Never (admin) |
| Add, edit or restore a Source read from the server's disk (`markdown`, or `git` that is not an `https://` URL), also through `apply` | Never (admin) |
| Add, edit or restore a `github` or `slack` Source, also through `apply` | Never (admin) |

- A change to someone else's record exits `1` with the server's message, for example `Error: Only this Task's owner or an admin may change it.` (the API answers `403` with `error_id: not_owner`).
- A record your service account created is yours too, whichever credential you use.
- A Project or Task an agent proposes belongs to the user whose chat or Routine the agent ran in, so that user approves or accepts it.
- A Task runs as its owner. A Routine runs as its owner.
- A Routine or Task that reaches a database runs on the agent's own [sources](agents.md#sources-agent_id--sources-check-agent_id): each source runs on the connection the agent was applied with, the same one a direct run or a plain schedule uses. When a source's connection was removed or its owner is disabled, a tool call on that source fails with the server's sentence, which names the `ixora agents apply --connection` command that fixes it.

### Agents in Company

Every manifest agent has the Company tools, unless its manifest says `company: false` ([manifest keys](agents.md#the-manifest)). With them an agent lists Goals, Projects, Tasks, and Findings, proposes a Project or a Task, and reports a Finding. It cannot accept, approve, edit, or delete a record.

Team leaders do not have them. Ixora Assistant works with Company records through its own tools.

- In a chat, the agent asks before it proposes.
- In a Routine or Task run, the agent proposes without asking, and only in that run's Goal.
- A Routine run proposes Projects and Tasks, and reports Findings when the Routine has the `report-finding` skill. A Task or a Finding cites the tools the agent called in that run as its evidence.
- A Task proposed in a Routine run needs a proposal key. The same key in the same Goal returns the Task proposed before, also a finished one.
- The agent's final reply in a Task run is saved as the Task's result.

---

## `show` and `set`

```bash
ixora company show
ixora company set --name ACMEDEV --description 'IBM i operations for ACMEDEV'
ixora company set --description ''     # clear the description
```

`set` reads the current details first and saves only if nobody changed them since. When someone did, it exits `1` with `The company details changed while saving. Run the command again.`

---

## Goals

```bash
ixora company goals list [--include-deleted] [--sort-by created_at|updated_at] [--sort-order asc|desc]
ixora company goals get [id] [--include-deleted]
ixora company goals create --name Payroll [--objective <text>] [--metadata <json>]
ixora company goals update <id> [--name <name>] [--objective <text>] [--metadata <json>]
ixora company goals delete <id> [--yes] [--dry-run]
ixora company goals restore <id>
```

- `list` columns: `ID`, `NAME`, `PROJECTS`, `OPEN TASKS` (backlog, ready, in progress, in review), `ROUTINES`, `SOURCES`, `ARCHIVED`, `UPDATED`. The Routine and Source counts leave out archived and removed records. Archived Goals are left out unless `--include-deleted`.
- `get` shows the task counts by status, the Routine count with the linked Routine ids, the Source count, and the archive window. Without an id, it asks you to choose in a terminal.
- `--metadata` takes a JSON object, such as `'{"archive_window_days": 30}'`. On `update` it replaces the whole object; the linked Routine ids are kept.
- `update --objective ''` clears the objective.

### Archiving a Goal

`delete` archives the Goal with its Projects, Tasks and Routines. It asks first; pass `--yes` to skip the prompt, which is required without a terminal. `--dry-run` checks the Goal exists and prints the plan as JSON.

The server refuses while any Task is ready, in progress, or in review, whoever owns it: that check comes before the owner check. The CLI lists those Tasks:

```text
Error: Cannot archive with active Tasks. Finish or cancel them first:
  3f0c9e4a-…  Clear QSYSOPR message backlog
```

The server also refuses while one of the Goal's Routines is running:

```text
Error: Routine <id> is running. Wait for its run to finish, or stop it with `ixora company routines cancel <id>`, then archive the Goal again.
```

Archiving the Goal archives each of its Routines, whoever owns the Routine; the Goal owner's permission is the only one checked. The Routines keep their run history. They leave `routines list` and show with `--include-deleted`, and the archived Goal shows no Routines. A Routine that a person archived before keeps its own archive. The Goal's Sources stop appearing in `sources list`. `routines restore` on one of the Routines exits `1` with ``The Routine's Goal is archived. Restore it with `ixora company goals restore <goal_id>`, or pause or archive the Routine.``

`restore` brings back an archived Goal with the Projects, Tasks and Routines its archive took. When that archive took another user's Project or Task, only an admin may restore it: a member gets `409 not_owner`. An on-demand Routine comes back as it was. A scheduled Routine that was enabled comes back paused, because its next run time is out of date; start it again with `routines resume`. A Routine that a person archived stays archived. `restore` exits `1` with `Goal is not archived.` for an active Goal. Archiving `company-setup` stops `apply` until you restore it.

---

## Sources

```bash
ixora company sources list [--goal <id>] [--include-deleted]
ixora company sources add --goal <id> --type git --ref https://github.com/acme/payroll \
  [--credential-ref GITHUB_TOKEN] [--config '{"branch": "main", "paths": ["docs"]}']
ixora company sources update <id> [--ref <reference>] [--config <json> | --reset-config]
ixora company sources remove <id> [--yes] [--dry-run]
ixora company sources restore <id>
```

| `--type` | `--ref` |
|---|---|
| `git` | A GitHub HTTPS repository URL, or an absolute path on the server (read only; admin only) |
| `github` | A repository as `owner/repo`; the Goal reads its issues and pull requests (admin only) |
| `markdown` | A markdown file on the server (admin only) |
| `website` | A public `http` or `https` URL |
| `slack` | A channel name such as `#ops`, or a channel ID; read through the instance's Slack interface (admin only) |

- Only an admin adds, edits or restores a `github` or `slack` Source, or a Source read from the server's disk: a `markdown` Source, or a `git` Source that is not an `https://` URL. A member gets `403 not_owner` with the server's message, such as `Only an admin may add, edit or restore a GitHub or Slack Source.`
- Every user with `sources:read`, which members hold, can read the whole file or folder behind such a Source through the agents' Company tools. Add only paths every member may read.
- A reference cannot carry credentials, a query string, or a fragment.
- `--credential-ref` names an environment variable on the server that holds the credential. It is never the secret itself.
- `--config` accepts `paths` (a list of file paths) and, for `git`, `branch`. A `github` Source takes `kinds` (`issues`, `pull_requests`), `state` (`open`, `closed`, `all`), `labels` and `days`; a `slack` Source takes `lookback_hours` and no `--credential-ref`.
- `update` changes what a Source reads: `--ref` replaces the reference, `--config` replaces the whole config, and `--reset-config` clears it so the Source reads with its defaults. The type and credential stay. The server checks the new values as it does on `add`.
- Adding the same reference twice creates two Sources.
- `remove` asks first, like `goals delete`. `--dry-run` prints the plan without checking the Source exists: the server has no single-Source read.

---

## Routines

A Routine's name is unique within its Goal: reusing one exits `1` with `A Routine named '<name>' already exists on Goal <id>.` Tables show the name you gave; the server stores it as `<goal_id>.<name>`.

```bash
ixora company routines list [--goal <id>] [--include-deleted] [--sort-by <field>] [--sort-order asc|desc]
ixora company routines get [id] [--include-deleted]
ixora company routines runs <id>
```

- `list` columns: `ID`, `NAME`, `GOAL`, `SCHEDULE` (the cron expression, or `on demand`; `cron` under `-o json`), `ENABLED`, `LAST RUN`, `NEXT RUN`, `ARCHIVED`. `--sort-by` takes `created_at`, `updated_at`, `next_run_at`, `schedule_type`, or `enabled`.
- `get` shows the Routine's fields, `Template` and `Skills` among them. Without an id it asks you to choose in a terminal.
- `runs` columns: `ID`, `ATTEMPT`, `STATUS`, `RUN ID`, `TRIGGERED`, `COMPLETED`, `BY`, `ERROR`. `ERROR` is the HTTP status and the refusal's `error_id` (for example `403 schedule_owner_denied`), or the error message; `-o json` has the full error.

### `create`

```bash
ixora company routines create --goal <id> --name nightly --template refresh --cron '0 2 * * *'
ixora company routines create --goal <id> --name intake --instructions 'Turn new issues into Tasks'
ixora company routines create --goal <id> --name evidence --skill scan-sources --skill propose-task
```

| Flag | Effect |
|---|---|
| `--template refresh\|intake\|summary` | Start from built-in instructions. `summary` posts a summary of the Goal through the instance's Slack bot. It delivers only when the instance has a Slack bot (`ixora interfaces add slack`) and the Goal's metadata names `slack` and a destination, for example `--metadata '{"summary": {"interface": "slack", "destination": "#ops"}}'`. Otherwise each run fails with `Goal summary requires an interface and destination` or `Summary interface is not configured on AgentOS`. |
| `--skill scan-sources\|propose-task\|report-finding` | Apply a built-in skill. Repeat the flag for more than one; the Routine applies them in the order you give, before its own instructions. `scan-sources` reads each readable Source of the Goal and collects evidence. `propose-task` proposes a Backlog Task from that evidence when the instructions call for one, and leaves acceptance to the auto-accept policy. `report-finding` reports up to three Findings a run; without it, a Routine run cannot report a Finding. A skill cannot be added or removed later: create a new Routine for that. |
| `--instructions <text>` | What the Routine does. Required without `--template` or `--skill`. |
| `--executor-type agent\|team\|workflow`, `--executor-id <id>` | What runs it. Give both, or neither to use Mini Agent. |
| `--cron <expr>` | Run on this schedule. Without it the Routine runs only when triggered. |
| `--timezone <tz>` | Timezone for `--cron`. Default `UTC`. |
| `--disabled` | Create it paused. |
| `--auto-accept [policy]` | Let the Routine accept the work it proposes. Default: off, so its proposals wait for a person. Bare for the default policy, or a policy JSON object such as `'{"max_open": 2}'`. Only a person can set it, not a service account. |

### `update`

```bash
ixora company routines update <id> --cron '0 6 * * 1-5' --timezone America/Chicago
ixora company routines update <id> --on-demand --no-auto-accept
```

Takes `--name`, `--instructions`, `--executor-type`/`--executor-id`, `--cron` or `--on-demand` (clears the schedule), `--timezone`, and `--auto-accept [policy]` or `--no-auto-accept`. On a Routine with skills, `--instructions ''` removes its own instructions and keeps the skills. The skills themselves do not change. Use `pause` and `resume` to change whether it is enabled. Changing the executor while a run is live exits `1` with ``A run of this Routine is in progress. Wait for it to finish, or stop it with `ixora company routines cancel <id>`, then try again.``

### `trigger`, `cancel`, `pause`, `resume`

- `trigger` runs the Routine now and waits for the run to finish, up to the Routine's own timeout. `--timeout <seconds>` waits less; the run keeps going on the server. `--dry-run` checks the Routine exists without running it.
- A run that ends `failed` or `cancelled` prints the run, then `Error: Routine <name> run <status>: <error>`, and exits `1`. Under JSON output the run row is still printed.
- A run that ends `paused` is waiting for a person to approve a tool call. `trigger` prints the run, then `Routine <name> run is waiting for approval.` and the executor run's pending calls with the command that resolves them, and exits `4`:
  - agent: `ixora agents continue <run_id> --confirm` or `--reject`.
  - team: `ixora teams continue <team_id> <run_id> --session-id <session_id> --confirm` or `--reject`.
  - workflow: `ixora workflows continue <workflow_id> <run_id> --session-id <session_id> '<step_requirements JSON>'`.

  The executor run is added to the background-run cache, so `ixora <agents|teams|workflows> runs <run_id>` polls it, and `-o json` shows the `requirements[]` or `step_requirements[]` to resolve. The Routine's run row stays `paused`; continuing the executor run finishes the work, and the same `runs <run_id>` shows its result. See [Instances with a durable job queue](agents.md#instances-with-a-durable-job-queue).
- `cancel` stops the Routine's running run. A live run stops at its next checkpoint, and `routines runs` shows the result. A Routine with no running run exits `1` with `Routine has no running run`.
- `pause` stops a scheduled Routine from firing. An on-demand Routine cannot be paused.
- `resume` re-enables it.

### `archive`

`archive` pauses the Routine, hides it from `list`, and unlinks it from its Goal. It asks first; `--yes` skips the prompt and `--dry-run` prints the plan. It refuses the same way while a run is live. `ixora company routines restore <id>` brings back an archived Routine, and `ixora company sources restore <id>` a removed Source.

---

## Projects

A Project is an outcome. It serves one Goal, or stands on its own when created without `--goal`. It starts `proposed`; its Tasks can run only after it is approved.

Every company has one **Default Project** (id `default`, name `Default`). It holds the Tasks that fit no other Project, has no Goal, and is always `active`. The server stores it the first time a Task uses it, and `projects list` shows it from then on. It cannot be edited, approved, completed, cancelled, or archived: each exits `1` with the server's sentence.

| Status | Moves to | Command |
|---|---|---|
| `proposed` | `active` | `approve` |
| `proposed`, `active` | `cancelled` | `cancel` |
| `active` | `done` | `complete` |

`done` and `cancelled` are final.

```bash
ixora company projects list [--goal <id> | --no-goal] [--status proposed|active|done|cancelled] [--include-deleted] [--sort-by created_at|updated_at] [--sort-order asc|desc]
ixora company projects get [id] [--include-deleted]
ixora company projects create --name 'Quiet the operator queue' [--goal <id>] [--outcome <text>] [--target-date 2026-12-31]
ixora company projects update <id> [--name <name>] [--outcome <text>] [--target-date <date>]
ixora company projects approve <id> [--reason <text>]
ixora company projects complete <id> [--reason <text>]
ixora company projects cancel <id> [--reason <text>] [--yes] [--dry-run]
ixora company projects delete <id> [--yes] [--dry-run]
ixora company projects restore <id>
```

- `list` columns: `ID`, `NAME`, `GOAL`, `STATUS`, `OPEN TASKS` (backlog, ready, in progress, in review), `TARGET`, `ARCHIVED`, `UPDATED`. `GOAL` is blank for a Project with no Goal and for the Default Project.
- `list --no-goal` lists only Projects with no Goal. The Default Project has no Goal, so it is in this list once the server has stored it. `--goal` and `--no-goal` together exit `1` with `Pass --goal or --no-goal, not both.`
- `get` shows the outcome, target date, and task counts by status. `Default Project` reads `yes` for the Default Project. Without an id, it asks you to choose in a terminal.
- `--target-date` takes a date (`2026-12-31`) or epoch seconds (9 or more digits; `20261231` is refused). On `update`, `--outcome ''` and `--target-date ''` clear the value.
- `approve`, `complete`, and `cancel` record a reason on the Project. Without `--reason` the reason is `Approved`, `Completed`, or `Cancelled`.
- `complete` is refused while a Task is open: `Error: Project has open Tasks: <title> (<id>). Complete or cancel them first.`
- `cancel` cannot be undone, so it asks first; `--yes` skips the prompt, which is required without a terminal. `--dry-run` checks the Project exists and prints the plan.
- `delete` archives the Project with its Tasks, and asks first like `cancel`. The server refuses while a Task is ready, in progress, or in review, and the CLI lists those Tasks, as for `goals delete`. `restore` brings back the Project with the Tasks its archive took; when that took another user's Task, only an admin may restore it (`409 not_owner`).

---

## Tasks

A Task belongs to one Project. In a Project that has a Goal, the Task takes that Goal. In the Default Project it has the Goal you name, or none. Its status moves through these stages:

| Status | Meaning |
|---|---|
| `backlog` | Proposed, not accepted |
| `ready` | Accepted, with an executor; not started |
| `in_progress` | A run is queued or going |
| `in_review` | The run ended (completed, failed, or cancelled); waiting for a person to review it, or to answer the question the run asked |
| `done` | Done |
| `cancelled` | Cancelled; it can be moved back |

```bash
ixora company tasks list [--goal <id> | --no-goal] [--project <id>] [--status <status>] [--failed] [--needs-input] [--include-deleted] [--sort-by created_at|updated_at] [--sort-order asc|desc]
ixora company tasks get [id] [--include-deleted]
ixora company tasks create --title 'Clear QSYSOPR backlog' [--project <id>] [--goal <id>] [--brief <text>]
ixora company tasks update <id> [--title <title>] [--brief <text>] [--project <id>]
ixora company tasks runs <id>
ixora company tasks files [id] [--limit <n>] [--page <n>]
ixora company tasks file [id] [path] [--offset <n>]
ixora company tasks delete <id> [--yes] [--dry-run]
ixora company tasks restore <id>
```

- `list` columns: `ID`, `TITLE`, `PROJECT`, `STATUS`, `EXECUTOR` (`<type>:<id>`), `LAST RUN` (the run's status), `ARCHIVED`, `UPDATED`. `--failed` lists only Tasks whose last run failed or was cancelled. `--needs-input` lists only Tasks whose run asked a person a question; `STATUS` reads `in_review (needs input)` for them.
- `list --no-goal` lists only Tasks with no Goal. A Task in the Default Project can have a Goal, so this is not the same list as `--project default`. `--goal` and `--no-goal` together exit `1`, as on `projects list`.
- `get` shows the status, executor, brief, last run, the run's error and result, the question the run asked with the attempt that asked it, how long the Task has waited, the session id, and the steps the Task allows next. `Next steps` names the commands that apply now; `Blocked` names the others with the server's reason. For a Backlog Task, `start` needs `--executor-type` and `--executor-id`. Without an id, it asks you to choose in a terminal. The result is cut at 500 characters; `-o json` has all of it.
- `create` adds the Task to Backlog. Without `--project` it goes into the Default Project. `--goal` is needed only there: in any other Project the Task takes the Project's Goal, and a different `--goal` is refused.
- `update` changes the title, brief, or Project. Outside Backlog only the title and the Project can change: anything else exits `1` with `The Task is accepted, so only its title and Project can change. Move it back with ixora company tasks backlog <id> to change the rest.`
- `update --project <id>` moves the Task. A Task that has a Goal moves to another Project of that Goal, or to the Default Project (`--project default`). A Task with no Goal takes the Goal of the Project it moves into. An accepted Task moves while it is Ready, In review, or Done, into an active Project; the server's refusal says why when it does not.
- `runs` lists the Task's runs, over every executor it had: `RUN ID`, `TYPE`, `EXECUTOR`, `STATUS`, `CREATED`, `UPDATED`.
- `files` lists the files the Task's runs wrote: `PATH`, `BYTES`, `VERSION`, `UPDATED`. `--limit` is at most 200. `file` prints one of them; pass the path as `files` lists it. Without an id or path, both ask you to choose in a terminal. See [Files](#files).
- `delete` archives the Task and asks first; `--yes` skips the prompt, which is required without a terminal. A Task whose run is live is refused with `Task <id> has a live run. Cancel it first with ixora company tasks cancel-run <id>.`, also under `--dry-run`. `restore` brings it back.

### A Task's context

A Task's run is given its brief and the context attached to the Task, and nothing else of the company. Each context entry is a reference that the run reads when it starts.

```bash
ixora company tasks context list <id>
ixora company tasks context add <id> --wiki wiki/priorities.md
ixora company tasks context add <id> --goal-page goals/<goal-id>/status.md
ixora company tasks context add <id> --task <task_id>
ixora company tasks context add <id> --task-file tasks/<task-id>/report.md
ixora company tasks context remove <id> <entry_id>
```

| `add` flag | Attaches |
|---|---|
| `--wiki <path>` | A company wiki page. A path without `wiki/` gets it. |
| `--goal-page <path>` | A page of a Goal, such as `goals/<goal-id>/status.md`. |
| `--task <task_id>` | Another Task: its title, status, result and files. |
| `--task-file <path>` | A file a Task wrote, such as `tasks/<task-id>/report.md`. |

- `add` takes exactly one flag. No flag, or more than one, exits `1` before the CLI calls the server.
- `list` columns: `ENTRY ID`, `KIND`, `REFERENCE`, `ADDED BY`, `ADDED`. `tasks get` shows the same entries in its `Context` row.
- `remove` takes an entry id from `list`.
- A reference the Task already holds is not added twice. `add` then prints `Task <id> already holds this reference. Nothing changed.` and exits `0`.
- A Task holds at most 50 entries.
- The context of a done or cancelled Task cannot change: `Task <id> is done, so its context cannot change.` (exit `1`).
- A reference that names nothing is refused with the server's reason, for example `wiki/missing.md does not exist. Attach a file that exists.` (exit `1`).
- Only the Task's owner or an admin changes its context: `Only Task <id>'s owner or an admin may change its context.` (exit `1`).
- A Task's own run cannot change its context.

### Moving a Task

| Command | Moves to | Notes |
|---|---|---|
| `accept <id> [--executor-type agent\|team\|workflow --executor-id <id>]` | `ready` | Names the executor. Without the flags the Task keeps its executor, or runs on Mini Agent when it has none. On a Ready Task, `accept` with the flags changes the executor. The new executor starts from the brief, in a new session when the earlier executor already ran the Task. An In review Task is refused; use `revise`. |
| `revise <id> --reason <feedback>` | `ready` | From In review only; any other status is refused. The reason is the feedback the next run acts on. A Task whose run asked a question is refused with the question; use `answer`. |
| `answer <id> --answer <text>` | `ready` | For a Task whose run asked a question. The answer starts the next attempt. |
| `review <id>` | `in_review` | Needs an earlier run unless the Task is In progress. |
| `complete <id>` | `done` | Needs an earlier run unless the Task is In review. |
| `cancel <id>` | `cancelled` | |
| `backlog <id>` | `backlog` | Withdraws the acceptance. The Task keeps its executor and any review feedback that is still pending, and the next attempt on that executor starts with them. Pass the executor flags to `accept` to choose another executor, which starts from the brief. |

Each but `answer` takes `--reason <text>`; without it the reason is `Accepted`, `Moved to review`, `Completed`, `Cancelled`, or `Returned to Backlog` (`revise` requires it).

The CLI reads the Task first and checks the move against the steps the server allows (`allowed_transitions`). A move it does not allow exits `1` without changing anything, with the reason and the steps that apply:

```text
Error: Cannot complete Task 3f0c9e4a-…: Completion requires a previous Task attempt. Next steps it allows: backlog, start, cancel.
```

A Task whose run is going cannot leave In progress. Cancel the run with `cancel-run <id>`, then move the Task.

### Answering a Task's question

A run can end by asking a person a question. The Task then waits In review, and `tasks get` shows the question:

```text
Question:       Which library holds the payroll files, ACMEDEV or ACMEPRD? (attempt 2)
Next steps:     backlog, answer, complete, cancel
```

```bash
ixora company tasks answer <id> --answer 'ACMEDEV'
```

`answer` moves the Task to Ready and sends the answer for the attempt that asked, so the next attempt starts with the question and the answer. When another answer or run came first, it exits `1` with `Task <id> changed since it was read.` Read the Task again with `tasks get`. `revise`, `accept` and `start` on such a Task exit `1` with the question and the `answer` command.

The steps the server lists do not check the Project. A move to Ready in a proposed Project exits `1` with `Task <id>'s Project is proposed. Approve it first with ixora company projects approve <project_id>.`, and a move in a cancelled Project with `Task <id>'s Project is cancelled, so the Task can only be cancelled.`

### `start`

```bash
ixora company tasks start <id>                                                  # a Ready Task, on its executor
ixora company tasks start <id> --executor-type agent --executor-id ibmi-agent   # a Backlog Task: accept and start
ixora company tasks start <id> --no-wait
ixora company tasks start <id> --dry-run
```

`start` starts a run of the Task through the instance's durable queue, then reads the Task every 3 seconds until the run settles. It runs:

- a Ready Task, on its executor;
- a Backlog Task with `--executor-type` and `--executor-id`, which accepts it onto that executor;
- an In review Task again, as a new attempt without review feedback (use `revise` to send feedback). This is also the retry after a run that failed or was cancelled: every ended run leaves the Task In review.

Starting a Task whose run is going joins that run and waits for it. The executor is chosen when a Task is accepted, or when a Backlog Task starts with the executor flags. The automation tick also starts accepted Ready Tasks on its own, so `start` is needed only to run one now.

`start` waits until the run settles, with no time limit. `--timeout` limits each request, not the wait. Use `--no-wait` in scripts that must not block.

| Outcome | Output | Exit |
|---|---|---|
| The run completes and its result is saved | The Task, then `Success: Task <title> run completed; the Task is <status>.` | `0` |
| The run fails or is cancelled | The Task, now In review, then `Error: Task <title> run failed: <error>.` or `Error: Task <title> run was cancelled.` | `1` |
| Someone moves the Task while its run is queued | The run is withdrawn: the Task, then `Error: Task <title> run was cancelled.` | `1` |
| A later run replaced this one | The Task, then `Error: Run <run_id> is no longer Task <title>'s last run: run <run_id> started after it. See both with ixora company tasks runs <id>.` | `1` |
| The server refuses the start | `Error:` with what to do (below) | `1`; `2` for a server fault such as `503` |
| A read fails while waiting | `Error: Stopped waiting for run <run_id>: <error> The run keeps going on the server; follow it with ixora company tasks get <id>.` | `1` or `2`, as for the error |
| The run pauses for a tool confirmation | The Task, `Task <title> run is waiting for approval.`, the pending calls, and the command that resolves them | `4` |

A paused run is handled as for `routines trigger`: the executor run is added to the background-run cache, so `ixora <agents|teams|workflows> runs <run_id>` polls it, and the continue command for its executor kind is printed. When the executor run cannot be read, the CLI prints `Could not read the paused run <run_id>: <error>` and still exits `4`. Continuing the run finishes the work; `tasks get <id>` then shows the Task in review.

Refusals:

| Server refusal | CLI message |
|---|---|
| An executor for a Task that is not in Backlog | `The executor is chosen when a Backlog Task is accepted or starts, and Task <id> is <status> on <executor>. Run ixora company tasks start <id> without --executor-type and --executor-id. To choose another, a Ready Task takes ixora company tasks accept <id> --executor-type <type> --executor-id <id>; any other moves back with ixora company tasks backlog <id> first.` |
| A Backlog Task started without the executor flags, even one that has an executor | `Task <id> is in Backlog. Accept it first with ixora company tasks accept <id>, or name its executor: ixora company tasks start <id> --executor-type agent --executor-id <id>.` |
| The Project is proposed | `Task <id>'s Project is proposed. Approve it first with ixora company projects approve <project_id>.` |
| The earlier run is still being released from the queue | `Task <id>'s earlier run is still being released from the queue. Start it again in a few seconds; ixora company tasks get <id> shows its last run.` |
| The run asked a question that is not answered yet | `Task <id>'s run asked a question. Read it with ixora company tasks get <id>. Answer it with ixora company tasks answer <id> --answer '<text>'; the next attempt starts with the answer.` |
| The last run completed and the Task is not In review or Ready (rare) | `Task <id>'s last run completed and the Task is <status>. Move it to review with ixora company tasks review <id>, then start or revise it.` |

- `--no-wait` returns once the run is queued. In a table it prints `Task <title> run <run_id> is <status>.`; under JSON output, `{run_id, session_id, status}`. A script that used `--no-wait` polls `ixora company tasks get <id> --json status,last_run`; running `start` again can start a new attempt once the first has finished.
- `--dry-run` checks the Task exists and prints the plan, with the executor when one is given, without starting it.
- Ctrl-C stops waiting. The run keeps going on the server; follow it with `tasks get <id>`.

### `cancel-run`

`cancel-run <id>` cancels the Task's live run (pending, running, or paused). The Task moves to In review; start it again with `start`, or move it with `revise`, `cancel`, or `backlog`. A Task with no live run exits `1` with `Task <id> has no live run.` A run that ends before the cancel arrives exits `1` with `Run <run_id> of Task <id> has already ended.`

---

## Files

Agents write files while they work, and each Task has its own folder. `tasks files` lists a Task's folder, and `tasks file` prints one file from it.

- `tasks files` columns: `PATH`, `BYTES`, `VERSION`, `UPDATED`. `--limit` is at most 200.
- `tasks file` prints the whole file. The server returns at most 40,000 characters a read, so the CLI reads on until the end. `--offset <n>` reads one part only, from that character, and prints the offset of the next part on stderr. `-o json` returns `content`, `metadata`, and `next_offset`.
- Without a path, `tasks file` asks you to choose from the 50 newest files in a terminal.
- A path that does not exist exits `1` with `File not found.`
- The files are read-only from the CLI.
- The instance must run agno 3.2.1 or later. An older one exits `1` with `<instance> does not serve Company files: its AgentOS needs agno 3.2.1 or later, with a company configured.`

---

## Attention

`attention` shows what waits on a person: a proposed Project, a proposed Task in Backlog, a Task whose run asked a question, a Task in review, a Task whose run failed, and a Finding nobody has acknowledged.

```bash
ixora company attention list [--view me|shared|team|all] [--kind <kind>] [--goal <id>] [--creator-type <type>] [--creator-id <id>] [--limit <n>] [--page <n>]
ixora company attention counts [--view me|shared|team|all] [--kind <kind>] [--goal <id>] [--creator-type <type>] [--creator-id <id>]
```

| Flag | Selects |
|---|---|
| `--view me` | Items waiting on you: the outcome of a run you started |
| `--view shared` | Items waiting on no one person |
| `--view all` | Every item you can read |
| `--view team` | The server's default: the shared items, plus everyone's outcomes when the caller has no user identity |
| `--kind` | `project_proposed`, `proposed`, `needs_input`, `in_review`, `failed` or `finding` |
| `--creator-type`, `--creator-id` | Who created the item: `user`, `routine`, `schedule`, `service_account` or `unknown`, and its id |

- `list` columns: `KIND`, `ID`, `TITLE`, `GOAL`, `CREATED BY` (`<type>:<id>`), `WAITING ON`, `SINCE`, `QUESTION OR REASON`. The oldest item comes first. `-o json` also has the item's Sources and the actions it allows.
- `counts` shows the total and the count of each kind, with the same filters.
- Answer a `needs_input` item with `tasks answer <id>`, accept a `proposed` one with `tasks accept <id>`, and approve a `project_proposed` one with `projects approve <id>`. Acknowledge a `finding` one with `findings ack <id>`.

---

## Findings

A **Finding** is what a Routine or an agent learned about a Goal: a conclusion, why it matters, and the evidence behind it. Each new Finding waits until someone acknowledges it.

```bash
ixora company findings list [--goal <id>] [--routine <id>] [--pending] [--limit <n>] [--page <n>]
ixora company findings get <id>
ixora company findings ack <id> | --goal <id> | --all
```

- `list` shows a Goal's Findings, or the company-wide ones without `--goal`, newest first. `--routine` keeps those one Routine reported, and `--pending` those nobody has acknowledged.
- `list` columns: `ID`, `TITLE`, `GOAL`, `REPORTED BY` (`agent:<id>`, `team:<id>` or `routine:<id>`), `REPORTED`, `ACKNOWLEDGED`.
- `get` shows what was found, why it matters, the uncertainty, the recommendation, and the evidence. Each evidence line names the Source or the agent tool it came from.
- `ack` takes exactly one of a Finding id, `--goal <id>` (every pending Finding of that Goal) and `--all` (every pending company-wide Finding). Anything else exits `1` with `Pass a Finding ID, --goal <id> or --all.`
- Acknowledging clears a Finding for everyone. The shipped member role reads Findings and cannot acknowledge them.

---

## `apply`: set up from a file

`apply` creates the setup Goal, with the id `company-setup`, and its Sources and Routines in one request. Use it on an instance with no Goals yet.

```yaml
# company.yaml
name: Payroll
objective: Keep ACMEDEV payroll jobs healthy
sources:
  - type: git
    reference: https://github.com/acme/payroll
    config: {branch: main}
routines:
  - name: nightly
    template: refresh
    cron: "0 2 * * *"
  - name: intake
    instructions: Turn new issues into Tasks
```

```bash
ixora company apply company.yaml --dry-run    # validate and print the request; nothing is sent
ixora company apply company.yaml
```

JSON files work too. The file holds:

| Key | Notes |
|---|---|
| `name` | Required. |
| `objective`, `metadata` | Optional. |
| `sources` | A list of `{type, reference, credential_ref?, config?, id?}`, as for `sources add`. |
| `routines` | A list of `{name, template?, skills?, instructions?, executor_type?, executor_id?, cron?, timezone?, enabled?}`, as for `routines create`. `skills` is a list of the names `routines create --skill` takes, such as `[scan-sources, propose-task]`. `auto_accept` is not accepted here. A Routine from `apply` has auto accept off; turn it on with `routines update <id> --auto-accept` after applying. |

The CLI checks the file before sending it: unknown keys, a missing name, a bad Source type, a Routine without a template, skills or instructions, an unknown or repeated skill, a lone executor field, and duplicate Routine names each exit `1`.

A file with a `github` or `slack` Source, or a Source read from the server's disk (`markdown`, or a `git` path), needs an admin. A member's `apply` of it gets `403 not_owner` and creates nothing, even when that Source already exists.

### Applying again

Re-applying is safe and only adds:

- **New Sources** (a type and reference not applied before) and **new Routines** (a name not used before) are created.
- **Existing records are never changed.** A changed cron, instructions, Source config, or Goal name in the file is ignored. Change them with `routines update`, `goals update`, and so on.
- **Nothing is deleted.** A Source or Routine removed from the file stays. Renaming a Routine in the file creates a second one.
- A Source you removed with `sources remove` is not brought back.
- When `company-setup` is archived, nothing is applied and `apply` exits `1` with `Goal company-setup is archived, so nothing was applied.` Restore it with `ixora company goals restore company-setup`, then apply again.
- On an instance that already has other Goals but no `company-setup`, `apply` is refused and exits `1`.

The output says which case happened: `Created Goal Payroll (company-setup) with 2 new Routines.`, or that the Goal already existed and how many Routines were added.

---

## See also

- [`schedules.md`](schedules.md): the scheduler that runs Routines
- [`chat.md`](chat.md): chat with Ixora Assistant, the instance's manager team
- [`roles.md`](roles.md): the scopes in the table above
