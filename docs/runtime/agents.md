# `ixora agents`

Manage and execute agents on the targeted AgentOS.

```bash
ixora agents list
ixora agents get <agent_id>
ixora agents run <agent_id> '<message>' [--stream | --bypass-confirmations] [--model <provider:model-id>]
ixora agents run <agent_id> '<message>' --background [--bypass-confirmations] [--model <provider:model-id>]
ixora agents runs [<run_id>] [--watch]
ixora agents continue <run_id> [--confirm | --reject [note] | <tool_results>]
ixora agents continue <agent_id> <run_id> [<tool_results>]   # legacy 2-arg form
ixora agents pending [<run_id>]
ixora agents resume <agent_id> <run_id>
ixora agents cancel <agent_id> <run_id>
ixora agents init <dir> [--name <name>]
ixora agents apply <manifest|dir> [--dry-run] [--expect-version <n>]
ixora agents diff <manifest|dir>
ixora agents bind <agent_id> [[<slot>=]<connection> ...]
ixora agents versions <agent_id>
ixora agents rollback <agent_id> <version>
ixora agents set-model <agent_id> [<provider:model-id>] | --clear
ixora agents delete <agent_id> [--dry-run]
ixora agents skills push|list|get|delete …
ixora agents toolsets list
ixora agents toolsets get <name>
```

All subcommands accept the [global flags](../global-options.md) (`--instance`, `--url`, `--json`, `-o`, …).

---

## `list`

List all registered agents.

```bash
ixora agents list
ixora agents list --limit 50 --page 2
ixora agents list --json id,name
```

| Flag | Default | Purpose |
|---|---|---|
| `--limit <n>` | `20` | Results per page |
| `--page <n>` | `1` | Page number |

Output columns: `ID`, `NAME`, `DESCRIPTION`.

---

## `get <agent_id>`

Show one agent: the version that runs, the connection each profile slot runs
on for you, the resolved model, its schedules, and whether a schedule can run
it.

```bash
ixora agents get order-holds
ixora agents get order-holds --json       # the agent payload plus `runtime`
```

```text
order-holds  version 4 (v1.1.0@3f9c2e1)

PROFILE  CONNECTION          USER       SPECIAL AUTHORITIES
inspect  ohinspect@acmeprod  OHINSPECT  (none)
release  ohrelease@acmeprod  OHRELEASE  (none)

NAME         Order Holds
DESCRIPTION  Reports orders stuck on hold and releases credit holds that qualify.
MODEL        anthropic:claude-sonnet-4-6  (instance default)
SCHEDULE     order-holds-daily  0 7 * * 1-5
SCHEDULABLE  yes
```

