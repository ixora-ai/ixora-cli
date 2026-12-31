# `ixora agents`

Run agents, and build, version, and wire your own. A code-defined agent ships
with the instance's image when one of the deployment's packs declares it (the
default deployment declares none). An agent you build is a **manifest** that you apply to an instance.

```bash
ixora agents list
ixora agents get [agent_id]
ixora agents inspect [agent_id] [--all | --changed]
ixora agents run <agent_id> '<message>' [--stream | --background] [--bypass-confirmations] [--model <provider:model-id>] [--connection <source>=<name> …]
ixora agents runs [run_id] [--watch]
ixora agents continue <agent_id> <run_id> --session-id <session_id> [--confirm | --reject [note] | <tool_results>]
ixora agents pending [run_id]
ixora agents resume <agent_id> <run_id>
ixora agents cancel <agent_id> <run_id>
ixora agents init <dir> --source-type postgres|mysql|sqlite|ibmi [--name <name>]
ixora agents apply <manifest|dir> [--dry-run] [--expect-version <n>] [--connection <source>=<name> …] [--yes] [--trust <source>=sha256:…]
ixora agents diff <manifest|dir> [--connection <source>=<name> …] [--yes] [--trust <source>=sha256:…]
ixora agents sources <agent_id>
ixora agents sources check <agent_id>
ixora agents call <agent_id> <tool> [-p key=value …] [--params <json>]
ixora agents prebuilt [type]
ixora agents versions <agent_id>
ixora agents rollback <agent_id> <version> [--yes]
ixora agents set-model [agent_id [provider:model-id]] [--clear]
ixora agents set-approval [agent_id [confirm|bypass]] [--clear]
ixora agents set-approval --default [confirm|bypass] [--clear]
ixora agents delete <agent_id> [--dry-run]
ixora agents skills push|list|get|delete …
ixora agents toolsets list|get …
```

Every subcommand accepts the [global flags](../global-options.md) (`--instance`,
`--url`, `--key`, `--json`, `-o`, …).

On an instance that sets `IXORA_SYSTEM_ID`, the id of a code-defined agent
carries it as a suffix (`--<system-id>`). An agent applied from a manifest keeps
the id its manifest names. Copy the exact id from `ixora agents list`.

## Who can do what

The shipped `member` role holds `agents:read`, `agents:run`, and
`agents:delete`. Roles are editable, so these are the defaults. `ixora roles
show member` lists what your instance's role holds.

- **A role with `agents:read` and `agents:run`** can list, get, and run any
  agent, pick a model for one run (`run --model`), and list versions. A role
  scoped to one agent (`agents:<agent-id>:read` and `agents:<agent-id>:run`)
  needs no global agents scope: `list` shows that agent only, and `get` and
  `run` work on it.
- **A service account** lists, gets, and runs the published agents its role reads and runs, its owner's and the instance's included, as `sa:<name>`. It owns only the agents it creates, so on its owner's agent it gets `403 not_agent_owner`, as anyone else does. Its owner's drafts stay the owner's (`404`). See [`access.md`](access.md#service-accounts-sa).
- **The agent's owner or an admin** can apply new versions, roll back, set
  the default model, set the approval mode, and delete (archive) it. The owner
  is whoever first applied the agent. Anyone else gets `403 not_agent_owner`.
- **Code-defined agents** have no owner. Only an admin sets a code-defined
  agent's model or approval mode. No manifest can take a code-defined agent's id.

Sign-in and roles: [`access.md`](access.md).

---

## `list`

List the agents your role can read.

```bash
ixora agents list
ixora agents list --limit 50 --page 2
ixora agents list --json id,name
```

| Flag | Default | Purpose |
|---|---|---|
| `--limit <n>` | `20` | Results per page |
| `--page <n>` | `1` | Page number |

