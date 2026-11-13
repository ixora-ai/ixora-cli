# `ixora company`

Company OS organizes an instance's work around **Products**. Each Product has **Sources** it reads (git repositories, markdown files, websites) and **Routines**: runs of an agent, team, or workflow, on a cron schedule or on demand, that work on that one Product. `ixora company` reads and changes the company details, Products, Sources, and Routines, and sets up a first Product from a file.

```bash
ixora company show
ixora company set [--name <name>] [--description <text>]
ixora company products list | get [id] | create | update <id> | delete <id> | restore <id>
ixora company sources list | add | remove <id>
ixora company routines list | get [id] | create | update <id> | trigger <id> | pause <id> | resume <id> | runs <id> | archive <id>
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
| `sources list` / `add` / `remove` | `sources:read` / `sources:write` / `sources:delete` |
| `routines list`, `get` | `routines:read` (`runs` also needs `schedules:read`) |
| `routines create`, `update`, `trigger`, `pause`, `resume` | `routines:write` and `schedules:write`, plus permission to run the Routine's executor |
| `routines archive` | `routines:delete` and `schedules:delete` |
| `apply` | `products:write`; `sources:write` when the file has Sources; `routines:write` and `schedules:write` when it has Routines. In a table, `apply` also reads `company-setup` first to report what it added; without `products:read` it still applies and prints a shorter summary. |

Company records are shared: every user with the read scope sees every Product, Source, and Routine. The `Created by` and `Owner` fields only say who created a record.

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

The server refuses while any Task is ready, in progress, or in review. The CLI lists those Tasks:

```text
Error: Cannot archive with active Tasks. Finish or cancel them first:
  3f0c9e4a-…  Clear QSYSOPR message backlog
```

Archiving does not touch the Product's Routines: pause or archive them yourself. Its Sources stop appearing in `sources list`. Routine commands on its Routines (`trigger`, `update`, `resume`, …) exit `1` with `The Routine's Product is archived.`

`restore` brings back an archived Product with the Projects and Tasks its archive took. It exits `1` with `Product is not archived.` for an active Product. Archiving `company-setup` stops `apply` until you restore it.

---

## Sources

```bash
ixora company sources list [--product <id>] [--include-deleted]
ixora company sources add --product <id> --type git --ref https://github.com/acme/payroll \
  [--credential-ref GITHUB_TOKEN] [--config '{"branch": "main", "paths": ["docs"]}']
ixora company sources remove <id> [--yes] [--dry-run]
```

| `--type` | `--ref` |
|---|---|
| `git` | A GitHub HTTPS repository URL, or an absolute path on the server (read only) |
| `markdown` | A markdown file |
| `website` | A public `http` or `https` URL |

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

`archive` pauses the Routine, hides it from `list`, and unlinks it from its Product. It asks first; `--yes` skips the prompt and `--dry-run` prints the plan. It refuses the same way while a run is live.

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