A slot with no binding runs on your [default connection](connections.md#default-name----clear)
when the agent is built in or you applied it; it shows as `(your default)`,
and the page ends with the `bind` line other users and schedules need:

```text
jobs-monitor  version 1 (main@3f9c2e1)

PROFILE  CONNECTION                       USER     SPECIAL AUTHORITIES
default  devuser@acmedev (your default)  DEVUSER  *ALLOBJ *JOBCTL

NAME         Jobs Monitor
MODEL        anthropic:claude-sonnet-4-6  (instance default)
SCHEDULE     (none)
SCHEDULABLE  no

For other users and schedules: ixora agents bind jobs-monitor <connection>
```

The first line names the version and its git source, `<tag or branch>@<commit>`
(see [`apply`](#init--apply--diff--the-agent-definition)); a built-in agent shows
`code-defined`, and an agent built in Studio `version <n> (built in Studio)`. `MODEL` is the resolved model and the rule that picked it:
`override` ([`set-model`](#set-model-agent_id-model----clear)), `manifest
preference`, or `instance default`. A slot that runs on nothing for you shows
`(unbound)`, and the page ends with `Not runnable` and the
[`bind`](#bind-agent_id-slotconnection) command that makes the agent runnable.
A paused schedule is marked `(paused)`. `SCHEDULABLE` is `yes` only when every
slot is bound: a scheduled run never uses a default connection.

The JSON form is everything `GET /agents/{id}` returns (tools, model config,
knowledge, …) plus `runtime` — the `GET /agents/{id}/runtime` payload
(`source`, `version`, `source_ref`, `source_commit`, `dirty`,
`profiles`, `unbound`, `runnable`, `schedulable`, `model`, `schedules`). Each
`profiles` row carries `connection` (the binding) and `effective`: the
connection the slot runs on for you and `via` (`binding` or `default`), or
`null`.

---

## `run <agent_id> '<message>'`

Execute an agent against a message. The message is **one positional argument** — quote it, in single quotes: inside them the shell changes nothing. Write an apostrophe inside the message as `'\''`, or rephrase.

```bash
ixora agents run sql-agent 'list the 10 largest tables in QSYS2'
ixora agents run sql-agent '...' --stream
ixora agents run sql-agent '...' --session-id chat_abc --user-id alice
ixora agents run sql-agent '...' -o compact
ixora agents run sql-agent '...' --background                    # fire-and-forget
ixora agents run sql-agent '...' --background --bypass-confirmations
ixora agents run sql-agent '...' --model anthropic:claude-opus-4-6   # this run only
```

| Flag | Effect |
|---|---|
| `--stream` | Stream the response via SSE (real-time tokens, tool calls, etc.). In a TTY, pauses for tool approval are handled **inline** by default — a select prompt (approve / reject / show details / quit) continues the same stream, no separate `agents continue` invocation. Outside a TTY the run is left paused for out-of-band resume. |
| `--background` | Dispatch the run server-side and return immediately with `{run_id, session_id, status}`. Fire-and-forget — poll it later with [`agents runs`](#runs-run_id). Requires a database on the agent. Mutually exclusive with `--stream`. |
| `--bypass-confirmations` | Auto-approve any tool call that requires confirmation (opts out of the inline prompt), so the run never stalls. On a foreground run the CLI drives it to completion inline; on a `--background` run the intent is recorded and honored by `agents runs --watch`. |
| `--session-id <id>` | Continue an existing session (preserves conversation state) |
| `--user-id <id>` | Tag the run with a user identifier |
| `--model <provider:model-id>` | Run once with this model from the instance catalog (`ixora models list`). The agent's default model does not change. A model outside the catalog is refused with `model_not_in_catalog` |

> For a full interactive experience — a persistent conversation with streaming, tool rendering, per-tool confirmations, and session threading — use [`ixora chat`](chat.md) instead of `run --stream`.

### Output

- Without `--stream`: prints the final response. Uses the table/JSON/compact format selected via [`-o` / `--json`](../output-formats.md).
- With `--stream`: emits events as they arrive. The final summary respects `-o`.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Run completed (or completed after interactive resume). |
| `2` | Stream emitted a `RunError` event. |
| `4` | Run paused awaiting tool confirmation. The cache at `~/.ixora/agentos-paused-runs/<run_id>.json` has the pending tool calls. Scripts can branch on this without parsing JSON. |

### When the agent pauses for approval

Some tool calls require human approval. When the agent pauses, the run state is cached locally for 24h and the CLI prints the next-step commands on stderr (so they don't pollute `-o json` / `-o compact` output on stdout):

```text
[Run Paused -- Tool requires confirmation]

  Tool:  validate_and_run_sql
  Args:  {"statement":"SELECT * FROM QSYS2.USER_INFO …"}
  ID:    toolu_01KL...

To confirm: ixora agents continue 5046ca44-... --confirm --stream
To reject:  ixora agents continue 5046ca44-... --reject  --stream
```

Two ways to drive the resume:

```bash
# A. Inline prompt (recommended for human use) — the default when --stream runs in a TTY
ixora agents run sql-agent 'drop temp tables' --stream
# → on pause, the CLI shows a select prompt:
#   > Approve all
#     Reject all
#     Show details
#     Quit (cache preserved)
# Approving in-loop continues the same stream and re-prompts on every re-pause.

# B. Out-of-band (works after the fact, in scripts, after the original shell exited)
ixora agents pending                           # list paused runs
ixora agents continue <run_id> --confirm --stream
ixora agents continue <run_id> --reject "be more selective"
```

See `continue` and `pending` below.

---

## `runs [<run_id>]`

List background runs, or poll/watch one. A background run is one started with
`agents run … --background`: it executes server-side and is tracked locally at
`~/.ixora/agentos-background-runs/<run_id>.json` (7-day TTL) so every follow-up
command takes just the `run_id`.

```bash
ixora agents runs                       # list this machine's background runs
ixora agents runs <run_id>              # poll one run's status + result
ixora agents runs <run_id> --watch      # poll until the run reaches a terminal status
```

| Flag | Effect |
|---|---|
| `--watch` | Poll every few seconds until the run finishes (or pauses). If the run was created with `--bypass-confirmations`, `--watch` auto-approves each pause and drives it to completion. |
| `--status <status>` | List mode only — filter by status. |
| `--interval <seconds>` | `--watch` poll interval (default `3`). |
| `--session-id <id>` | Session ID override (when the cached run has none). |

List output columns: `RUN ID`, `RESOURCE`, `STATUS`, `AGE`, `PROMPT`. The list
reads the local cache only — run a poll for fresh server status.

### Exit codes (poll / `--watch`)

| Code | Status | Meaning |
|---|---|---|
| `0` | `COMPLETED` / `RUNNING` / `PENDING` | Run is healthy — a plain poll of an in-progress run is not an error. |
| `2` | `ERROR` / `FAILED` | The run failed. |
| `1` | `CANCELLED` | The run was cancelled. |
| `4` | `PAUSED` | The run is awaiting tool confirmation. |

### Driving a paused background run

A fire-and-forget run that pauses for a tool confirmation cannot self-resume —
nothing is connected to it. `agents runs --watch` is the driver.

Whether `--watch` auto-approves depends on how the run was **started**:
`--bypass-confirmations` is a creation-time flag on `run`; `--watch` honors it
but cannot set it.

```bash
# Run created WITH --bypass-confirmations → --watch auto-approves every pause
ixora agents run <agent_id> '<task>' --background --bypass-confirmations
ixora agents runs <run_id> --watch

# Background the watcher with the shell — the CLI does not fork one for you
nohup ixora agents runs <run_id> --watch > <run_id>.log 2>&1 &
```

If the run was created **without** `--bypass-confirmations`, `--watch` stops at
the first pause (exit 4); a plain poll records the pending tools to the
paused-run cache so you can resolve them per-tool with
`agents continue <run_id> --confirm`.

---

## `continue [<agent_id>] <run_id> [tool_results]`

Resume a paused or interrupted run. Both positional shapes work:

```bash
# Cache form — agent_id read from the paused-run cache
ixora agents continue <run_id> --confirm
ixora agents continue <run_id> --reject "use a soft delete instead"

# Legacy 2-positional form — agent_id supplied explicitly
ixora agents continue <agent_id> <run_id> --confirm

# Raw tool_results JSON (no cache needed)
ixora agents continue <run_id> '{"tool_call_id":"…","output":"ok"}'
ixora agents continue <agent_id> <run_id> '{"tool_call_id":"…","output":"ok"}'
```

The CLI disambiguates by argument count and JSON-shape: if the second positional starts with `{`, `[`, or `"` it is treated as `tool_results`; otherwise it is treated as `<run_id>`.

| Flag | Effect |
|---|---|
| `--confirm` | Auto-build the confirm payload from the local paused-run cache. |
| `--reject [note]` | Auto-build a reject payload from the cache. The note (optional) becomes `confirmation_note`. |
| `--stream` | Stream the resumed response. In a TTY, if the run **re-pauses** it prompts inline for approve/reject again and loops until the run completes or the user quits (cache preserved); outside a TTY it is left paused. |
| `--session-id <id>` | Override the session (defaults to the cached session ID). |
| `--user-id <id>` | Tag the run with a user identifier. |

### The local cache

Paused runs are written to `~/.ixora/agentos-paused-runs/<run_id>.json`, with a 24-hour TTL. `--confirm` / `--reject` read this cache. The cache record carries:

- `agent_id` — looked up when the cache form (single positional) is used.
- `session_id` — forwarded to AgentOS so consecutive `--confirm` calls don't 400 with `"session_id is required to continue a run"`. **The cache is merged on every re-pause** so a `RunStarted` event without `session_id` doesn't clobber the original.
- `prompt` — the message that started the run, surfaced by `agents pending` for re-run hints.

If the cache is missing:

```
$ ixora agents continue run_abc --confirm
Error: No cached paused state for run run_abc.
       The cache may have expired (>24h) or this run was never paused.
       Pass agent_id explicitly: ixora agents continue <agent_id> run_abc
```

In that case, pass tool results JSON explicitly with the legacy 2- or 3-positional form.

When `continue` resolves the pause without re-pausing, the cache entry is deleted. Re-paused runs keep their entry (the 24h TTL will clean it up).

---

## `pending [<run_id>]`

List or inspect runs that are paused awaiting tool confirmation. Reads the local paused-run cache — no network call.

```bash
# List all paused runs
ixora agents pending

  RUN ID                                 AGENT                            AGE   TOOLS  TOOL NAMES
  5046ca44-ffc0-4468-8d92-db215001cbfe   ibmi-security-agent--default     2m    2      validate_and_run_sql, validate_and_run_sql

  Approve: ixora agents continue <RUN ID> --confirm --stream
  Reject:  ixora agents continue <RUN ID> --reject  --stream

# Inspect one paused run (pretty-print pending tool calls + original prompt)
ixora agents pending 5046ca44-ffc0-4468-8d92-db215001cbfe

# Same, JSON form
ixora agents pending 5046ca44-ffc0-4468-8d92-db215001cbfe --json
```

The cache is local to your machine — `pending` only shows runs that *this* CLI saw pause. Stale entries (>24h) are pruned automatically before listing.

---

## `resume <agent_id> <run_id>`

Reconnect to an in-flight run's SSE stream after a dropped connection. The server replays any events you missed.

```bash
ixora agents resume sql-agent run_abc
ixora agents resume sql-agent run_abc --last-event-index 42
ixora agents resume sql-agent run_abc --session-id chat_session
```

| Flag | Effect |
|---|---|
| `--last-event-index <n>` | 0-based index of the last SSE event you received. Omit to replay from the start. |
| `--session-id <id>` | Required for the database fallback when the run is no longer in the in-memory buffer. |

The buffered window is bounded by the server — if the run is older than the buffer, `--session-id` lets the CLI fall back to replaying events from the database.

---

## `cancel <agent_id> <run_id>`

Cancel an in-progress run.

```bash
ixora agents cancel sql-agent run_abc
✓ Cancelled run run_abc for agent sql-agent
```

Cancellation is a request — the server stops emitting new events and marks the run cancelled. Tool calls already in-flight may still complete.

---

## Examples

### Run an agent in the background, then collect the result

```bash
ixora agents run sql-agent 'audit DB2 table permissions' --background
# → { "run_id": "run-7f3a", "session_id": "sess-91", "status": "PENDING" }

ixora agents runs                       # list background runs
ixora agents runs run-7f3a              # poll one
ixora agents runs run-7f3a --watch      # block until terminal, then print the result
```

### Unattended background run (auto-approve tool confirmations)

```bash
# --bypass-confirmations is set once, at run creation
ixora agents run sql-agent 'drop the temp_* tables' --background --bypass-confirmations
# → { "run_id": "run-c2d8", ... }

# Background the watcher with the shell; it auto-confirms every pause
# because the run was created with --bypass-confirmations:
nohup ixora agents runs run-c2d8 --watch > run-c2d8.log 2>&1 &
tail -f run-c2d8.log
```

### Capture a run ID for follow-up calls

```bash
RUN_ID=$(ixora agents run sql-agent '...' --json | jq -r '.run_id')
TRACE_ID=$(ixora traces list --run-id "$RUN_ID" -o json | jq -r '.data[0].trace_id')   # a run id is not a trace id
ixora traces get "$TRACE_ID"
ixora sessions runs "$SESSION_ID"
```

### Approve every pending paused run

```bash
ixora agents pending --json \
  | jq -r '.data[].run_id' \
  | while read run_id; do
      ixora agents continue "$run_id" --confirm --stream
    done
```

### Branch a script on pause vs completion

```bash
ixora agents run sql-agent 'audit job logs' --stream
case $? in
  0) echo "Run completed";;
  4) echo "Run paused — review with: ixora agents pending"; exit 0;;
  *) echo "Run failed"; exit 1;;
esac
```

### Cancel a runaway agent

```bash
ixora traces list --status running --json run_id \
  | jq -r '.[].run_id' \
  | while read id; do
      ixora agents cancel sql-agent "$id"
    done
```

---

## `init` / `apply` / `diff` — the agent definition

An agent is a **manifest**: one YAML file, or a folder whose `agent.yaml`
references other files. `apply` sends it to the instance, which validates it,
stores a new **version** when the definition changed, and reports what
changed. A manifest never holds a host, a user profile, a credential, a
schedule, or a model binding — those are **wiring** on the instance
([`bind`](#bind-agent_id-slotconnection),
[`set-model`](#set-model-agent_id-model----clear),
[`schedules`](schedules.md)), and they survive every `apply`.

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/ibmi-agi/ixora/main/docs/schemas/agent-manifest.v2.schema.json
kind: Agent                          # required
id: order-holds                      # required
name: Order Holds                    # required
description: Reports orders stuck on hold and releases credit holds that qualify.
instructions: { file: instructions.md }   # or an inline string
model: anthropic:claude-sonnet-4-6   # a preference, used only if the instance catalog has it
profiles:                            # slots to bind; none means one slot, "default"
  inspect:
    description: Read orders, customers, and hold history in ORDLIB
    requires:                        # guidance: reported and checked, never enforced
      objects:
        - { object: ORDLIB/ORDHDR, type: "*FILE", authority: "*USE" }
  release:
    description: Release a credit hold through ORDLIB.RELEASE_HOLD
    requires:
      sql_privileges:
        - { privilege: EXECUTE, on: PROCEDURE ORDLIB.RELEASE_HOLD }
tools:
  ibmi_files: [tools/holds.yaml, tools/release.yaml]
  # profile: inspect                 # slot for toolsets and tools without `profile:`
  # toolsets: [daily_health]         # ixora agents toolsets list
  # ibmi: { <name>: <tool> }         # inline tools
skills: [ibmi]                       # a name, {name, version}, or {path: skills/mine}
# knowledge: "User Documents"        # ixora knowledge bases
# learning: true
# options: { num_history_runs: 3 }   # raw agno Agent fields, agno's names
```

Manifest keys: `apiVersion` (optional, `ixora/v2`), `kind`, `id`, `name`,
`description`, `instructions`, `model`, `profiles`, `tools`, `skills`,
`knowledge`, `learning`, `options`, `metadata`. An unknown key — under `tools`
or in a skills entry too — is rejected before anything is pushed or sent:

```text
Error: Unknown field(s) in manifest: stage. Valid keys: apiVersion, kind, id, name, description, instructions, model, profiles, tools, skills, knowledge, learning, options, metadata.
```

The instance checks the rest (profiles, tool definitions, slot rules) and
answers a precise path on error. The JSON Schema is served by any instance at
`GET /manifests/schema`; the `$schema` header line gives editors completion.

| Verb | Behavior |
|---|---|
| `init <dir>` | Create the folder `<dir>` with a starter `agent.yaml`, `instructions.md` (leading with *prefer the named SQL tools*), and `tools/system.yaml` (one working read-only tool, `system_status`). The folder name is the agent id, so it must already be one (`order-holds`, not `Order_Holds`); `--name` sets the display name (default: the id's words, capitalized). An existing file stops it before anything is written. No server call. |
| `apply <manifest\|dir>` | Send the bundle to `POST /manifests:apply`. The instance writes a new **published** version only when the definition changed, and reports `unchanged` otherwise. `--expect-version <n>` stops with exit 1 if the current version is not `n` (another apply landed first). |
| `diff <manifest\|dir>` | Send the same bundle to `POST /manifests:diff`: what `apply` would change, written nowhere. `apply --dry-run` does the same. |

**The bundle.** A directory means its `agent.yaml`. The CLI sends the manifest
plus the files it references — `instructions: {file}` and `tools.ibmi_files` —
keyed by their path relative to the manifest; no other file in the folder is
sent. A reference must stay inside the manifest's folder (no `..`, no absolute
path). With the bundle goes its git source: the tag at `HEAD` (else the
branch), the short commit, and whether any bundle file differs from that
commit (`dirty`). The instance records them with the version, and every
command names the version by them: `<tag or branch>@<commit>`.

**Skills.** Each `skills: [{path: …}]` folder is pushed to the skill store
first (as [`skills push`](#skills-push-dir--skills-list--skills-get-name--skills-delete-name)
does) and sent as `{name, version}`. `diff` never pushes: it compares by name
against the version already in the store, and says so on stderr.

**The report.** Each change is classified `content` (instructions, a
statement's text, skills, knowledge, options), `surface` (a tool added,
removed, or moved to another slot; parameters; toolsets), or `authority`
(profiles or `requires` changed). The instance checks each slot's user
profile against `requires` — the bound connection's, or for an unbound slot
your default connection's — and prints each grant that is missing: a warning,
never a block. The first line names the instance the command changed.

Unbound slots run on your [default connection](connections.md#default-name----clear)
when you run the agent: you applied it. Other users and schedules need
bindings, so the report prints the `bind` line for them:

```text
$ ixora agents apply ./order-holds
Applied order-holds version 1 (main@3f9c2e1) on local
  runs as you  inspect, release → your default devuser@acmedev
  for other users and schedules: ixora agents bind order-holds inspect=<connection> release=<connection>
```

Without a default connection, the unbound slots keep the agent from running
(`run` refuses it) until you bind them or set a default:

```text
$ ixora agents apply ./order-holds
Applied order-holds version 4 (v1.1.0@3f9c2e1) on prod
  authority  + ORDLIB/ORDDTL *USE for inspect
  ohinspect@acmeprod lacks ORDLIB/ORDDTL *USE. Run:
    GRTOBJAUT OBJ(ORDLIB/ORDDTL) OBJTYPE(*FILE) USER(OHINSPECT) AUT(*USE)
Not runnable: 1 profile unbound
  ixora agents bind order-holds release=<connection>
  or set your default: ixora connections default <name>

$ ixora agents diff ./order-holds
order-holds on prod: version 4 (v1.1.0@3f9c2e1) → main@9a1b2c3, dirty
  content    instructions.md ~2 lines
```

The source is named `<tag or branch>@<commit>` (`main@3f9c2e1`,
`v1.1.0@3f9c2e1`), or a bare commit when `HEAD` is detached, with `, dirty`
when bundle files have uncommitted changes; `diff` names a folder outside git
`files outside git`. An unchanged apply names the version that stays current:
`order-holds unchanged at version 4 (v1.1.0@3f9c2e1) on prod`.

Besides the changes, the report prints the instance's static checks of each
tool's SQL (`warning` or `note` lines): unqualified names always, and, for a
slot that declares `requires`, the objects and IBM service authorities its
tools use that it does not declare. A slot without `requires` gets at most one
note pointing at `suggested_requires`. When the findings were checked through a
profile with `*ALLOBJ`, a note says they prove nothing about least privilege.
Instance warnings (a model preference missing from the catalog) go to stderr.
With `-o json` both verbs print the instance's response:
`{agent_id, action, version, previous_version, source, previous_source,
changes, warnings, unbound, bind_command, default_connection, defaulted,
findings, checks, suggested_requires, references}`. `source` and
`previous_source` are `{ref, commit, dirty}`; `default_connection` is yours,
and `defaulted` lists the unbound slots it runs. `suggested_requires` maps each
checked slot to what its tools use, in `requires` form (CL system names for
files and libraries, `EXECUTE` on routines, what the IBM services they call
need); `references` lists each object a tool names, with `{tool, slot, object,
type, usage, requires, note}`. `diff` returns both even when the definition is
unchanged; `apply` returns them when it writes. A manifest the instance
refuses, or an `--expect-version` another apply overtook, prints the
instance's reason and exits 1.

An agent applied from a manifest is **read-only** on the instance: the
instance refuses edits to its definition through [`components`](components.md)
or the UI (409). Change the manifest and `apply`; rolling back and deleting
stay allowed.

### IBM i tools and profile slots

Tools are SQL and CL templates: inline under `tools.ibmi` (keyed by tool name)
or in the tool YAML files listed in `tools.ibmi_files` (each a `tools:`
mapping). Tool files carry no host or credentials — no `sources:` block, no
`source:` key. Each tool names the slot it runs under with `profile:`. An agent
with no `profiles:` has one implicit slot, `default`, and its tools need no
`profile:`; with several slots, a tool without `profile:` uses
`tools.profile`. Every `profile:` must name a declared slot.

### Knowledge base

Bind the agent to a knowledge base by its **display name** with the
`knowledge` key — `knowledge: "User Documents"`, not the registry slug.
Discover names with [`ixora knowledge bases`](knowledge.md#bases); an unknown
name is rejected by the instance with the list of available bases.

---

## `bind <agent_id> [<slot>=]<connection>...`

Fill an agent's profile slots with [connections](connections.md) — the IBM i
sign-ons stored on the instance. Bindings are wiring: they persist across
every `apply` and reference the connection by id, so renaming a connection
does not break them. Nothing binds automatically. You bind only connections
you own, and only agents you own: an admin binds any agent, including the
built-in ones (`403 not_agent_owner` otherwise).

A binding holds for **every** user of the agent and for its schedules. Working
alone you need none: an unbound slot runs on your
[default connection](connections.md#default-name----clear) when you run a
built-in agent or one you applied. Bind when other users run the agent, when a
slot must run under a specific (service) profile, and before
[scheduling](schedules.md) the agent. Another user's agent runs for you on the
binding its owner or an admin set.

```bash
ixora agents bind order-holds inspect=ohinspect@acmeprod release=ohrelease@acmeprod
ixora agents bind jobs-monitor devuser@acmedev     # a single-slot agent takes the connection alone
ixora agents bind order-holds release=ohrelease@acmeprod   # move one slot; the others stay
ixora agents bind order-holds                   # in a terminal: prompt per slot
```

With no arguments in a terminal, `bind` prompts for each slot (with its
description) and lists your connections with their system, user, and special
authorities; the current binding is the default. Outside a terminal, pass the
bindings.

The output names the instance, lists every slot with the connection it runs
on for you (as [`get`](#get-agent_id) does), and, as `apply` does, each
authority the bound user profile lacks with the grant to run:

```text
Bound order-holds on prod
PROFILE  CONNECTION          USER       SPECIAL AUTHORITIES
inspect  ohinspect@acmeprod  OHINSPECT  (none)
release  ohrelease@acmeprod  OHRELEASE  (none)
```

After the findings, a `note` line says when a slot's findings were checked as a
profile with `*ALLOBJ`: every object check passes then, so they prove nothing
about least privilege.

When the instance refuses a binding (an unknown slot, a connection that does
not exist or is not yours, an agent with no IBM i profile slots), its reason
is printed as is and the exit code is 1. `-o json` prints `{bindings, findings,
notes}`.

---

## `versions <agent_id>` / `rollback <agent_id> <version>`

```bash
ixora agents versions order-holds
ixora agents rollback order-holds 3
```

`versions` lists each version with the columns `VERSION`, `STAGE`, `SOURCE`
(`<tag or branch>@<commit>`, with `, dirty` when applied with uncommitted
changes), `CREATED`, and `CURRENT` (`*` for the one that runs). `-o json`
prints the rows as the instance returns them: `{version, stage, ref, commit,
dirty, created_at, current}`.

`rollback` makes an earlier version current (`Agent 'order-holds' now runs
version 3 (v1.0.0@9a1b2c3) on prod.`); it writes no new version, and
bindings, the model override, and schedules stay as they are. Your default
connection runs the version's unbound slots only if you applied that version.
An unknown version exits 1 and points at `versions`. Like every command that
changes the instance, `rollback` and `set-model` name it in their output
(`… on <instance>`).

---

## `set-model <agent_id> [<model>] | --clear`

Set an agent's default model: an **override**, wiring on the instance that
persists across `apply` and restarts. The instance resolves an agent's model as:
the override, else the manifest's `model` if the instance catalog has it, else
the instance default. [`get`](#get-agent_id) shows the model and the rule that
picked it. To use another model for one run only, pass
[`run --model`](#run-agent_id-message).

Only the agent's owner, the caller who first applied it, or an admin may change
it; anyone else gets `403 not_agent_owner`. A built-in agent has no owner, so
its default model is admin-only.

```bash
ixora agents set-model order-holds anthropic:claude-opus-4-6
ixora agents set-model order-holds             # interactive picker over GET /models
ixora agents set-model order-holds --clear     # back to the manifest preference or instance default
```

| Argument / flag | Purpose |
|---|---|
| `<agent_id>` | Agent to retarget — applied from a manifest or built in (an agent built in Studio carries its model in its definition and is refused) |
| `[model]` | `provider:model-id` from the instance catalog (`ixora models list`); omitted in a TTY → picker |
| `--clear` | Remove the override (sends `{"model": null}`) |

With `-o json` the result is `{agent_id, model, rule}` (`rule` is `override`,
`manifest`, or `default`). Persist stack-wide defaults with
[`ixora stack models set`](../stack/models.md).

---

## `delete <agent_id>`

```bash
ixora agents delete order-holds
# Success: Agent order-holds archived (restore with `ixora components restore order-holds`).
```

**`delete` archives, it does not erase.** `DELETE /agents/{id}` has the same
agno 3.0 semantics as `components delete`: the agent drops out of `agents
list`/`get`, its id stays **reserved**, its profile bindings are removed, and
every schedule targeting the agent is disabled
(`disabled_reason=target_archived:agent:<id>`) and refuses `schedules resume`
until the agent is back. Undo with `ixora components restore <id>` (see
[`components`](components.md)), which brings back the agent and its versions;
bind it again, then `ixora schedules resume <id>` each schedule. A delete
blocked by a live team that still pins the agent exits 1 with the server's
`409`. `--dry-run` checks the agent exists and prints the plan.

With `-o json` the result is `{"agent_id": "<id>", "action": "archived"}`.

## `skills push <dir>` / `skills list` / `skills get <name>` / `skills delete <name>`

**Platform skills** are Agent-Skills-style folders — `SKILL.md` (YAML
frontmatter `name` / `description` + the instructions body) plus optional
`references/` and `scripts/` text files — uploaded to the stack's `/skills`
store so agents can use them by name from a manifest's `skills:` list. The
stack seeds its own builtin skills (`ibmi`, `sysadmin`, …) with reserved names.
Scripts are stored and readable by the agent, never executed on the stack.

(Top-level `ixora skills` is different: it installs the *coding-agent* skill
bundle into your local editor agent.)

| Verb | Behavior |
|---|---|
| `push <dir>` | Upload the folder as the next version of the skill (versions are per name and owner). **Idempotent by content**: an unchanged folder reports `Unchanged … version N`. The server validates the frontmatter (400 with the reasons) and refuses a builtin name (409). A push never moves the agents that pin the skill: it warns which agents are still on an older version so you know what to re-apply (`-o json` carries them as `referenced_by`, with the version each one pins). |
| `list` | Latest visible version of every skill; `OWNER` is `builtin`, `shared`, or the owner id. |
| `get <name>` | One skill (latest, or `--version N`) with its version list; `--files` prints the contents as JSON. |
| `delete <name>` | Delete every version you own. Refused while an agent's current config references the skill (the error names the agents), and for builtin skills. |

```bash
ixora agents skills push ./skills/ops-runbook
# Success: Pushed skill 'ops-runbook' version 1
#   …edit SKILL.md, push again:
# Success: Pushed skill 'ops-runbook' version 2
# Warning: 1 agent(s) still pin an older version of 'ops-runbook':
# - jobs-monitor (v1)
# Re-apply their manifests to move them to version 2.
ixora agents skills list
ixora agents skills get ops-runbook --version 1 --files
ixora agents skills delete ops-runbook
```

Reference a skill from a manifest by name (latest visible version, pinned when
the agent is applied), pin a version, or point at a local folder — `apply`
pushes it first and sends the entry as `{name, version}`:

```yaml
skills:
  - ibmi                               # builtin
  - {name: ops-runbook, version: 3}    # pinned
  - {path: ./skills/my-skill}          # pushed first (relative to the manifest)
```

`apply` reports each push on stderr (`Success: Pushed skill 'my-skill'
version 2`); `diff` never pushes (see [the bundle](#init--apply--diff--the-agent-definition)).

## `toolsets list` / `toolsets get <name>`

Browse the curated IBM i toolset catalog — the names you list under
`tools.toolsets` in a manifest. **Both commands always
emit raw JSON**, regardless of `-o`/`--json`/TTY.

```bash
ixora agents toolsets list             # catalog of every toolset
ixora agents toolsets get performance  # one toolset's tools, parameters, and SQL
```

`list` returns one object per toolset:

```json
[
  { "name": "daily_health", "title": "Daily Health", "description": "…", "tool_count": 7 }
]
```

`get <name>` returns the toolset's raw entry — its tools, and each tool's
description, parameters, and SQL `statement`, so you can decide between a
toolset and a custom tool on the SQL itself:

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

An unknown name exits 1 with `Error: Toolset '<name>' not found. Run \`ixora
agents toolsets list\` …` on stderr.

---

## See also

- [`connections.md`](connections.md) — the stored IBM i sign-ons `bind` fills profile slots with
- [`chat.md`](chat.md) — interactive chat TUI (the richer alternative to `run --stream`)
- [`teams.md`](teams.md), [`workflows.md`](workflows.md) — the same pattern for teams and workflows
- [`traces.md`](traces.md) — inspect a run after it completes
- [`sessions.md`](sessions.md) — manage the conversation context shared across runs
- [`approvals.md`](approvals.md) — the broader approval workflow (beyond inline pauses)
