# `ixora company`

Company OS organizes an instance's work around **Products**. Each Product has **Sources** it reads (git repositories, markdown files, websites), **Routines** (runs of an agent, team, or workflow, on a cron schedule or on demand, that work on that one Product), **Projects** (outcomes the Product works toward), and **Tasks** (units of work in a Project, each carried out by a run). `ixora company` reads and changes all of them, and sets up a first Product from a file.

```bash
ixora company show
ixora company set [--name <name>] [--description <text>]
ixora company products list | get [id] | create | update <id> | delete <id> | restore <id>
ixora company sources list | add | remove <id> | restore <id>
ixora company routines list | get [id] | create | update <id> | trigger <id> | pause <id> | resume <id> | runs <id> | archive <id> | restore <id>
ixora company projects list | get [id] | create | update <id> | approve <id> | complete <id> | cancel <id> | delete <id> | restore <id>
ixora company tasks list | get [id] | create | update <id> | accept <id> | start <id> | revise <id> | review <id> | complete <id> | cancel <id> | backlog <id> | cancel-run <id> | runs <id> | files [id] | file [id] [path] | delete <id> | restore <id>
ixora company notes list | get [path]
ixora company apply <file> [--dry-run]
```

---

## Before you start

- **The instance must run with a company configured.** Otherwise every command exits `1` with `<instance> does not serve Company OS: its AgentOS runs without a company configured.`
- **Routines need the scheduler.** A scheduled Routine fires only when the instance's scheduler is on, and `trigger` fails with `Server unavailable: Scheduler is not running` without it. See [Before you schedule](schedules.md#before-you-schedule).
- **Times** in tables are UTC (`2026-11-12 14:03`). In JSON they are epoch seconds, as the server sends them.

## Who can do what

Each route checks a scope; `ixora roles show <role>` lists what a role holds.

| Commands | Scopes |
|---|---|
| `show` | `company:read` |
| `set` | `company:write` |
| `products list`, `get` | `products:read` |
| `products create`, `update` | `products:write` |
| `products delete`, `restore` | `products:delete` |
| `sources list` / `add` / `remove` | `sources:read` / `sources:write` / `sources:delete`. Adding a Source read from the server's disk also needs the admin role |
| `routines list`, `get` | `routines:read` (`runs` also needs `schedules:read`) |
| `routines create`, `update`, `trigger`, `pause`, `resume` | `routines:write` and `schedules:write`, plus permission to run the Routine's executor |
| `routines archive` | `routines:delete` and `schedules:delete` |
| `projects list`, `get` | `projects:read` |
| `projects create`, `update`, `approve`, `complete`, `cancel` | `projects:write` |
| `projects delete`, `restore` | `projects:delete` |
| `tasks list`, `get`, `runs` | `tasks:read` |
| `tasks files`, `file` | `tasks:read` and `wiki:read` |
| `notes list`, `get` | `wiki:read` |
| `tasks create`, `update` | `tasks:write` |
| `tasks revise`, `review`, `complete`, `cancel`, `backlog` | `tasks:read` and `tasks:write` |
| `tasks accept` | `tasks:read` and `tasks:write`, plus permission to run the executor it names |
| `tasks cancel-run` | `tasks:read` and `tasks:write`, plus permission to run the Task's executor |
| `tasks start` | `tasks:read`, `tasks:write` and `wiki:read`, plus permission to run the Task's executor |
| `tasks delete` | `tasks:read` and `tasks:delete` |
| `tasks restore` | `tasks:delete` |
| `apply` | `products:write`; `sources:write` when the file has Sources, and the admin role when one is read from the server's disk; `routines:write` and `schedules:write` when it has Routines. In a table, `apply` also reads `company-setup` first to report what it added; without `products:read` it still applies and prints a shorter summary. |

Company records are shared to read: every user with the read scope sees every Product, Source, Routine, Project, and Task.