Columns: `ID`, `RUNS AS`, `MODEL`, `APPROVALS`, `STATE`, the same as in
[`ixora status`](status.md#output): the connection each agent runs on for you,
the model it resolves to, its approval mode, and whether you can run it. `-o wide` adds
`DESCRIPTION`, wrapped to fit the terminal; a terminal too narrow for it
leaves it out. [`get`](#get-agent_id) has the detail for one agent.

A role with only one-agent scopes (`agents:<agent-id>:read`) sees those agents
and needs no global `agents:read`. A role with no agent read scope gets a
`403`.

When stdout is not a terminal, the output is the full JSON agent objects from
`GET /agents`, which can be large, and without the runtime columns. Project
fields with `--json id,name` in scripts; `ixora status -o json` has
`runs_as`, `model`, `approval`, `state` and `runnable` for every agent.

---

## `get <agent_id>`

Show one agent: the version that runs, the resolved model, the approval mode,
its schedules, whether it can run, and the connection each of its sources runs
on.

```bash
ixora agents get order-holds
ixora agents get order-holds --json       # the agent payload plus `runtime`
```

```text
Agent:        order-holds
Name:         Order Holds
Description:  Reports orders stuck on hold and releases credit holds that qualify.
Version:      version 4 (v1.1.0@3f9c2e1)
Owner:        alice
Model:        anthropic:claude-sonnet-4-6 (instance default)
Approvals:    confirm (instance default)
Files:        shared store acmedev-perf (read_write)
Schedules:    order-holds-daily  0 7 * * 1-5
Runnable:     yes
Override:     not allowed

  SOURCE   TYPE   CONNECTION          SCOPE      ACCESS      STATE
 ──────────────────────────────────────────────────────────────────
  system   ibmi   ohinspect@acmedev   instance   read_only   ready
```

How to read it:

- **`Version`.** The version and its git source, `<tag or branch>@<commit>`
  (see [the report](#the-apply-and-diff-report)). A built-in agent shows
  `code-defined`. An agent built in Studio shows `version <n> (built in Studio)`.
- **`Owner`.** The user or service account that owns a stored agent: the one
  that first applied it. The CLI reads it from `GET /components/<agent_id>`. A
  code-defined agent has no owner, so the row is left out.
- **`Model`.** The resolved model and the rule that picked it: `override`
  ([`set-model`](#set-model-agent_id-model----clear)), `manifest preference`, or
  `instance default`.
- **`Approvals`.** The approval mode, `confirm` or `bypass`, and the setting
  that chose it: `agent setting`
  ([`set-approval`](#set-approval-agent_id-mode----clear----default)) or
  `instance default` (`set-approval --default`). The mode is the one your
  runs get: another owner's `bypass` covers only that owner's runs.
- **`Schedules`.** One per line; `(paused)` marks a paused one.
- **`Runnable`.** `no` when the agent cannot run: a manifest applied before
  its sources were stored needs another apply, a source's connection was
  removed or its owner disabled, or the agent uses IBM i tools without a
  `sources:` block (a Studio or code-defined agent). [`ixora status`](status.md)
  names the fix.
- **`Override`.** Whether a person may run the agent's sources on other
  connections for one run with [`run --connection`](#run-agent_id-message):
  `not allowed`, `allowed`, or allowed but off while the agent uses a personal
  toolkit. The manifest's `allow_override: true` allows it. A code or Studio
  agent has no `Override` row. `agents list` and `ixora status` add
  `· override` to the state of an agent that a person may override now.
- **The sources table.** Each source of the agent, the connection it runs on
  (`personal: <owner>` for a personal one), the access a call gets, and the
  source's state. Every user and every schedule runs on these connections.

The JSON form is everything `GET /agents/{id}` returns (tools, model config,
knowledge, …) plus `owner` (`null` when the agent has none) and `runtime`, the `GET /agents/{id}/runtime` payload:
`source`, `version`, `source_ref`, `source_commit`, `dirty`, `runnable`,
`allow_override`, `override_available`, `sources`, `model`, `approval` (`{mode, rule}`, `rule` is `override` or
`default`), `schedules`.

On an instance without `GET /agents/{id}/runtime`, such as a plain AgentOS, `get` shows the plain agent: `ID`, `Name`, `Description`, and
`Model`. Its JSON is the agent payload with no `runtime` key.

---

## `inspect [agent_id]`

Show the agno settings an agent runs with, agno's default for each, and where
each value comes from. Omit the id in a terminal to choose the agent from a list. The instance builds the agent as a run would, so the
values include agno's defaults, the model it resolved, and anything Ixora adds
when it loads the agent.

```bash
ixora agents inspect msgw-watch               # the common sections
ixora agents inspect msgw-watch --changed     # only what differs from agno's defaults
ixora agents inspect msgw-watch --all         # every setting
ixora agents inspect msgw-watch --json        # the full payload
```

```text
Agent:    msgw-watch
Name:     MSGW Watch
Version:  version 1 (manifest)
agno:     3.1.0
Override: not allowed

  SECTION   SETTING                  VALUE                          SOURCE    DEFAULT
 ──────────────────────────────────────────────────────────────────────────────────────
  model     model                    claude-sonnet-4-6 (Anthropic)  ixora     -
  history   add_history_to_context   false                          default
            num_history_runs         3                              default
            num_history_messages     -                              default
  …
```

- **`Override`.** Read from `GET /agents/{id}/runtime`, as in
  [`get`](#get-agent_id): whether a person may override the agent's
  connections for one run. A code or Studio agent has no `Override` row.
- **Sections.** `model`, `history`, `memory`, `knowledge`, `tools`, `context`,
  `response`, and `streaming` hold the settings agents usually tune. Every
  other agno setting is in `other`, which `--all` adds. `--changed` shows the
  settings not at agno's default, from every section.
- **`SOURCE`.**
  - `manifest`: set by the manifest (its `options:`, or a top-level field such
    as `instructions`).
  - `stored`: set in the config of an agent built in Studio.
  - `code`: set by a built-in agent's code.
  - `override`: the model set with
    [`set-model`](#set-model-agent_id-model----clear).
  - `ixora`: added by Ixora when it loads the agent, such as the instance
    default model, skills, and toolkits.
  - `default`: agno's default.
- **`DEFAULT`.** agno's default, shown when the value differs from it. On a
  narrow terminal it is the first column hidden.
- **Values.** `-` is no value. A model shows as its id and provider, plus any
  settings such as `temperature`. Multi-line text such as `instructions` shows
  its first line; the JSON form has it in full.

The JSON form is `GET /agents/{id}/inspect`: `id`, `name`, `source`,
`version`, `agno_version`, and `settings`, one entry per agno setting with
`name`, `section`, `value`, `default`, and `source`. `--changed` filters it
too. A model never includes its API key or endpoint URL, and the agent's
`dependencies` (Ixora's wiring) are left out, so the JSON form has no
`allow_override`: read it with `agents get --json`.

Reading it needs read access to the agent (`agents:read`, or
`agents:<id>:read`).

---

## `run <agent_id> '<message>'`

Run an agent with one message. The message is **one argument**: put it in
single quotes, where the shell changes nothing. Write an apostrophe inside the
message as `'\''`, or rephrase.

```bash
ixora agents run ibmi-agent 'List the 10 largest tables in QSYS2'
ixora agents run postgres-sales 'How many orders are open?'
ixora agents run ibmi-agent '...' --stream
ixora agents run ibmi-agent '...' --session-id <session_id>
ixora agents run ibmi-agent '...' -o compact
ixora agents run ibmi-agent '...' --background
ixora agents run ibmi-agent '...' --background --bypass-confirmations
ixora agents run ibmi-agent '...' --model anthropic:claude-opus-4-6
ixora agents run order-holds '...' --connection system=devuser_acmedev
```

| Flag | Effect |
|---|---|
| `--stream` | Stream the response over SSE. In a terminal, a pause for tool approval prompts inline (see [below](#when-the-agent-pauses-for-approval)). Outside a terminal the run stays paused. |
| `--background` | Start the run on the server and return `{run_id, session_id, status}` at once. Follow it with [`runs`](#runs-run_id). Needs a database on the agent. Cannot be combined with `--stream`. |
| `--bypass-confirmations` | Approve every tool call that needs confirmation, so the run never stalls. A foreground run is driven to completion in place. A `--background` run records the choice, and `runs --watch` honors it. |
| `--session-id <id>` | Continue an existing session and its conversation. |
| `--user-id <id>` | Tag the run with a user id. When you are signed in, the server tags the run with your user and ignores this flag. |
| `--model <provider:model-id>` | Run once with this model from the instance catalog (`ixora models list`). The agent's default does not change. A model outside the catalog is refused with `model_not_in_catalog` (an admin adds one with `ixora models add`); one that cannot be built (for example, the image lacks its provider's package) with `model_unavailable`. |
| `--connection <source>=<name>` | Run the source on another stored connection for this run only (repeatable). It works for a source of any type, such as `ibmi`, `postgres`, `mysql`, `sqlite` or `bigquery`, named or inline. See [Running a source on another connection](#running-a-source-on-another-connection). |
| `--dry-run` | Check the agent exists and print the request as JSON. Nothing runs. |

For a conversation with streaming, tool rendering, and per-tool confirmations,
use [`ixora chat`](chat.md).

An agent that cannot run is refused with `409` and the fix: an agent applied
before its sources were stored (`agent_needs_apply`), a source whose connection
was removed (`source_connection_gone`) or whose owner is disabled
(`connection_owner_disabled`).

### Running a source on another connection

`--connection <source>=<name>` runs one source of the agent on another stored
connection for this run only, so the agent's tools sign on with that
connection's login. The agent and its other sources do not change, and other
people's runs keep the agent's own connections. The connection you name must be
one you may name (a personal connection of yours or an instance connection) and
must have the source's type; its host and database may differ. For example, a
member runs the sales agent on their own Postgres login and the support agent's
inline MySQL source on their own MySQL login:

```bash
ixora agents run postgres-sales 'Run whoami' --connection shop=my_shop
ixora agents run mysql-support 'Run whoami' --connection support=my_support
```

The agent's manifest must set `allow_override: true`; `agents get` shows it in
the `Override` row. Only a signed-in person can override, on an agent's
foreground run (with or without `--stream`). Only an admin may name a `sqlite`
connection. The run never gets wider access than the source was applied with:
when the connection you name is `read_write` and the source was applied
`read_only`, the run is read only. On `ibmi` that is a cap the instance enforces;
on `postgres` and `mysql` it is the read-only default of each session, so the
login's own grants are what really bounds the run.

A paused run continues on the connections it was started with, whoever
approves it, so `continue` takes no `--connection`. On a Toolbox source
(any type but `ibmi`) the instance runs the override in a process of
its own, which people who name the same connections share; when every Toolbox
process is busy the run is refused with `toolbox_at_capacity` (exit 2) and
nothing runs.

A run with `--connection` is refused before it starts, with the instance's
reason and a hint:

| Error id | When |
|---|---|
| `override_not_allowed` | The manifest does not set `allow_override: true` |
| `override_people_only` | The caller is a service account or a schedule |
| `override_personal_toolkit` | The agent uses a personal toolkit |
| `override_unknown_source` | The source is not one of the agent's |
| `connection_not_found` | You may not name the connection, or it does not exist |
| `override_type_mismatch` | The connection's type is not the source's |
| `sqlite_admin_only` | A member named a `sqlite` connection |
| `source_admin_only` | A member named a connection whose type signs in as the instance's cloud identity, such as `bigquery`, or a `redis` or `valkey` connection with `useGCPIAM` set to anything but `false` |
| `connection_owner_disabled` | The connection's owner is disabled |
| `override_not_supported` | The run cannot take an override: a `--background` run |
| `toolbox_at_capacity` | Every Toolbox process, or every call slot of the agent's process, is busy; try again in a few seconds |

A `continue` of an overridden run whose connection was removed meanwhile is
refused with `override_connection_gone`.

### Output

- Without `--stream`: prints the final response in the format `-o` selects
  ([output formats](../output-formats.md)). `-o compact` prints a JSON
  projection: `status`, `run_id`, `session_id`, `agent_id`, `content`,
  `pending_tool`, `metrics`.
  The command waits up to 600 seconds for the run to finish; `--timeout`
  changes that. When the wait times out, the run may still be going on the
  server: the CLI says so, names the `sessions` command that finds the run,
  and exits `1`.
- With `--stream`: prints events as they arrive. The final summary follows `-o`.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | The run completed, including after an inline approval. |
| `1` | A request error, for example `agent_needs_apply` or an unknown agent. |
| `2` | The run ended in `ERROR` (a `RunError` event with `--stream`), in any output format, or the server failed. |
| `4` | The run paused for tool confirmation and is still paused. The pending tool calls are cached at `~/.ixora/agentos-paused-runs/<run_id>.json`. |

### When the agent pauses for approval

Three IBM i tools pause for your approval: `validate_and_run_sql` (ad-hoc
SQL), `run_cl` (CL commands), and `run_write_tool` (a named tool that changes
data). Named read-only SQL tools do not pause. A Toolbox tool marked
`confirm: true` in the manifest pauses too, and so does a [toolkit](toolkits.md)
tool listed under `confirm`. None of them pause when the agent's
approval mode is `bypass` ([`set-approval`](#set-approval-agent_id-mode----clear----default)). The CLI caches the paused run
for 24 hours and prints the next steps on stderr, so `-o json` and
`-o compact` output on stdout stays clean:

```text
[Run Paused -- Tool requires confirmation]

  Tool:  validate_and_run_sql
  Args:  {"statement":"SELECT * FROM QSYS2.USER_INFO …"}
  ID:    toolu_01KL...

To confirm: ixora agents continue 5046ca44-... --confirm --stream
To reject:  ixora agents continue 5046ca44-... --reject --stream
(agent_id ibmi-security-agent will be looked up from the cache)
```

Resolve it one of two ways:

1. **Inline.** Run with `--stream` in a terminal. On a pause, the CLI shows
   `Approve all`, `Reject all`, `Show details`, and `Quit (cache preserved)`.
   An answer continues the same stream and prompts again on the next pause.
2. **Later.** From a script, or after the shell exited:

   ```bash
   ixora agents pending
   ixora agents continue <agent_id> <run_id> --session-id <session_id> --confirm --stream
   ixora agents continue <agent_id> <run_id> --session-id <session_id> --reject 'Use a soft delete instead'
   ```

---

## `runs [run_id]`

List background runs, or poll or watch one. A background run is one started
with `run --background`. The CLI tracks it at
`~/.ixora/agentos-background-runs/<run_id>.json` for 7 days, so follow-up
commands need only the `run_id`.

```bash
ixora agents runs                       # this machine's background runs
ixora agents runs <run_id>              # poll one run's status and result
ixora agents runs <run_id> --watch      # poll until it finishes or pauses
```

| Flag | Default | Effect |
|---|---|---|
| `--watch` | off | Poll until the run finishes or pauses. If the run was started with `--bypass-confirmations`, approve each pause and continue. |
| `--status <status>` | — | List mode: filter by status. |
| `--interval <seconds>` | `3` | Poll interval for `--watch`. |
| `--session-id <id>` | — | Session id, when the cached run has none. |

List columns: `RUN ID`, `RESOURCE`, `STATUS`, `AGE`, `PROMPT`. The list reads
the local cache and re-reads each unfinished run from the server, so `STATUS`
is current. A run the instance does not answer for keeps the last status the
CLI saw.

A `PENDING` run that waits behind another run in its session names that run:
a poll prints `waiting on run: <run_id>`, and `--watch` prints
`[poll] status=PENDING  (waiting on run <run_id>)`. See
[Instances with a durable job queue](#instances-with-a-durable-job-queue).

### Exit codes (poll and `--watch`)

| Code | Status | Meaning |
|---|---|---|
| `0` | `COMPLETED`, `RUNNING`, `PENDING` | Healthy. Polling a run in progress is not an error. |
| `1` | `CANCELLED` | The run was cancelled. |
| `2` | `ERROR`, `FAILED` | The run failed. |
| `4` | `PAUSED` | The run waits for tool confirmation. |

### Driving a paused background run

A background run that pauses cannot resume itself. `runs --watch` drives it.

`--bypass-confirmations` is set when the run starts. `--watch` honors it but
cannot set it:

- **Started with `--bypass-confirmations`:** `--watch` approves every pause.
- **Started without it:** `--watch` stops at the first pause (exit `4`). A poll
  records the pending tools in the paused-run cache; resolve them with
  [`continue`](#continue-agent_id-run_id-tool_results).

The CLI does not fork a watcher. Put it in the background with the shell:

```bash
nohup ixora agents runs <run_id> --watch > <run_id>.log 2>&1 &
```

### Instances with a durable job queue

An AgentOS on agno 3.2 or later can run background runs through a durable job
queue (`QueueConfig(durable=True)`). On such an instance:

- A background run waits in the queue until a worker takes it. Runs in one
  session execute one at a time, so a second run in the same session stays
  `PENDING` and names the run it waits on.
- When the queue is full, `run --background` exits `2` with
  `The instance's job queue is full, so the run was not started.` Wait for
  queued runs to finish, then retry.
- A paused background run is continued through the queue. `continue` and
  `runs --watch` do this for you: the server refuses an ordinary continue, and
  the CLI sends it again with `background=true` and prints
  `Run <run_id> was started in the background; continuing it in the background.`
- `continue` then returns before the run finishes, also with `--stream`. It
  prints `status: PENDING` (with `-o json`, the server's
  `{run_id, session_id, status: "PENDING"}`) and the poll command,
  `ixora agents runs <run_id>`. The run is added to the background-run cache,
  so that command works for a run this machine did not start, such as a
  Routine run. Poll it for the result, or `--watch` it.
- `runs --watch` waits while the queue is still finishing the run's previous
  step and approves on a later poll. The server then answers `is executing on
  a queue worker`, `already queued or executing` or `settling between execution
  legs`. When the answer carries a `Retry-After` header, the CLI waits that
  many seconds before it tries again, and prints
  `[poll] run is settling; retrying in <n>s`; otherwise it waits `--interval`.
- Until the worker picks the continue up, the server still shows the run as
  `PAUSED` on the calls you resolved. `runs` then says the continue is queued
  and exits `0`, and `runs --watch` keeps polling. A pause on a new call is
  reported as usual.

On an instance without the queue, nothing changes.

---

## `continue [agent_id] <run_id> [tool_results]`

Resume a paused or interrupted run.

```bash
ixora agents continue <agent_id> <run_id> --session-id <session_id> --confirm
ixora agents continue <agent_id> <run_id> --session-id <session_id> --reject 'Use a soft delete instead'
ixora agents continue <agent_id> <run_id> --session-id <session_id> '{"tool_call_id":"…","output":"ok"}'
```

This form works on any machine, because `--confirm` and `--reject` read the
pending calls from the server. `agent_id`, `run_id` and
`session_id` are in the paused run's output. The server refuses a continue
without the session id.

On the machine where the run paused, within 24 hours, the
[paused-run cache](#the-paused-run-cache) supplies the agent id and the
session id, so `ixora agents continue <run_id> --confirm` is enough. With two
arguments, a second argument that starts with `{`, `[`, or `"` is
`tool_results`; otherwise it is the `run_id`.

A person continues only runs they started. Another person's run is refused as
not found, for an admin too: the server loads the run under the caller's own
user id.

One person (with their service accounts) has at most 8 continues in flight at
once, of agents, teams, and workflows (an Ixora Assistant approval counts as
two). Another is refused with `429 run_continue_limit` before any
of it runs: the CLI prints the server's message and exits `2`. Retry when one
finishes.

| Flag | Effect |
|---|---|
| `--confirm` | Build the approval from the paused-run cache, or with `agent_id` and no cache entry, from the run on the server. |
| `--reject [note]` | Build a rejection the same way. The note becomes `confirmation_note`. |
| `--stream` | Stream the resumed run. In a terminal, a new pause prompts inline until the run completes or you quit. A background run on an instance with a durable job queue cannot stream: it is continued in the background ([details](#instances-with-a-durable-job-queue)). |
| `--session-id <id>` | Session id. Defaults to the cached one. |
| `--user-id <id>` | User id, as for `run`. |

### The paused-run cache

Paused runs live at `~/.ixora/agentos-paused-runs/<run_id>.json` for 24 hours.
Each entry holds:

- `agent_id`, used when `continue` is given only the run id.
- `session_id`, sent with `--confirm` and `--reject`. The server needs it to
  continue a run. The entry is merged on every new pause, so a later event
  without a session id does not erase it.
- `prompt`, the message that started the run, shown by `pending`.

A `continue` that resolves the pause deletes the entry. A run that pauses again
keeps it.

When the cache has no entry and no agent id is given, the command exits `1`:

```text
Error: No cached paused state for run run_abc. Pass agent_id explicitly: ixora agents continue <agent_id> run_abc --confirm --session-id <session_id>
```

With the agent id and `--session-id`, `--confirm` and `--reject` read the
pending calls from the server instead. This is how to resolve a pause in a run this machine did not
start, such as a Company Task's run or one Ixora Assistant started. A run that is
not paused on a tool call exits `1` with
`Run <run_id> is not waiting for a tool confirmation (status <status>).`
Without `--session-id`, the command exits `1` before it calls the server,
because the server reads a run only within its session. Take the session id
from the run's output, for example `ixora company tasks get <task_id>`.

---

## `pending [run_id]`

List or show runs paused for tool confirmation, from the local cache. The list
re-reads each cached run from the instance and drops the ones that have since
finished (approved elsewhere, driven by `--bypass-confirmations`, or
cancelled). A run the instance does not answer for keeps its entry. Showing one
run reads the cache only.

```bash
ixora agents pending
ixora agents pending 5046ca44-ffc0-4468-8d92-db215001cbfe          # one run: tool calls and prompt
ixora agents pending 5046ca44-ffc0-4468-8d92-db215001cbfe --json   # the cache entry
```

```text
  RUN ID                                 AGENT                          AGE   TOOLS   TOOL NAMES
 ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  5046ca44-ffc0-4468-8d92-db215001cbfe   ibmi-security-agent            2m    2       validate_and_run_sql, validate_and_run_sql

Approve: ixora agents continue <RUN ID> --confirm --stream
Reject:  ixora agents continue <RUN ID> --reject --stream
Runs a Routine or Task started: ixora company routines runs <id>, ixora company tasks runs <id>
```

The cache is local: `pending` shows only runs this CLI saw pause. A run a
Routine, Task or schedule started is not in it; list a Routine's or Task's runs
with [`company routines runs`](company.md) or `company tasks runs`. Entries
older than 24 hours are pruned before listing.

---

## `resume <agent_id> <run_id>`

Reconnect to a running agent's SSE stream after the connection dropped. The
server replays the events you missed.

```bash
ixora agents resume ibmi-agent <run_id>
ixora agents resume ibmi-agent <run_id> --last-event-index 42
ixora agents resume ibmi-agent <run_id> --session-id <session_id>
```

| Flag | Effect |
|---|---|
| `--last-event-index <n>` | 0-based index of the last event you received. Omit to replay from the start. |
| `--session-id <id>` | Needed when the run is no longer in the server's in-memory buffer: the CLI then replays it from the database. |

---

## `cancel <agent_id> <run_id>`

Cancel a run in progress.

```bash
ixora agents cancel ibmi-agent <run_id>
ixora agents cancel ibmi-agent <run_id> --session-id <session_id>
```

```text
Success: Cancelled run <run_id> for agent ibmi-agent
```

| Flag | Effect |
|---|---|
| `--session-id <id>` | The run's session. Needed for a run this CLI did not start with `--background`; `ixora sessions list --type agent --component-id <agent_id>` shows it. |
| `--dry-run` | Check the agent exists and print the plan as JSON. |

The CLI checks the run first. It exits `1` when it cannot find the run or the
run already finished. Cancelling stops new events and marks the run cancelled;
a tool call already in flight may still complete.

---

## `init` / `apply` / `diff` — the agent definition

An agent you build is a **manifest**: one Markdown file, `agent.md`. Its YAML
front matter holds the agent's settings, databases and SQL tools, and its body
is the agent's instructions. `apply` sends it to the instance. The
instance validates it, stores a new **version** when the definition changed,
and reports what changed.

A manifest names its databases in a `sources:` block, either inline or by the
name of a stored [connection](connections.md), and every user and schedule
runs the agent on those sources' connections. The model override and the
schedules are **wiring** on the instance
([`set-model`](#set-model-agent_id-model----clear),
[`schedules`](schedules.md)), and every `apply` keeps them.

The usual loop:

1. `ixora agents init agents/order-holds --source-type ibmi` creates a starter folder.
2. `ixora explore -c <connection> tool <name> agents/order-holds` runs one of
   its IBM i SQL tools read-only ([`explore`](explore.md)).
3. `ixora agents diff agents/order-holds` shows what `apply` would change.
4. `ixora agents apply agents/order-holds` writes a version.
5. `ixora agents run order-holds '<message>'` runs it on its sources'
   connections.

### The manifest

```markdown
---
apiVersion: ixora/v3                 # required
kind: Agent                          # required
id: order-holds                      # required
name: Order Holds                    # required
description: Reports orders stuck on hold and releases credit holds that qualify.
model: anthropic:claude-sonnet-4-6   # a preference, used only if the instance catalog has it
# reasoning_model: openai:o3         # plans before answering; off unless the catalog has it
# followup_model: anthropic:claude-haiku-4-5   # suggests follow-up prompts; off unless the catalog has it
sources:
  system: { type: ibmi, connection: ordersvc@acmedev }   # a stored connection, or an inline document
tools:
  list_holds:
    type: ibmi-sql
    source: system
    description: Orders on hold, oldest first.
    statement: SELECT ORDER_ID, HOLD_CODE, HELD_SINCE FROM ORDLIB.ORDER_HOLDS ORDER BY HELD_SINCE
prebuilt:
  - { source: system, toolsets: [sql, discovery] }       # ixora agents prebuilt ibmi
# toolkits: [web]                    # external MCP servers: ixora toolkits list
skills: [ibmi]                       # a name, {name, scope, version}, or {path: skills/mine}
# knowledge: "User Documents"        # ixora knowledge bases
# learning: false                    # on by default
# company: false                     # leave the Company tools off
# allow_override: true               # let a person name another connection for one run
# filesystem:                        # files kept across runs: ixora filesystems
#   company: read                    # the shared Company files: none, read, read_write
#   store: { scope: agent }          # agent, user, or shared (with name:); access: read or read_write
# offload: true                      # store large tool results, give the model a preview
# options: { num_history_runs: 3 }   # raw agno Agent fields, agno's names
---

You report orders that are stuck on hold.

- Use `list_holds` for any question about holds.
- Report what the tools return, and never guess numbers.
```

**The body.** Everything below the front matter is the agent's instructions,
starting at the first line that is not blank. When the front matter also has
`instructions`, that text goes after the body, with a blank line between them.
Use it to add a file that agents in the same folder share: `instructions: { file: house-rules.md }`.
With no body, `instructions` is all of the instructions.

**Other files.** Keep the SQL tools in the front matter, so that one file
defines the whole agent, and link skills as folders (`skills: [{path: skills/mine}]`).
When an agent has more tools than you want in one file, `tool_files` lists YAML
files that hold more of them.

**YAML.** A manifest can also be a YAML file, `agent.yaml`, with the same keys
and the instructions under `instructions`. Both forms make the same agent, so
applying one after the other reports `unchanged`. A folder holds one of the two,
and `apply` refuses a folder that holds both.

| Key | Purpose |
|---|---|
| `apiVersion` | `ixora/v3`. Required. The CLI refuses any other value before it sends anything, and the instance refuses an `ixora/v2` manifest (`manifest_invalid`) with a message that says to convert it. |
| `kind` | `Agent`. Required. A team manifest (`kind: Team`) is refused here and applied with [`ixora teams apply`](teams.md#team-manifests). |
| `id` | Stable agent id. Required. No whitespace, and none of `/ \ ? # %`. |
| `name` | Display name. Required. |
| `description` | Description. |
| `instructions` | System instructions added after the Markdown body: an inline string, or `{file: <path>}` relative to the manifest. In a YAML manifest, all of the instructions. |
| `model` | Preferred `provider:model-id`. Used only when the instance catalog has it; otherwise the instance default runs. |
| `reasoning_model` | `provider:model-id` that plans before each answer. Used only when the instance catalog has it; otherwise the agent runs with no reasoning step. |
| `followup_model` | `provider:model-id` that suggests follow-up prompts after each answer. Used only when the instance catalog has it; otherwise the agent suggests none. |
| `sources`, `tools`, `tool_files`, `prebuilt` | The agent's databases and its SQL tools. See [`ixora/v3`](#ixorav3-an-agent-with-its-own-database-sources). |
| `toolkits` | External MCP servers stored on the instance. See [toolkits](#toolkits-in-a-manifest). |
| `skills` | Platform skills: a name (its latest version, resolved as in [Scopes](#scopes)), `{name, scope, version}` to pick a scope or pin a version, `owner/name` or `{name, owner}` for another member's personal skill, or `{path}` for a local folder `apply` pushes to your personal scope first. See [skills](#skills-push-dir--skills-list--skills-get-name--skills-delete-name). |
| `knowledge` | A knowledge base by its ID or name, for example `field-notes` or `"User Documents"`. List them with [`ixora knowledge bases`](knowledge.md#bases). |
| `learning` | `true` (default), `shared`, `isolated`, or `false`. Where the agent saves and reads its learnings. See [What a learning is](learnings.md#what-a-learning-is). |
| `company` | Company tools, on by default: the agent reads Goals, Projects, Tasks and Findings, proposes a Project or a Task, reports a Finding, and changes nothing else in Company. `false` leaves them off. See [Agents in Company](company.md#agents-in-company). |
| `allow_override` | `true` lets a person who runs the agent name another connection of a source's type for one run. Default `false`. See [Running a source on another connection](#running-a-source-on-another-connection). |
| `filesystem` | Files the agent keeps across runs. Left out, the agent reads and writes the Company files and the instance's shared store `notes`. `company` (`none`, `read`, or `read_write`) gives it the shared Company files. `store` gives it one store of its own: `scope: agent` (the agent's files), `scope: user` (each user's files), or `scope: shared` with a `name` (the files of every agent that names the store), and `access` (`read` or `read_write`, the default). See [File systems in a manifest](#file-systems-in-a-manifest). |
| `offload` | Stores a large tool result and gives the model a preview: `true`, `{threshold_chars, ttl}`, or `false`. Off by default. See [Result offloading](#result-offloading). |
| `options` | Raw agno `Agent` fields under agno's names. A key that has its own top-level field is refused, as are `filesystem`, `offload_tool_results`, and `save_response_to_file`, which no stored agent can set under agno's names (400). |
| `metadata` | Free-form mapping. |

The CLI rejects an unknown key, including one in a skills entry, before it
pushes or sends anything:

```text
Error: Unknown field(s) in manifest: stage. Valid keys: apiVersion, kind, id, name, description, instructions, model, reasoning_model, followup_model, sources, tools, tool_files, prebuilt, toolkits, skills, knowledge, learning, company, allow_override, filesystem, offload, options, metadata.
```

The instance checks the rest (sources, tool definitions, an unknown knowledge
base) and names the exact path on error. Any instance serves
the JSON Schema of the keys at `GET /manifests/schema`.

### File systems in a manifest

`filesystem` lets an agent keep files across runs. Use it for working files the agent reads and writes by path, such as snapshots, drafts, or findings it hands to another agent. For facts about a person that the agent should recall without being told where to look, use `learning` instead.

```yaml
filesystem:
  company: read                  # read the shared Company files (read_write also writes and publishes pages)
  store:
    scope: shared                # agent: the agent's files; user: each user's; shared: every agent naming it
    name: acmedev-perf           # shared only
    access: read_write           # or read
```

- An agent holds at most one store. A `read` store gets the tools to list, read, and search files; `read_write` adds writing, appending, line edits, and moving. No agent deletes a file.
- `company: read_write` adds writing a Company file and saving a page, which pauses the run for you to confirm. The Company files need Company OS on the instance; while it is off, `diff` and `apply` warn and the agent runs without them.
- A shared store belongs to the owner of the first agent applied with its name. Its owner can make it private with `ixora filesystems private <name>`, and then `diff` and `apply` refuse another owner's agent (`403 file_store_private`).
- A toolkit reference whose `include_tools` names one of the file tools (such as `read_file`) is refused beside a store, because the agent could hold only one tool of that name.
- A change to `filesystem` is a `surface` change.

Browse the files with [`ixora filesystems`](filesystems.md). `ixora agents get <id> --json` shows the setting under `runtime.filesystem`.

### Result offloading

```yaml
offload:                   # every tool; `offload: true` uses the defaults
  threshold_chars: 4000    # default 16000
  ttl: 12h                 # s, m, h, or d; default: until the session is deleted
```

With offloading on for a tool, a result longer than the threshold is stored, and the model gets a preview with the result's size and id. The agent also gets the tools `read_result` and `search_result`, which read the stored result a page at a time or search it.

| `offload` | Which tools offload |
|---|---|
| Left out (the default) | Only the tools that set `offload: true`, and the prebuilt tools that an entry's `offload` list names, at the default threshold |
| `true`, or a mapping with `threshold_chars` and `ttl` | Every tool. A tool under `tools` opts out with `offload: false`. A prebuilt tool cannot opt out |
| `false` | No tool. `apply` warns about each tool that sets `offload: true` |

- A prebuilt entry names its tools in a list: `{ source: shop, toolsets: [data], offload: [execute_sql] }`.
- A stored result belongs to its session, and deleting the session deletes it.
- The instance refuses `offload` beside `options.compress_tool_results`, a `ttl` without a unit, and a prebuilt `offload` name that the entry does not attach.
- A change to any `offload` key is a `content` change.

### Toolkits in a manifest

`toolkits` names [toolkits](toolkits.md): external MCP servers stored on
the instance with `ixora toolkits add`. They are not the prebuilt toolsets of
a source. A toolkit's calls run on its host, outside the
instance, whoever runs the agent. A personal toolkit sends its owner's header
values; an instance toolkit sends the instance's.

```yaml
toolkits:
  - web                                  # built in: web search
  - name: github                         # or just `- github`
    include_tools: [search_issues, get_issue]
  - {name: jira, scope: instance}        # the instance's jira, even if you have your own
```

- An entry is a name, or `{name, scope, include_tools, exclude_tools,
  confirm}`. The options only narrow the stored toolkit. They never change its
  URL or credentials.
- An agent can use your personal toolkits, instance toolkits, and the built-in
  ones. Another person's personal toolkit is unknown to your apply (exit `1`).
- A toolkit change is a `surface` change.

### Scopes

Every skill and toolkit lives in one scope:

| Scope | Holds | Who writes it | Who sees and uses it |
|---|---|---|---|
| `builtin` | The skills the instance seeds at boot (`ibmi`, `sysadmin`, …), the `web` toolkit, and the `slack` toolkit when the instance has a Slack token | The image | Everyone |
| `instance` | Shared skills and toolkits | Admins | Everyone |
| `personal` | One person's skills and toolkits | That person | Skills: everyone reads them. Toolkits: that person; admins can list and delete them |

- Names are unique within a scope. Your personal `github` and the instance's
  `github` are two toolkits.
- A bare name resolves for you, most specific first: your `personal` item,
  then `instance`, then `builtin`.
- `apply` resolves every skill and toolkit as the person who applies, and pins
  the result. Another person's personal items never change your agent.
- Skills carry no credentials, so every member lists and reads every skill,
  personal ones included. A manifest names another member's personal skill as
  `owner/name`; a bare name never reaches it. Toolkits stay private: a member
  sees only their own personal toolkits.
- A manifest entry's `scope:` picks a scope. On the commands, `--scope` does,
  and `--owner <user>` names a person's personal item (any member for skills;
  admins only for toolkits, which also take `--all` for everyone's). A member
  who passes `--owner` or `--all` to a toolkit command, or writes to
  `instance`, gets `403 admin_required`.
- `skills push` and `toolkits add` write to your personal scope unless you
  pass `--scope instance`.
- A service account's personal items belong to the person who owns it.

### `init <dir>`

Create a starter `ixora/v3` agent folder. No server call.

```bash
ixora agents init agents/order-holds --source-type ibmi
ixora agents init agents/sales --source-type postgres --name 'Sales'
```

```text
Created agents/order-holds/agent.md
Next: edit the source in agents/order-holds/agent.md, or name a stored connection in it (connection: <name>), then ixora agents apply agents/order-holds
```

- The folder name is the agent id, so it must already be one: `order-holds`,
  not `Order_Holds`. Otherwise the command names the id to use and exits `1`.
- `--name` sets the display name. Default: the id's words, capitalized.
- `--source-type postgres|mysql|sqlite|ibmi` picks the type of the one source,
  `main`. It is required: without it the command lists the four types and
  exits `1`. For another Toolbox type, start from any starter, write the
  source by hand, and pick its tools from
  [`ixora agents prebuilt <type>`](#prebuilt-type).
- The front matter of `agent.md` has the source, one SQL tool that reads
  only the catalog (`system_status` for IBM i), and the type's prebuilt tools
  (for IBM i, the `sql`, `discovery` and `cl` toolsets). Its body tells
  the agent to prefer its named SQL tools.
- The source's password is a reference such as `${ORDER_HOLDS_PASSWORD}`, which
  `apply` reads from your environment. A SQLite source has no password, so its
  starter names a file path instead and leaves the prebuilt `execute_sql` off,
  because that tool can write any file the instance can write.
- If the folder already has an `agent.md` or an `agent.yaml`, nothing is written and the command exits `1`.
- `-o json` prints `{agent_id, files}`.

### `apply <manifest|dir>` and `diff <manifest|dir>`

```bash
ixora agents diff agents/order-holds
ixora agents apply agents/order-holds
ixora agents apply agents/order-holds --expect-version 4
```

| Command | Behavior |
|---|---|
| `apply` | Sends the bundle to `POST /manifests:apply`. Writes a new published version only when the definition changed; reports `unchanged` otherwise. |
| `apply --dry-run` | Same as `diff`. |
| `apply --expect-version <n>` | Stops with exit `1` if the current version is not `n` (another apply landed first). |
| `diff` | Sends the same bundle to `POST /manifests:diff`: what `apply` would change. Writes nothing. |

**The bundle.** A folder argument means its `agent.md` or `agent.yaml`. A file
argument may have any name: a `.md` file is read as front matter and a body,
and any other file as YAML. The CLI sends the manifest, with the Markdown body
as its `instructions`, plus the files it references (`instructions: {file}`, and
`tool_files`), keyed by path relative to the manifest. No other file in
the folder is sent. A reference must stay inside the manifest's folder: no
`..`, no absolute path. Each file may hold 256 KiB, and the bundle's files
1 MiB in all. The request may hold 4 MiB of JSON; a larger one is refused with
`413 request_too_large`. Skills are not in it: `apply` pushes them to the skill
store first (below), and the manifest names them.

**The git source.** The bundle carries where it came from: the tag at `HEAD`
(else the branch), the short commit, and whether any bundle file differs from
that commit (`dirty`). The instance records it with the version. Every command
names a version by it: `<tag or branch>@<commit>` (`main@3f9c2e1`,
`v1.1.0@3f9c2e1`), a bare commit when `HEAD` is detached, plus `, dirty` for
uncommitted changes. A folder outside git has no source.

**Skills.** `apply` first pushes each `skills: [{path: …}]` folder to your
personal scope, as [`skills push`](#skills-push-dir--skills-list--skills-get-name--skills-delete-name)
does, and sends the entry as `{name, scope: personal, version}`. Each push is
reported on stderr (`Success: Pushed skill 'my-skill' version 2 (personal)`).
`diff` never pushes: it compares by name against the latest version in your
personal scope, and says so on stderr.

**Refusals.** These print the instance's reason and exit `1`:

- a manifest the instance refuses (`manifest_invalid`);
- an `--expect-version` that another apply overtook (`version_conflict`);
- an id that belongs to a built-in agent, an archived agent, or a component no
  manifest defined (`agent_id_taken`, `agent_archived`);
- an agent you do not own (`403 not_agent_owner`).

**The IBM i example agents.** The `ixora-ai/ibmi-examples` repository keeps four IBM i agents
as manifests in `ibmi-agents/`, one folder per agent with its `agent.md`. You apply one from a checkout of that
repository like any other manifest, and `--connection` names the stored IBM i
connection that its `system` source runs on (the knowledge agent has no source
and needs no `--connection`):

```bash
ixora agents apply ibmi-agents/ibmi-agent --connection system=acmedev
```

The same folder holds `ibmi-team`, a team manifest that delegates to the four
agents. Apply the agents first and the team last; see
[The IBM i team](teams.md#the-ibm-i-team). The folder's README lists what each
agent needs from the instance.

**Read-only on the instance.** An agent applied from a manifest refuses
definition edits through [`components`](components.md) or the UI
(`409 definition_managed`). Change the manifest and apply it. Rollback and
delete stay allowed.

### `ixora/v3`: an agent with its own database sources

An `ixora/v3` manifest carries its own database connections. Its `sources` map
holds one document per database in MCP Toolbox for Databases' YAML, and its
`tools` map holds one SQL tool document per tool. `apply` creates, updates and
removes the connections the sources describe, so an agent with inline sources
needs no `connections add`. A `type: ibmi` source runs on the instance's own
IBM i tools over Mapepire. Every other type runs through Toolbox. Every user
and every schedule runs the agent on its sources' connections.

```markdown
---
apiVersion: ixora/v3
kind: Agent
id: sales
name: Sales
sources:
  shop:
    type: postgres
    host: db.example.com
    port: 5432
    database: shop
    user: agent_ro
    password: ${SHOP_PASSWORD}     # a reference: the value never sits in the manifest
    access: read_only              # the default
tools:
  top_customers:
    type: postgres-sql
    source: shop
    description: Customers ranked by revenue.
    statement: SELECT name, revenue FROM customers ORDER BY revenue DESC LIMIT $1
    parameters:
      - { name: limit, type: integer, description: Rows to return }
    confirm: true                  # pause for approval before each call
tool_files: [tools/extra.yaml]     # more tools, relative to the manifest
prebuilt:
  - shop                           # the type's default toolset
  - { source: shop, toolsets: [monitor, health], exclude: [execute_sql], confirm: [] }
toolkits: [web]                    # external MCP servers
---

You answer questions about the shop's customers and revenue.
```

A source can instead name a connection stored on the instance
(`ixora connections add`). The applier's personal connection of that name is
used, else the instance connection of that name. `access` beside `connection`
may only narrow the connection's own access. Such a source needs no secret
value and no certificate pin, because the connection holds both.

```yaml
sources:
  shop:
    type: postgres
    connection: shop_ro            # a stored connection's name
    access: read_only              # optional; may only narrow
```

`--connection <source>=<name>` (repeatable) runs a source on another stored
connection for this apply, for example when your connection has another name
than the manifest's: `ixora agents apply ./sales --connection shop=my_shop`.

**Lending a personal connection.** When a source names your personal
connection and the agent does not use that connection yet, everyone who may
run the agent runs on it. `apply` prints one line per such connection and asks
`Lend it?`. `--yes` confirms without asking. Without a terminal and without
`--yes`, `apply` prints the lines and exits `1` (`lend_confirmation_required`).
`diff` prints `Would lend your connection <name> to everyone who may run
<agent>.` and exits `0`.

`ixora agents prebuilt` lists the toolsets each source type offers, and
`ixora agents prebuilt <type>` lists their tools.

**What limits the agent.** The manifest decides which sources, tools and
prebuilt toolsets the agent has, which tools are left off, and which pause for
approval. The database login decides what those tools can do. Ixora checks no
SQL itself. `access: read_only` makes the instance set the connection's
read-only default (Postgres and MySQL session settings, SQLite `mode=ro`), but
SQL can change a session setting, so give the source a login whose grants are
read-only.

**Secret values.** `apply` reads the value of each `${NAME}` in a source from
your environment. A value of the form `ref+keyring://…` or `ref+cmd://…` is
resolved first, and an empty value counts as unset. When a value is missing,
`apply` asks for it at a masked prompt in a terminal, and otherwise lists every
missing name and exits `1` before it sends anything. The values travel only in
the apply request, never in `diff`, and the CLI never prints them. The instance
keeps them in its vault, and reuses a kept value only for a source whose
settings, values and pin have not changed: an apply that moves a source must
send its values again (`secret_missing`).

**Who may declare what.** A `type: sqlite` source is for admins only
(`sqlite_admin_only`): a SQLite file has no login, so the instance's own files
are its boundary, and `ATTACH` through `execute_sql` can write any file the
instance can write. A source type that signs in as the instance's own cloud
identity, such as `bigquery`, `spanner` or `cloud-sql-postgres`, is also for
admins only (`source_admin_only`), because its login is the instance's and not
one the source names. So is a `redis` or `valkey` source with `useGCPIAM` set to
anything but `false`. A member's database source may not name the instance's own
services or a loopback address (`source_host_refused`).

**IBM i certificates.** For each inline `type: ibmi` source, `apply` settles the TLS
certificate pin before it sends anything, in this order:

1. A `fingerprint: sha256:…` in the source is the pin, and nothing is probed.
2. When the source's own connection already stores the host and port that the
   source names now, nothing is probed: the instance keeps its pin, or, with
   `--trust <source>=sha256:…`, signs on through that pin when it differs from
   the kept one. A host written as a `${NAME}` reference is always probed,
   because the instance shows the reference and not the value it had.
3. For a new or moved source, `--trust <source>=sha256:…` probes the
   certificate and accepts it only if it matches.
4. Otherwise the CLI shows the certificate and asks, or accepts it with
   `--yes` (never an expired one).

**The report** adds a table of the sources, with the connection each runs on,
its scope (`agent` for an inline source's own connection), the access, what
enforces that access (the IBM i statement gate, or the login's grants on every
other type) and what `apply` did to the source (`diff`: would do). The lends
follow, then the warnings, then a reminder for each new source:

```text
Applied sales version 1 on prod
 SOURCE   TYPE      CONNECTION  SCOPE             ACCESS      ENFORCED BY  STATUS
 ─────────────────────────────────────────────────────────────────────────────────
 shop     postgres  shop_ro     instance          read_only   grants       created
 shop_rw  postgres  shop_rw     personal: devuser read_write  grants       created
Lent your connection shop_rw (source shop_rw) to every member with agents:sales:run.
Give shop_ro only the grants this agent's tools need.
Give shop_rw only the grants this agent's tools need.
```

`diff` accepts `--yes` and `--trust` and ignores them, because it lends nothing
and checks no certificate.

**Refusals.** Each prints the instance's reason:

| Error | Exit | When |
|---|---|---|
| `secret_missing` | 1 | A `${NAME}` has no value, or a moved source did not send its values again |
| `secret_invalid` | 1 | A value is empty, or holds a control character such as a tab or a line break |
| `sqlite_admin_only` | 1 | A member declared a `type: sqlite` source, or named a SQLite connection |
| `source_admin_only` | 1 | A member declared a source type that signs in as the instance's cloud identity, such as `bigquery`, or a `redis` or `valkey` source with `useGCPIAM` set to anything but `false` |
| `source_connection_not_found` | 1 | A source's `connection` names no personal or instance connection of yours |
| `source_type_mismatch` | 1 | A source's `type` is not its connection's type |
| `source_access_widened` | 1 | `access: read_write` beside a `read_only` connection |
| `remap_unknown_source` | 1 | `--connection` names a source the manifest does not have |
| `lend_confirmation_required` | 1 | The apply or rollback lends your personal connection, without `--yes` and without a terminal |
| `agent_needs_apply` | 1 | A run of an agent applied before its sources were stored with its version; apply the manifest again |
| `source_host_refused` | 1 | A member's source names the instance's own service or a loopback address |
| `source_pin_required` | 1 | A new IBM i source came without a certificate pin |
| `toolbox_rejected` | 1 | Toolbox refused the configuration: a bad field, an unreachable database or a refused login |
| `toolbox_not_installed` | 1 | The instance's image has no Toolbox binary |
| `sources_changed` | 1 | A `rollback` to a version whose sources differ from the current ones, or a run pinned to a version whose Toolbox tools differ from the current ones |
| `tool_not_found` | 1 | `call` names a tool the agent does not have |
| `type_not_found` | 1 | `prebuilt` names a source type with no prebuilt tools |
| `connection_managed` | 1 | A `connections update` or `remove` on a connection an agent manifest manages (409) |
| `source_connection_gone` | 1 | A run of an agent whose source's connection was removed; apply the manifest again with `--connection <source>=<name>` |
| `connection_owner_disabled` | 1 | A run of an agent whose source's personal connection belongs to a disabled user |
| `tool_needs_approval` | 1 | `call` names an IBM i tool that pauses for approval (`validate_and_run_sql`, `run_cl`, a `confirm` tool); run it through the agent |
| `toolbox_unavailable` | 2 | The agent's Toolbox process is not running and cannot start (on `run`, `continue` and `call`, and on a team run with such a member) |

### Manifest limits

Every list, map, and free-form field of a manifest has a maximum, far above
real use. A manifest past one is refused before the instance compiles it, with
`422 invalid_request` that names the field and the limit (`400
manifest_invalid` for the tools of a `tool_files` file). A 422 lists at
most 20 errors.

| Field | Limit |
|---|---|
| `requires` entries, all kinds over all IBM i sources | 2,000, and 2,000 per list |
| SQL tools: `tools` and the tools of `tool_files` together | 1,000 |
| One tool in `tools` | 64 KiB as JSON |
| JSON values of all SQL tools together (each mapping, list, and scalar) | 32,768 |
| `tool_files` | 256 |
| `prebuilt`, `toolkits`, `skills` | 256 each |
| A toolkit's `include_tools`, `exclude_tools`, `confirm` | 1,024 each |
| `metadata`, `options` | 64 KiB each, as JSON |
| Bundle files | 256 files, 256 KiB each, 1 MiB in all |
| A tool's name; toolset, toolkit, and skill names | 1,024 characters |
| Each string of a `requires` entry | 1,024 characters |
| `description` | 2,048 characters |
| `instructions` written inline | 256 KiB |
| [`explore tool`](explore.md#testing-a-tool-before-apply) `--param` values | 64 KiB as JSON |

Skills are not part of the manifest request, so these limits do not count
them: a skill push has its own (at most 64 files and 1 MiB).

### The apply and diff report

Each change has a class:

- `content`: instructions, a statement's text, skills, knowledge, options.
- `surface`: a tool added, removed, or moved to another source; parameters;
  toolsets; a toolkit added or removed, or its `include_tools`,
  `exclude_tools`, or `confirm` changed.
- `authority`: a source's `requires` changed.

For each IBM i source whose authority changed, and on the first apply, the
instance checks the user profile of the source's connection against its
`requires`. It prints each
missing grant with the command that grants it, and `could not check` for a
grant it cannot verify. This is a warning, never a block. The first line of
the report names the instance.

After the changes, the report prints one line per skill the agent pins and per
toolkit it calls, each with the [scope](#scopes) its name resolved to, on every
apply and diff, even when nothing changed:

```text
  skill      ibmi (builtin) v1
  skill      ops-runbook (personal: devuser) v4
  toolkit    github (personal: devuser) sends data to api.githubcopilot.com, outside this instance
  toolkit    jira (instance) sends data to jira.acmedev.example.com, outside this instance
```

```text
$ ixora agents apply ./order-holds
Applied order-holds version 4 (v1.1.0@3f9c2e1) on prod
  authority  + ORDLIB/ORDDTL *USE for system
  ohinspect@acmedev lacks ORDLIB/ORDDTL *USE. Run:
    GRTOBJAUT OBJ(ORDLIB/ORDDTL) OBJTYPE(*FILE) USER(OHINSPECT) AUT(*USE)

$ ixora agents diff ./order-holds
order-holds on prod: version 4 (v1.1.0@3f9c2e1) → main@9a1b2c3, dirty
  content    instructions ~2 lines
```

- `diff` of a folder outside git ends its first line with `files outside git`.
  A `diff` with nothing to change prints `no changes`.
- An unchanged apply names the version that stays current:
  `order-holds unchanged at version 4 (v1.1.0@3f9c2e1) on prod`.

**Static checks.** The report also prints the instance's checks of each tool's
SQL, as `warning` or `note` lines:

- unqualified object names, always;
- for an IBM i source that declares `requires`, the objects and IBM service
  authorities its tools use that it does not declare;
- for an IBM i source without `requires`, at most one note pointing at
  `suggested_requires`;
- a note when the checks ran through a profile with `*ALLOBJ`: they then prove
  nothing about least privilege.

The checks and the diff are bounded. Past a bound, a note says what was not
checked, and nothing is blocked:

- A statement that names more than about 45 objects (a parse result over
  128 KiB) is not checked.
- One diff or apply checks at most 2,000 declared requirements, tools,
  and objects, and at most 2,000 requirements against the user profile. One
  note per source says how many were left.
- A check that waits more than 30 seconds for its turn is not run
  (`not checked: timed out …`).
- Your diffs and applies run their checks two at a time. A third goes ahead
  unchecked (`not checked: …`).
- A diff shows at most 5,000 lines in all line by line. Past that, a field
  reads `changed (too large to show line by line)`.

Instance warnings, such as a model preference missing from the catalog, go to
stderr. A `reasoning_model` or `followup_model` the catalog does not have is
switched off, never replaced by another model:

```text
Warning: reasoning_model 'openai:o3' is not in this instance's catalog; the agent runs with no reasoning step.
```

When an admin applies or diffs a change to an agent that someone else owns,
the instance adds a warning that names the owner. An apply never changes an
agent's owner:

```text
Warning: Owned by alice, not you: this apply changes their agent and the owner stays alice.
```

**JSON.** With `-o json` both commands print the instance's response:

```text
{agent_id, action, version, previous_version, source, previous_source,
 changes, warnings, owner, findings, checks, suggested_requires, references,
 skills, toolkits, sources, lends}
```

- `action` is `created`, `updated`, or `unchanged`.
- `owner` is the agent's owner, or you on a create.
- `source` and `previous_source` are `{ref, commit, dirty}`.
- `suggested_requires` maps each checked source to what its tools use, in
  `requires` form: CL system names for files and libraries, `EXECUTE` on
  routines, and what the IBM services they call need.
- `references` lists each object a tool names: `{tool, source, object, type,
  usage, requires, note}`.
- `skills` lists each skill the agent pins: `{name, version, scope, owner}`.
- `toolkits` lists each toolkit the agent calls: `{name, scope, owner, host,
  builtin}`.
- `owner` is the person for a `personal` item, else `null`.

`diff` returns the checks even when the definition is unchanged. `apply`
returns them when it writes.

---

## `sources <agent_id>` / `sources check <agent_id>`

`sources` lists an `ixora/v3` agent's database sources: the connection each
runs on, its scope (`agent` for an inline source's own connection), the access
a call runs with, the state, and the tools. `sources check` signs on to each
source's connection, adds `OK` and `DETAIL`, and exits `1` when any source
fails.

```bash
ixora agents sources sales
ixora agents sources check sales
```

```text
SOURCE   TYPE      CONNECTION  SCOPE             ACCESS      STATE    TOOLS
shop     postgres  shop_ro     instance          read_only   running  top_customers +4
shop_rw  postgres  shop_rw     personal: devuser read_write  stopped  refund_order
```

`STATE` is `running`, `draining`, `stopped` or `error` for a Toolbox source,
and `ready` or `error` for an `ibmi` source. A source is `draining` after an
apply or a `connections update` while its old Toolbox process finishes the
runs that still hold it. When a new process already runs beside a draining
one, the state reads `running (2 processes)`.

`document` in `-o json` shows each connection's document to its owner or an
admin (null for anyone else), with a credential written as literal text
replaced by `***` for everyone but the owner.

## `call <agent_id> <tool>`

Call one tool of an agent without a model, and print the rows it returns: a
Toolbox tool or an IBM i SQL tool. Only the agent's owner or an admin may call
it. The call runs at once and records no approval, so a Toolbox tool marked
`confirm`, and a Toolbox tool that writes, does not pause. An IBM i tool that
would pause for approval in a run (`validate_and_run_sql`, `run_cl`, a tool
declared `confirm: true`) is refused with `409 tool_needs_approval` before any
connection opens: run it through the agent with `ixora agents run`. An IBM i
tool runs under its statement gate and the connection's access.

```bash
ixora agents call sales top_customers -p limit=5
ixora agents call sales top_customers --params '{"limit": 5}'
```

Each `-p key=value` is sent as a typed value when it reads as JSON (`5`,
`true`, `[1,2]`) and as a string otherwise. `--params` takes every parameter as
one JSON object, and `-p` values override its keys, so use `--params` to send a
string that looks like a number. A tool that fails prints its error and exits
`1` (`tool_error`). `-o json` prints `{rows}`.

## `prebuilt [type]`

List the prebuilt toolsets Toolbox offers for each source type, and the one a
bare `prebuilt: [<source>]` entry attaches. With a type, list each toolset's
tools and their descriptions. A manifest's `prebuilt` entry names these
toolsets, and an unknown name is refused with the valid ones.

An `ibmi` source's prebuilt entry runs natively, not on Toolbox, and attaches
only the toolsets it names, for example
`{ source: system, toolsets: [sql, discovery] }`. The reserved `sql`,
`discovery` and `cl` toolsets give the built-in IBM i tools, and the others are
curated SQL toolsets; `ixora agents toolsets list` lists them all.

```bash
ixora agents prebuilt
ixora agents prebuilt postgres
```

## `versions <agent_id>` / `rollback <agent_id> <version>`

```bash
ixora agents versions order-holds
ixora agents rollback order-holds 3
```

```text
  VERSION   STAGE       SOURCE           CREATED                CURRENT
 ───────────────────────────────────────────────────────────────────────
  4         published   v1.1.0@3f9c2e1   2026-09-20T14:02:11Z   *
  3         published   v1.0.0@9a1b2c3   2026-09-12T09:40:57Z
```

`versions` columns: `VERSION`, `STAGE`, `SOURCE` (`<tag or branch>@<commit>`,
plus `, dirty` for uncommitted changes), `CREATED`, `CURRENT` (`*` marks the
version that runs). `-o json` prints the rows as the instance returns them:
`{version, stage, ref, commit, dirty, created_at, current, model,
reasoning_model, followup_model}`. The last three are the model preferences
the version's manifest named (`null` when it named none); `-o wide` adds them
to the table as `MODEL`, `REASONING` and `FOLLOWUP`.

`rollback` makes an earlier version current. It writes no new version.

```text
Success: Agent 'order-holds' now runs version 3 (v1.0.0@9a1b2c3) on prod.
```

- The model override and schedules stay as they are.
- An unknown version exits `1` and points at `versions`. A draft version is
  refused (`invalid_version`).
- A version that names your personal connection, which the agent does not use
  now, lends it as `apply` does: the CLI asks `Lend it?`, and `--yes` confirms
  without asking.
- `-o json` prints `{agent_id, version, previous_version, source}`.

---

## `set-model [agent_id] [model] | --clear`

Set an agent's default model. This **override** is wiring on the instance: it
persists across `apply` and restarts.

The instance resolves an agent's model in this order:

1. the override;
2. the manifest's `model`, if the instance catalog has it;
3. the instance default.

[`get`](#get-agent_id) shows the model and the rule that picked it. To use
another model for one run only, pass [`run --model`](#run-agent_id-message).

```bash
ixora agents set-model order-holds anthropic:claude-opus-4-6
ixora agents set-model order-holds             # in a terminal: pick from GET /models
ixora agents set-model                         # in a terminal: choose the agent, then the model
ixora agents set-model order-holds --clear     # back to the manifest preference or instance default
```

| Argument / flag | Purpose |
|---|---|
| `[agent_id]` | An agent applied from a manifest, or a code-defined agent. An agent built in Studio keeps its model in its definition and is refused (`409 model_not_overridable`). Omit it in a terminal to choose from the instance's agents. |
| `[model]` | `provider:model-id` from the instance catalog (`ixora models list`). Omit it in a terminal to choose from the catalog. An empty catalog is an error that says to run `ixora models add`. |
| `--clear` | Remove the override (sends `{"model": null}`). Cannot be combined with a model. |

- Only the agent's owner or an admin may change it (`403 not_agent_owner`). A
  code-defined agent's model is admin-only. Ixora Assistant (`superagent`) is a
  team, so `agents set-model` does not reach it.
- A model outside the catalog is refused with `model_not_in_catalog` (an admin
  adds one with `ixora models add`), and one that cannot be built with
  `model_unavailable`. Both exit `1`.
- An agent built in Studio must keep a model from the catalog too. Saving one
  with another model is refused (`400 model_not_in_catalog`). One saved
  earlier with a model the catalog no longer has stops loading: its runs and
  `inspect` fail with `422`, and `list` leaves it out, until its model changes
  or an admin adds the model back.
- The output names the model, the rule, and the instance:
  `Success: Agent 'order-holds' model set to anthropic:claude-opus-4-6 (override) on prod.`
- `-o json` prints `{agent_id, model, rule}`. `rule` is `override`,
  `manifest`, or `default`.
- Outside a terminal, or with `-o json` or `-o compact`, `set-model` never
  prompts: pass the agent id and the model (or `--clear`). A missing one is an
  error (exit `1`).

Add models to the catalog, and set the instance default, with
[`ixora models`](models.md).

---

## `set-approval [agent_id] [mode] | --clear | --default`

Set whether the agent's confirmation-required tools pause the run for
approval, or, with `--default`, the instance default for agents without their
own setting. The setting is stored on the instance. It applies to the next run
and every later one, with no restart, however the run starts: `agents run`,
background runs, schedules, team members, runs Ixora Assistant starts, MCP,
and `chat`. A team takes no mode of its own: a team leader's own tools follow
the instance default, and each member of a team runs under its own mode. A team
manifest's leader has no tools, so it has nothing to approve.

| Mode | Effect |
|---|---|
| `confirm` (default) | Each call to `validate_and_run_sql`, `run_cl`, `run_write_tool`, or a toolkit tool under `confirm` pauses the run until a person approves or rejects it. |
| `bypass` | Those calls run without asking, on the agent's connections. |

Under `bypass`, `validate_and_run_sql` runs what the connection's access
allows:

- `read only`: one SELECT, WITH or VALUES statement.
- `read call` (the default): also CALL. A CALL can run any procedure,
  including `QSYS2.QCMDEXC`, which runs any CL command. The read-only CL
  setting applies to `run_cl` only, not to a CALL through this tool.
- `all`: any statement, writes included.

To keep an agent under `bypass` to reads, give its source a connection with
access `read only`.

`bypass` does not change:

- describe-before-run and the toolset scope;
- the connection a call runs on, and that IBM i profile's authority;
- tools that ask the user for input, and approval records
  ([`approvals`](approvals.md));
- Ixora Assistant's own tools and Platform Builder. Their confirmations,
  such as `continue_paused_run`, always pause.

To stop Ixora Assistant (the team `superagent`) pausing on SQL, set the
instance default, or the mode of the agent it delegates to.

The instance resolves an agent's mode in this order:

1. the agent's own setting (`set-approval <agent_id>`);
2. the instance default (`set-approval --default`);
3. `confirm`.

A `bypass` set by the agent's owner covers only the owner's own runs; anyone
else who runs the agent gets the instance default. A `bypass` set by an admin,
and any `confirm`, cover every run.

```bash
ixora agents set-approval ibmi-agent bypass
ixora agents set-approval ibmi-agent                     # in a terminal: choose the mode
ixora agents set-approval                                # in a terminal: choose the agent, then the mode
ixora agents set-approval ibmi-agent --clear             # back to the instance default
ixora agents set-approval --default bypass               # the instance default (admin)
ixora agents set-approval --default --clear              # remove it: confirm applies again (admin)
ixora agents set-approval --default -o json             # show the instance default
```

| Argument / flag | Purpose |
|---|---|
| `[agent_id]` | A built-in agent, an agent applied from a manifest, or an agent built in Studio. Omit it in a terminal to choose from the instance's agents. A team id is not found. |
| `[mode]` | `confirm` or `bypass`. Omit it in a terminal to choose. Any other value exits `1` before a request is sent. |
| `--clear` | Remove the setting (sends `{"mode": null}`, or `DELETE /approval-mode` with `--default`). Cannot be combined with a mode. |
| `--default` | Set the instance default (`PUT /approval-mode`) instead of an agent's. Takes the mode as its only argument; without one, it shows the default (`GET /approval-mode`) outside a terminal and lets you choose in one. Setting it is admin only (`config:write`). |

- Only the agent's owner or an admin may change an agent's mode
  (`403 not_agent_owner`). A built-in agent's mode is admin-only.
- The output names the mode in force, the setting that chose it, and the
  instance:
  `Success: Agent 'ibmi-agent' approval mode set to bypass (agent setting) on prod.`
  With `--default`: `Success: Default approval mode on prod is now bypass (was
  confirm). …`. Setting `bypass` adds a warning line on stderr.
- `-o json` prints `{agent_id, mode, rule}`. `rule` is `override` (the agent's
  setting) or `default` (the instance default). With `--default`, setting
  prints `{mode, source, previous}`, and `--clear` and showing the default
  print `{mode, source}` (`source` is `api` or `builtin`).
- Outside a terminal, or with `-o json` or `-o compact`, `set-approval` never
  prompts: pass the agent id and the mode (or `--clear`). A missing one is an
  error (exit `1`). `set-approval --default` with no mode shows the default
  instead.
- An unknown agent exits `1` and points at `ixora agents list`.
- [`ixora status`](status.md) shows the instance default and each agent's
  mode.

The run record shows what ran under `bypass`: its `metadata.ixora_approval`
is `{"mode": …, "rule": …, "tools": [...]}`, the tools whose confirmation was
removed. A call to one of those tools with no `confirmed` value in the run's
`tools` ran without confirmation.

`run --bypass-confirmations` is different: the server still pauses, and the
CLI approves each pause for that one run.

---

## `delete <agent_id>`

Archive an agent. Only its owner or an admin can archive it. Anyone else gets
`403 not_agent_owner`. `delete` archives agents only: a team or workflow id is
not found, and the CLI points to [`ixora teams delete <id>`](teams.md#delete-team_id)
for a team and to
[`ixora components delete <id>`](components.md#delete-component_id) for a
workflow.

```bash
ixora agents delete order-holds
```

```text
Success: Agent order-holds archived, and its sources, secrets and managed connections removed (restore with `ixora components restore order-holds`, then `ixora agents apply <dir>` with the secrets).
```

An agent with no sources prints only `Success: Agent <id> archived (restore with ...)`.

**`delete` archives; it does not erase.** It calls `DELETE /agents/{id}`, with
the same semantics as [`components delete`](components.md#delete-component_id):

- The agent drops out of `list` and `get`. Its id stays **reserved**.
- For an `ixora/v3` agent, its sources, their secrets, its managed IBM i
  connections and its Toolbox process are removed too.
- Every schedule that targets it is disabled
  (`disabled_reason=target_archived:agent:<id>`) and refuses
  `schedules resume` until the agent is back.

To undo:

1. `ixora components restore <id>` brings back the agent and its versions.
2. `ixora agents apply <dir>` with the secrets recreates its sources.
3. `ixora schedules resume <schedule_id>` re-enables each schedule.

A delete blocked by a live team that still includes the agent exits `1` with
the server's `409`. For a member, only their own teams count, and the `409`
names only teams they can see; another member's private draft never blocks it. `--dry-run` checks the agent exists and prints the plan.
`-o json` prints `{"agent_id": "<id>", "action": "archived"}`.

---

## `skills push <dir>` / `skills list` / `skills get [name]` / `skills delete <name>`

A **platform skill** is a folder that an agent can load by name from its
manifest's `skills:` list. It holds `SKILL.md` (YAML frontmatter `name` and
`description`, then the instructions) plus optional `references/` and
`scripts/` text files. Scripts are stored and readable by the agent, never
executed on the instance.

Each skill lives in a [scope](#scopes). The instance seeds its built-in skills
(`ibmi`, `sysadmin`, …) at boot, as `builtin`. `push` adds to your `personal`
scope; an admin shares a skill with `push --scope instance`. An instance skill
may take a builtin's name: it then wins for everyone who has no personal skill
of that name, so an admin can tailor `ibmi` to their shop.

- **Personal:** only you push; you or an admin delete. Every member can read
  it and use it in a manifest as `owner/name`.
- **Instance:** admins push and delete.
- **Builtin:** read-only.

Top-level [`ixora skills`](../skills.md) is different: it installs the
coding-agent skill bundle into your editor.

| Command | Behavior |
|---|---|
| `push <dir>` | Upload the folder as the next version of the skill. `--scope personal` (the default) or `instance` (admin only). Versions count per scope and name. The CLI sends `SKILL.md`, `references/**`, and `scripts/**`; other files in the folder are not sent. At most 64 files and 1 MiB. Reports `Pushed skill '<name>' version N (<scope>)`; an unchanged folder reports `Unchanged … version N`. The server validates the frontmatter (no YAML anchors or aliases) and refuses content that looks like a secret such as a private key or an API token (naming each file, line, and kind of secret, never the value); each exits `1`. `--dry-run` lists the files without contacting the server. |
| `list` | The latest version of every skill: builtin, instance, and everyone's personal ones. Columns: `NAME`, `VERSION`, `SCOPE`, `OWNER` (the person, for a personal skill), `DESCRIPTION`, `SCRIPTS`, `REFERENCES`. `--scope <scope>` shows one scope; `--owner <user>` one person's personal skills. `-o json` prints the records as served. |
| `get <name>` | One skill, the name resolved for you: `Name`, `Version`, `Versions`, `Scope`, `Owner` (personal only), `Description`, `References`, `Scripts`, `Hash`. `--scope` picks a scope, and `--owner <user>` a person's personal skill. `--version <n>` picks a version. `--files` prints the record with every file's contents, as JSON. |
| `delete <name>` | Delete every version of the skill the name resolves to. `--scope` and `--owner` as for `get`. Refused for another person's personal skill unless you are an admin (`403 not_skill_owner`), while any agent's current version references the skill (the error names the agents), and for built-in skills (`409 skill_builtin`). `--dry-run` prints the scope and owner of the skill it would delete. `-o json` prints `{"skill": "<name>", "action": "deleted"}`. |

A push never moves the agents that pin the skill. It warns which agents still
pin an older version, so you know which manifests to apply again. `-o json`
lists them as `referenced_by`, with the version each one pins.

```bash
ixora agents skills push ./skills/ops-runbook
# Success: Pushed skill 'ops-runbook' version 2 (personal)
# Warning: 1 agent(s) still pin an older version of 'ops-runbook':
# - jobs-monitor (v1)
# Re-apply their manifests to move them to version 2.
ixora agents skills push ./skills/ibmi --scope instance   # admin: the shop's own ibmi
ixora agents skills list
ixora agents skills get ops-runbook --owner devuser2 --files   # devuser2's personal skill
ixora agents skills get ops-runbook --version 1 --files
ixora agents skills delete ops-runbook --owner devuser2         # admin: devuser2's personal skill
```

Reference a skill from a manifest by name, by scope, by pinned version, by
owner, or by local folder:

```yaml
skills:
  - ibmi                               # yours, else the instance's, else the built-in; latest version, pinned at apply
  - {name: ibmi, scope: builtin}       # the built-in, even when an instance or personal ibmi exists
  - {name: ops-runbook, version: 3}    # pinned
  - devuser2/order-rules               # devuser2's personal skill; same as {name: order-rules, owner: devuser2}
  - {path: ./skills/my-skill}          # pushed to your personal scope by apply first (relative to the manifest)
```

A by-name reference pins the latest version when you apply, and stays
there until you apply again. That holds for another member's skill too: their
later pushes reach your agent only when you apply again. `owner` implies
`scope: personal`; `owner` with another scope, or with `path`, is refused.

---

## `toolsets list` / `toolsets get [name]`

Browse the IBM i toolsets an `ibmi` source's `prebuilt` entry names. `list`
puts the reserved `sql`, `discovery` and `cl` toolsets first, because they are
the only way to get the built-in IBM i tools (`get` shows `"source": "builtin"`
for them), and then lists the curated SQL toolsets. **Both commands always print JSON**, whatever
`-o`, `--json`, or the terminal.

```bash
ixora agents toolsets list             # every toolset
ixora agents toolsets get performance  # one toolset's tools, parameters, and SQL
```

`list` returns one object per toolset:

```json
[
  { "name": "daily_health", "title": "Daily Health", "description": "…", "tool_count": 7 }
]
```

`get <name>` returns the toolset's entry: its tools, and each tool's
description, parameters, and SQL `statement`. Read the SQL to choose between a
toolset and a custom tool.

```json
{
  "tools": ["system_status", "active_job_info"],
  "source": "performance.yaml",
  "tool_metadata": {
    "system_status": {
      "description": "First-call system health check…",
      "parameters": [],
      "statement": "SELECT … FROM QSYS2.SYSTEM_STATUS_INFO"
    }
  }
}
```

An unknown name exits `1` with `Error: Toolset '<name>' not found.` and the
`ixora agents toolsets list` hint on stderr.

---

## Examples

### Run in the background, then collect the result

```bash
ixora agents run ibmi-agent 'Audit Db2 table permissions' --background
# → { "run_id": "run-7f3a", "session_id": "sess-91", "status": "PENDING" }

ixora agents runs                       # list background runs
ixora agents runs run-7f3a              # poll one
ixora agents runs run-7f3a --watch      # wait until it finishes, then print the result
```

### Unattended background run

```bash
# --bypass-confirmations is set once, when the run starts
ixora agents run ibmi-agent 'Drop the TEMP_* tables' --background --bypass-confirmations
# → { "run_id": "run-c2d8", ... }

nohup ixora agents runs run-c2d8 --watch > run-c2d8.log 2>&1 &
tail -f run-c2d8.log
```

### Capture ids for follow-up calls

```bash
OUT=$(ixora agents run ibmi-agent 'Summarize QSYSOPR messages' -o json)
RUN_ID=$(echo "$OUT" | jq -r '.run_id')
SESSION_ID=$(echo "$OUT" | jq -r '.session_id')
TRACE_ID=$(ixora traces list --run-id "$RUN_ID" -o json | jq -r '.data[0].trace_id')   # a run id is not a trace id
ixora traces get "$TRACE_ID"
ixora sessions runs "$SESSION_ID"
```

### Approve every paused run

```bash
ixora agents pending --json \
  | jq -r '.data[] | "\(.agent_id) \(.run_id)"' \
  | while read -r agent_id run_id; do
      ixora agents continue "$agent_id" "$run_id" --confirm --stream   # the session id comes from the cache
    done
```

### Branch a script on pause or completion

```bash
ixora agents run ibmi-agent 'Audit job logs' --stream
case $? in
  0) echo "Run completed";;
  4) echo "Run paused. Review with: ixora agents pending"; exit 0;;
  *) echo "Run failed"; exit 1;;
esac
```

---

## See also

- [`connections.md`](connections.md): the stored connections a source can name
- [`explore.md`](explore.md): run a manifest's SQL tool read-only before you apply
- [`chat.md`](chat.md): interactive chat, the richer alternative to `run --stream`
- [`teams.md`](teams.md), [`workflows.md`](workflows.md): the same run commands for teams and workflows
- [`traces.md`](traces.md): inspect a run after it completes
- [`sessions.md`](sessions.md): the conversation context shared across runs
- [`schedules.md`](schedules.md): run an agent on a schedule