A record belongs to the user who created it (`Created by`, `Owner`). The member role can create Products, Projects, Tasks, and Routines, and change only what the member owns. An admin changes any record. A custom role follows the member rows: holding a Company `:write` or `:delete` scope does not let it change another user's record or write the company wiki; only `admin` does.

| Action | A member can when |
|---|---|
| Create a Product; create a Project or Task in any Product | Always |
| Edit, archive, or restore a Product (restore: also every Project and Task its archive took); write its wiki; add or archive its Sources; create a Routine in it | They own the Product |
| Archive a Product or Project | They own it and every live Project and Task in it (archiving takes those too) |
| `apply` | No Product exists yet, or they own the `company-setup` Product |
| Edit, pause, resume, trigger, or archive a Routine | They own the Routine |
| Edit, approve, complete, cancel, archive, or restore a Project (restore: also every Task its archive took) | They own the Project |
| Edit, accept, start, review, cancel, archive, or restore a Task | They own the Task |
| Write the company wiki; delete a Routine for good | Never (admin) |
| Add or restore a Source read from the server's disk (`markdown`, or `git` that is not an `https://` URL), also through `apply` | Never (admin) |

- A change to someone else's record exits `1` with the server's message, for example `Error: Only this Task's owner or an admin may change it.` (the API answers `403` with `error_id: not_owner`).
- A record your service account created is yours too, whichever credential you use.
- A Project or Task an agent proposes belongs to the user whose chat or Routine the agent ran in, so that user approves or accepts it.
- A Task runs as its owner. A Routine runs as its owner.
- A Routine or Task that reaches IBM i runs on the agent's [bindings](agents.md#bind-agent_id-slotconnection), whoever owns the bound connection: the same binding you reach by running the agent directly, and the same one a plain schedule uses. An unbound slot is refused (the API answers `409 bindings_required`); the CLI prints the refusal's sentence.

### Agents in Company

The built-in agents have the Company tools. So does every manifest agent, unless its manifest says `company: false` ([manifest keys](agents.md#the-manifest)). With them an agent lists Products, Projects, and Tasks and proposes a Project or a Task. It cannot accept, approve, edit, or delete a record.

The built-in team (`ibmi-team`) and the agents in it do not have the Company tools. Ixora Assistant works with Company records through its own tools.

- In a chat, the agent asks before it proposes.
- In a Routine or Task run, the agent proposes without asking, and only in that run's Product.
- A Routine run proposes Projects. A Task proposal is refused there.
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

## Products

```bash
ixora company products list [--include-deleted] [--sort-by created_at|updated_at] [--sort-order asc|desc]
ixora company products get [id] [--include-deleted]
ixora company products create --name Payroll [--purpose <text>] [--metadata <json>]
ixora company products update <id> [--name <name>] [--purpose <text>] [--metadata <json>]
ixora company products delete <id> [--yes] [--dry-run]
ixora company products restore <id>
```

- `list` columns: `ID`, `NAME`, `PROJECTS`, `OPEN TASKS` (backlog, ready, in progress, in review), `ROUTINES`, `ARCHIVED`, `UPDATED`. Archived Products are left out unless `--include-deleted`.
- `get` shows the task counts by status, the linked Routine ids, and the archive window. Without an id, it asks you to choose in a terminal.
- `--metadata` takes a JSON object, such as `'{"archive_window_days": 30}'`. On `update` it replaces the whole object; the linked Routine ids are kept.
- `update --purpose ''` clears the purpose.

### Archiving a Product

`delete` archives the Product with its Projects and Tasks. It asks first; pass `--yes` to skip the prompt, which is required without a terminal. `--dry-run` checks the Product exists and prints the plan as JSON.

The server refuses while any Task is ready, in progress, or in review, whoever owns it: that check comes before the owner check. The CLI lists those Tasks:

```text
Error: Cannot archive with active Tasks. Finish or cancel them first:
  3f0c9e4a-…  Clear QSYSOPR message backlog
```

Archiving does not touch the Product's Routines: pause or archive them yourself. Its Sources stop appearing in `sources list`. Routine commands on its Routines (`trigger`, `update`, `resume`, …) exit `1` with `The Routine's Product is archived.`

`restore` brings back an archived Product with the Projects and Tasks its archive took. When that archive took another user's Project or Task, only an admin may restore it: a member gets `409 not_owner`. It exits `1` with `Product is not archived.` for an active Product. Archiving `company-setup` stops `apply` until you restore it.

---

## Sources

```bash
ixora company sources list [--product <id>] [--include-deleted]
ixora company sources add --product <id> --type git --ref https://github.com/acme/payroll \
  [--credential-ref GITHUB_TOKEN] [--config '{"branch": "main", "paths": ["docs"]}']
ixora company sources remove <id> [--yes] [--dry-run]
ixora company sources restore <id>
```

| `--type` | `--ref` |
|---|---|
| `git` | A GitHub HTTPS repository URL, or an absolute path on the server (read only; admin only) |
| `markdown` | A markdown file on the server (admin only) |
| `website` | A public `http` or `https` URL |

- Only an admin adds or restores a Source read from the server's disk: a `markdown` Source, or a `git` Source that is not an `https://` URL. A member gets `403 not_owner`.
- Every user with `sources:read`, which members hold, can read the whole file or folder behind such a Source through the agents' Company tools. Add only paths every member may read.
- A reference cannot carry credentials, a query string, or a fragment.
- `--credential-ref` names an environment variable on the server that holds the credential. It is never the secret itself.
- `--config` accepts `paths` (a list of file paths) and, for `git`, `branch`.
- Adding the same reference twice creates two Sources.
- `remove` asks first, like `products delete`. `--dry-run` prints the plan without checking the Source exists: the server has no single-Source read.

---

## Routines

A Routine's name is unique within its Product: reusing one exits `1` with `A Routine named '<name>' already exists on Product <id>.` Tables show the name you gave; the server stores it as `<product_id>.<name>`.

```bash
ixora company routines list [--product <id>] [--include-deleted] [--sort-by <field>] [--sort-order asc|desc]
ixora company routines get [id] [--include-deleted]
ixora company routines runs <id>
```

- `list` columns: `ID`, `NAME`, `PRODUCT`, `SCHEDULE` (the cron expression, or `on demand`), `ENABLED`, `LAST RUN`, `NEXT RUN`, `ARCHIVED`. `--sort-by` takes `created_at`, `updated_at`, `next_run_at`, `schedule_type`, or `enabled`.
- `get` without an id asks you to choose in a terminal.
- `runs` columns: `ID`, `ATTEMPT`, `STATUS`, `RUN ID`, `TRIGGERED`, `COMPLETED`, `BY`, `ERROR`. `ERROR` is the HTTP status and the refusal's `error_id` (for example `403 schedule_owner_denied`), or the error message; `-o json` has the full error.

### `create`

```bash
ixora company routines create --product <id> --name nightly --template refresh --cron '0 2 * * *'
ixora company routines create --product <id> --name intake --instructions 'Turn new issues into Tasks'
```

| Flag | Effect |
|---|---|
| `--template refresh\|intake\|summary` | Start from built-in instructions. `summary` fails on every run on Ixora: it needs a Slack, Telegram or WhatsApp interface on the AgentOS, and Ixora configures none. |
| `--instructions <text>` | What the Routine does. Required without `--template`. |
| `--executor-type agent\|team\|workflow`, `--executor-id <id>` | What runs it. Give both, or neither to use Mini Agent. |
| `--cron <expr>` | Run on this schedule. Without it the Routine runs only when triggered. |
| `--timezone <tz>` | Timezone for `--cron`. Default `UTC`. |
| `--disabled` | Create it paused. |
| `--auto-accept [policy]` | Let the Routine accept the work it proposes. Bare for the default policy, or a policy JSON object such as `'{"max_open": 2}'`. Only a person can set it, not a service account. |

### `update`

```bash
ixora company routines update <id> --cron '0 6 * * 1-5' --timezone America/Chicago
ixora company routines update <id> --on-demand --no-auto-accept
```

Takes `--name`, `--instructions`, `--executor-type`/`--executor-id`, `--cron` or `--on-demand` (clears the schedule), `--timezone`, and `--auto-accept [policy]` or `--no-auto-accept`. Use `pause` and `resume` to change whether it is enabled. Changing the executor while a run is live exits `1` with `A run of this Routine is in progress. Wait for it to finish, then try again.`

### `trigger`, `pause`, `resume`

- `trigger` runs the Routine now and waits for the run to finish, up to the Routine's own timeout. `--timeout <seconds>` waits less; the run keeps going on the server. `--dry-run` checks the Routine exists without running it.
- A run that ends `failed` or `cancelled` prints the run, then `Error: Routine <name> run <status>: <error>`, and exits `1`. Under JSON output the run row is still printed.
- A run that ends `paused` is waiting for a person to approve a tool call. `trigger` prints the run, then `Routine <name> run is waiting for approval.` and the executor run's pending calls with the command that resolves them, and exits `4`:
  - agent: `ixora agents continue <run_id> --confirm` or `--reject`.
  - team: `ixora teams continue <team_id> <run_id> --session-id <session_id> --requirements '<requirements JSON>'`.
  - workflow: `ixora workflows continue <workflow_id> <run_id> --session-id <session_id> '<step_requirements JSON>'`.

  The executor run is added to the background-run cache, so `ixora <agents|teams|workflows> runs <run_id>` polls it, and `-o json` shows the `requirements[]` or `step_requirements[]` to resolve. The Routine's run row stays `paused`; continuing the executor run finishes the work, and the same `runs <run_id>` shows its result. See [Instances with a durable job queue](agents.md#instances-with-a-durable-job-queue).
- `pause` stops a scheduled Routine from firing. An on-demand Routine cannot be paused.
- `resume` re-enables it.

### `archive`

`archive` pauses the Routine, hides it from `list`, and unlinks it from its Product. It asks first; `--yes` skips the prompt and `--dry-run` prints the plan. It refuses the same way while a run is live. `ixora company routines restore <id>` brings back an archived Routine, and `ixora company sources restore <id>` a removed Source.

---

## Projects

A Project is an outcome on one Product. It starts `proposed`; its Tasks can run only after it is approved.

| Status | Moves to | Command |
|---|---|---|
| `proposed` | `active` | `approve` |
| `proposed`, `active` | `cancelled` | `cancel` |
| `active` | `done` | `complete` |

`done` and `cancelled` are final.

```bash
ixora company projects list [--product <id>] [--status proposed|active|done|cancelled] [--include-deleted] [--sort-by created_at|updated_at] [--sort-order asc|desc]
ixora company projects get [id] [--include-deleted]
ixora company projects create --product <id> --name 'Quiet the operator queue' [--outcome <text>] [--target-date 2026-12-31]
ixora company projects update <id> [--name <name>] [--outcome <text>] [--target-date <date>]
ixora company projects approve <id> [--reason <text>]
ixora company projects complete <id> [--reason <text>]
ixora company projects cancel <id> [--reason <text>] [--yes] [--dry-run]
ixora company projects delete <id> [--yes] [--dry-run]
ixora company projects restore <id>
```

- `list` columns: `ID`, `NAME`, `PRODUCT`, `STATUS`, `OPEN TASKS` (backlog, ready, in progress, in review), `TARGET`, `ARCHIVED`, `UPDATED`.
- `get` shows the outcome, target date, and task counts by status. Without an id, it asks you to choose in a terminal.
- `--target-date` takes a date (`2026-12-31`) or epoch seconds (9 or more digits; `20261231` is refused). On `update`, `--outcome ''` and `--target-date ''` clear the value.
- `approve`, `complete`, and `cancel` record a reason on the Project. Without `--reason` the reason is `Approved`, `Completed`, or `Cancelled`.
- `complete` is refused while a Task is open: `Error: Project has open Tasks: <title> (<id>). Complete or cancel them first.`
- `cancel` cannot be undone, so it asks first; `--yes` skips the prompt, which is required without a terminal. `--dry-run` checks the Project exists and prints the plan.
- `delete` archives the Project with its Tasks, and asks first like `cancel`. The server refuses while a Task is ready, in progress, or in review, and the CLI lists those Tasks, as for `products delete`. `restore` brings back the Project with the Tasks its archive took; when that took another user's Task, only an admin may restore it (`409 not_owner`).

---

## Tasks

A Task belongs to one Project of one Product. Its status moves through these stages:

| Status | Meaning |
|---|---|
| `backlog` | Proposed, not accepted |
| `ready` | Accepted, with an executor; not started |
| `in_progress` | A run is going, or the last one failed |
| `in_review` | The run finished; waiting for a person to review it |
| `done` | Done |
| `cancelled` | Cancelled; it can be moved back |

```bash
ixora company tasks list [--product <id>] [--project <id>] [--status <status>] [--failed] [--include-deleted] [--sort-by created_at|updated_at] [--sort-order asc|desc]
ixora company tasks get [id] [--include-deleted]
ixora company tasks create --product <id> --project <id> --title 'Clear QSYSOPR backlog' [--brief <text>]
ixora company tasks update <id> [--title <title>] [--brief <text>] [--project <id>]
ixora company tasks runs <id>
ixora company tasks files [id] [--limit <n>] [--page <n>]
ixora company tasks file [id] [path] [--offset <n>]
ixora company tasks delete <id> [--yes] [--dry-run]
ixora company tasks restore <id>
```

- `list` columns: `ID`, `TITLE`, `PROJECT`, `STATUS`, `EXECUTOR` (`<type>:<id>`), `LAST RUN` (the run's status), `ARCHIVED`, `UPDATED`. `--failed` lists only In progress Tasks whose last run failed or was cancelled.
- `get` shows the status, executor, brief, last run, the run's error and result, the session id, and the steps the Task allows next. `Next steps` names the commands that apply now; `Blocked` names the others with the server's reason. For a Backlog Task, `start` needs `--executor-type` and `--executor-id`. Without an id, it asks you to choose in a terminal. The result is cut at 500 characters; `-o json` has all of it.
- `create` adds the Task to Backlog. The Project must belong to the same Product.
- `update` changes the title, brief, or Project. Outside Backlog only the title can change: anything else exits `1` with `The Task is accepted, so only its title can change. Move it back with ixora company tasks backlog <id> to change the rest.`
- `runs` lists the runs of the Task's session: `RUN ID`, `TYPE`, `EXECUTOR`, `STATUS`, `CREATED`, `UPDATED`.
- `files` lists the files the Task's runs wrote: `PATH`, `BYTES`, `VERSION`, `UPDATED`. `--limit` is at most 200. `file` prints one of them; pass the path as `files` lists it. Without an id or path, both ask you to choose in a terminal. See [Files](#files).
- `delete` archives the Task and asks first; `--yes` skips the prompt, which is required without a terminal. A Task whose run is live is refused with `Task <id> has a live run. Cancel it first with ixora company tasks cancel-run <id>.`, also under `--dry-run`. `restore` brings it back.

### Moving a Task

| Command | Moves to | Notes |
|---|---|---|
| `accept <id> [--executor-type agent\|team\|workflow --executor-id <id>]` | `ready` | Names the executor. Without the flags the Task keeps its executor, or runs on Mini Agent when it has none. An In review Task is refused; use `revise`. |
| `revise <id> --reason <feedback>` | `ready` | From In review only; any other status is refused. The reason is the feedback the next run acts on. |
| `review <id>` | `in_review` | Needs an earlier run unless the Task is In progress. |
| `complete <id>` | `done` | Needs an earlier run unless the Task is In review. |
| `cancel <id>` | `cancelled` | |
| `backlog <id>` | `backlog` | Clears the executor and the acceptance. |

Each takes `--reason <text>`; without it the reason is `Accepted`, `Moved to review`, `Completed`, `Cancelled`, or `Returned to Backlog` (`revise` requires it).

The CLI reads the Task first and checks the move against the steps the server allows (`allowed_transitions`). A move it does not allow exits `1` without changing anything, with the reason and the steps that apply:

```text
Error: Cannot complete Task 3f0c9e4a-…: Completion requires a previous Task attempt. Next steps it allows: backlog, start, cancel.
```

A Task whose run is going cannot leave In progress. Cancel the run with `cancel-run <id>`, then move the Task.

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
- an In review Task again, as a new attempt without review feedback (use `revise` to send feedback);
- an In progress Task whose last run failed or was cancelled, as a retry.

Starting a Task whose run is going joins that run and waits for it. The executor is chosen when a Task is accepted, or when a Backlog Task starts with the executor flags. The automation tick also starts accepted Ready Tasks on its own, so `start` is needed only to run one now.

`start` waits until the run settles, with no time limit. `--timeout` limits each request, not the wait. Use `--no-wait` in scripts that must not block.

| Outcome | Output | Exit |
|---|---|---|
| The run completes and its result is saved | The Task, then `Success: Task <title> run completed; the Task is <status>.` | `0` |
| The run fails or is cancelled | The Task, then `Error: Task <title> run failed: <error>.` or `Error: Task <title> run was cancelled.` | `1` |
| Someone moves the Task while its run is queued | The run is withdrawn: the Task, then `Error: Task <title> run was cancelled.` | `1` |
| A later run replaced this one | The Task, then `Error: Run <run_id> is no longer Task <title>'s last run: run <run_id> started after it. See both with ixora company tasks runs <id>.` | `1` |
| The server refuses the start | `Error:` with what to do (below) | `1`; `2` for a server fault such as `503` |
| A read fails while waiting | `Error: Stopped waiting for run <run_id>: <error> The run keeps going on the server; follow it with ixora company tasks get <id>.` | `1` or `2`, as for the error |
| The run pauses for a tool confirmation | The Task, `Task <title> run is waiting for approval.`, the pending calls, and the command that resolves them | `4` |

A paused run is handled as for `routines trigger`: the executor run is added to the background-run cache, so `ixora <agents|teams|workflows> runs <run_id>` polls it, and the continue command for its executor kind is printed. When the executor run cannot be read, the CLI prints `Could not read the paused run <run_id>: <error>` and still exits `4`. Continuing the run finishes the work; `tasks get <id>` then shows the Task in review.

Refusals:

| Server refusal | CLI message |
|---|---|
| An executor for a Task that is not in Backlog | `The executor is chosen when a Backlog Task is accepted or starts, and Task <id> is <status> on <executor>. Run ixora company tasks start <id> without --executor-type and --executor-id, or move it back with ixora company tasks backlog <id> to choose another.` |
| A Backlog Task without an executor | `Task <id> is in Backlog. Accept it first with ixora company tasks accept <id>, or name its executor: ixora company tasks start <id> --executor-type agent --executor-id <id>.` |
| The Project is proposed | `Task <id>'s Project is proposed. Approve it first with ixora company projects approve <project_id>.` |
| An IBM i agent with an unbound profile (`409 bindings_required`) | `Run refused: <agent> has N profile unbound (...), and scheduled and Company runs use bindings only, never a default connection. Run: ixora agents bind <agent> <connection>` |
| The earlier run is still being released from the queue | `Task <id>'s earlier run is still being released from the queue. Start it again in a few seconds; ixora company tasks get <id> shows its last run.` |
| The last run completed and the Task is not In review or Ready (rare) | `Task <id>'s last run completed and the Task is <status>. Move it to review with ixora company tasks review <id>, then start or revise it.` |

Company runs use profile bindings only, never a default connection. Bind the agent with the command the message names, then start again.

- `--no-wait` returns once the run is queued. In a table it prints `Task <title> run <run_id> is <status>.`; under JSON output, `{run_id, session_id, status}`. A script that used `--no-wait` polls `ixora company tasks get <id> --json status,last_run`; running `start` again can start a new attempt once the first has finished.
- `--dry-run` checks the Task exists and prints the plan, with the executor when one is given, without starting it.
- Ctrl-C stops waiting. The run keeps going on the server; follow it with `tasks get <id>`.

### `cancel-run`

`cancel-run <id>` cancels the Task's live run (pending, running, or paused). The Task stays where it is; move it after with `cancel`, `backlog`, or `accept`. A Task with no live run exits `1` with `Task <id> has no live run.`

---

## Files

Agents write files while they work: each Task has its own folder, and the shared notes hold what is not tied to one Task. `tasks files` and `tasks file` read a Task's folder; `notes` reads the shared notes.

```bash
ixora company notes list [--limit <n>] [--page <n>]
ixora company notes get [path] [--offset <n>]
```

- `list` columns: `PATH`, `BYTES`, `VERSION`, `UPDATED`. `--limit` is at most 200.
- `get` and `tasks file` print the whole file. The server returns at most 40,000 characters a read, so the CLI reads on until the end. `--offset <n>` reads one part only, from that character, and prints the offset of the next part on stderr. `-o json` returns `content`, `metadata`, and `next_offset`.
- Without a path, `get` and `tasks file` ask you to choose from the 50 newest files in a terminal.
- A path that does not exist exits `1` with `File not found.`
- The files are read-only from the CLI.
- The instance must run agno 3.2.1 or later. An older one exits `1` with `<instance> does not serve Company files: its AgentOS needs agno 3.2.1 or later, with a company configured.`

---

## `apply`: set up from a file

`apply` creates the setup Product, with the id `company-setup`, and its Sources and Routines in one request. Use it on an instance with no Products yet.

```yaml
# company.yaml
name: Payroll
purpose: Keep ACMEDEV payroll jobs healthy
sources:
  - type: git
    reference: https://github.com/acme/payroll
    config: {branch: main}
routines:
  - name: nightly
    template: refresh
    cron_expr: "0 2 * * *"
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
| `purpose`, `metadata` | Optional. |
| `sources` | A list of `{type, reference, credential_ref?, config?, id?}`, as for `sources add`. |
| `routines` | A list of `{name, template?, instructions?, executor_type?, executor_id?, cron_expr?, timezone?, enabled?}`, as for `routines create`. `auto_accept` is not accepted here: set it with `routines update` after applying. |

The CLI checks the file before sending it: unknown keys, a missing name, a bad Source type, a Routine without a template or instructions, a lone executor field, and duplicate Routine names each exit `1`.

A file with a Source read from the server's disk (`markdown`, or a `git` path) needs an admin. A member's `apply` of it gets `403 not_owner` and creates nothing, even when that Source already exists.

### Applying again

Re-applying is safe and only adds:

- **New Sources** (a type and reference not applied before) and **new Routines** (a name not used before) are created.
- **Existing records are never changed.** A changed cron, instructions, Source config, or Product name in the file is ignored. Change them with `routines update`, `products update`, and so on.
- **Nothing is deleted.** A Source or Routine removed from the file stays. Renaming a Routine in the file creates a second one.
- A Source you removed with `sources remove` is not brought back.
- When `company-setup` is archived, nothing is applied and `apply` exits `1` with `Product company-setup is archived, so nothing was applied.` Restore it with `ixora company products restore company-setup`, then apply again.
- On an instance that already has other Products but no `company-setup`, `apply` is refused and exits `1`.

The output says which case happened: `Created Product Payroll (company-setup) with 2 new Routines.`, or that the Product already existed and how many Routines were added.

---

## See also

- [`schedules.md`](schedules.md): the scheduler that runs Routines
- [`chat.md`](chat.md): chat with Ixora Assistant, the instance's manager team
- [`roles.md`](roles.md): the scopes in the table above
