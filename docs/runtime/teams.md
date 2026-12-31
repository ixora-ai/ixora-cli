# `ixora teams`

A team is a group of agents led by a coordinating model. `ixora teams` defines teams of applied agents from a team manifest, lists teams, runs them, and manages their runs. The instance ships one team of its own, Ixora Assistant (`superagent`). Other teams are applied from team manifests or stored as raw [components](components.md); `teams apply` and `teams delete` work only on stored teams.

```bash
ixora teams apply <manifest|dir> [--dry-run] [--expect-version <n>]
ixora teams diff <manifest|dir>
ixora teams create <team_id> --member <agent_id> … [--name <name>] [--description <text>] [--instructions <text>] [--model <provider:model-id>] [--mode coordinate|route|broadcast]
ixora teams delete <team_id> [--dry-run]
ixora teams list
ixora teams get [team_id]
ixora teams set-model [team_id [provider:model-id]] [--member <member_id>]
ixora teams run <team_id> '<message>' [--stream | --background] [--bypass-confirmations]
ixora teams runs [run_id] [--watch]
ixora teams continue <team_id> <run_id> --session-id <session_id> [--confirm | --reject ['<note>'] | --requirements <json>] ['<message>']
ixora teams resume <team_id> <run_id>
ixora teams cancel <team_id> <run_id>
ixora teams compact <team_id> <session_id>
```

Team runs work like [agent runs](agents.md). This page covers what differs. Examples use `ibmi-team`, the IBM i team that the Ixora repository keeps as an example manifest (see [The IBM i team](#the-ibm-i-team)). List the teams on your instance with `ixora teams list`.

---

## Connections in a team run

Each member of a team runs on its own sources: its tool calls, of any source type, use the connections the member's manifest was applied with, whoever runs the team. A stored team's leader has no tools, so every database call is a member's call. A team run takes no connection override (`400 override_not_supported`), and a scheduled team run uses the same connections.

For connections, see [`connections`](connections.md). For scheduled runs, see [`schedules`](schedules.md#connections).

---

## Team manifests

A team manifest is a Markdown file, `team.md`. Its YAML front matter (`apiVersion: ixora/v3`, `kind: Team`) names agents already applied from `ixora/v3` manifests, and its body is the instructions of the team's leader. The leader has no tools of its own, so it only delegates: each member runs on its own sources and connections and pauses for approval as it does when you run it alone. A folder argument stands for the `team.md` or `team.yaml` inside it.

```markdown
---
apiVersion: ixora/v3
kind: Team
id: shop-team
name: Shop Team
description: Answers questions that span the sales database and the support database.
model: anthropic:claude-sonnet-4-6        # used while the instance catalog holds it; otherwise the instance default runs
mode: coordinate                          # coordinate (default), route or broadcast
members:                                  # ids of applied ixora/v3 agents
  - sales-analyst
  - support-desk
---

Send questions about customers and orders to the Sales Analyst, and questions
about tickets to the Support Desk. When a question needs both, ask each one and
combine the answers.
```

`instructions` in the front matter works as it does [in an agent](agents.md#the-manifest): it is added after the body. A `team.yaml` with the same keys and the instructions under `instructions` works too.

The instance validates the manifest and refuses any key it does not know, such as `sources` or `tools`. A member must be an agent applied from an `ixora/v3` manifest that you may see. A code-defined agent, an agent built in Studio, and another team are refused. The instance's schema for editors is `docs/schemas/team-manifest.v3.schema.json` in the Ixora repository.

Every apply pins each member at its current version, and the team runs those versions until it is applied again. When a member is applied again later, the team keeps running the version it pinned. If the member's new version changed its sources or tools of any kind (IBM i tools, Toolbox tools, toolkits or file systems), runs of the team are refused with `409 sources_changed` instead. Applying the same team file again pins the members' current versions and fixes both.

### `apply <manifest|dir>`

```bash
ixora teams apply ./shop-team
ixora teams apply ./shop-team --dry-run
ixora teams apply ./shop-team --expect-version 3
```

```text
Applied shop-team version 1 (main@4a814ca) on local
  member     sales-analyst  Sales Analyst  pinned at version 2
  member     support-desk   Support Desk   pinned at version 2
Run it: ixora teams run shop-team '<message>'
```

The first line says what the apply did:

| Line | When |
|---|---|
| `Applied <team> version <n>` | The team is new, or its definition changed. Content changes (name, description, instructions, model) and surface changes (mode, members) are listed under it. |
| `Re-pinned <team> version <n>` | The definition is the same and a member has a newer version. The member line shows the move, such as `pinned at version 2 → 4`. |
| `<team> unchanged at version <n>` | The definition is the same and every pin is current. Nothing is written. |

- `--dry-run` shows what apply would do and writes nothing, the same as `teams diff`.
- `--expect-version <n>` stops with `409 version_conflict` when the team's current version is not `n`.
- The version records where the file came from in git, as `agents apply` does.
- A warning, such as a model the instance catalog does not hold, prints on stderr.
- When an admin applies or diffs a change to a team that someone else owns, the instance adds a warning that names the owner: `Owned by alice, not you: this apply changes their team and the owner stays alice.` An apply never changes a team's owner.
- `-o json` prints the instance's answer: `team_id`, `action` (`created`, `updated`, `repinned` or `unchanged`), `version`, `previous_version`, `source`, `previous_source`, `changes`, `warnings`, `owner` (the team's owner, or you on a create), and `members[]` with `agent_id`, `name`, `pinned_version`, `previous_pinned_version`, `current_version` and `state`.

Anyone who may apply an agent may apply a team, if they may also run each member (`agents:<id>:run`), because the team's runs need that scope too. The first apply makes you the team's owner, and afterwards only the owner or an admin may apply to it or delete it.

### `diff <manifest|dir>`

```bash
ixora teams diff ./shop-team
```

```text
shop-team on local: new team → main@4a814ca
  member     sales-analyst  Sales Analyst  would pin version 2
  member     support-desk   Support Desk   would pin version 2
```

`diff` writes nothing. A member whose pin would move shows `would pin version 2 → 4`.

### `create <team_id> --member <agent_id> …`

`create` defines a new team from flags, with no file. It builds the same manifest that `apply` sends and asks the instance to create the team only if it does not exist yet, so `create` never changes a team, even one that someone else created a moment earlier.

```bash
ixora teams create ops-team --member sales-analyst --member support-desk \
  --instructions 'Send each question to the member whose database holds the answer.'
```

- `--member <agent_id>` is required and repeatable.
- `--name` defaults to a name built from the id, such as `Ops Team` for `ops-team`.
- `--description`, `--instructions`, `--model` and `--mode` set the manifest fields of the same name.
- `--dry-run` prints the diff and writes nothing.
- A team that already exists is refused, with or without `--dry-run`: ``Team '<team>' exists at version <n>. `teams create` only creates a team: change it by applying its manifest with `ixora teams apply <manifest>`.`` The command exits `1`. To change a team, write its `team.yaml` and run `teams apply`.

### `delete <team_id>`

```bash
ixora teams delete shop-team
ixora teams delete shop-team --dry-run
```

`delete` archives a stored team. The team leaves `teams list`, its id stays taken, and its members, their versions and their connections do not change. `ixora components restore <team_id>` brings it back. The command checks first that the id is a stored team, so it never archives an agent, and a code-defined team cannot be deleted. An agent that a live team pins cannot be deleted until the team is deleted.

### Refusals

Each refusal exits `1`. The CLI prints the instance's message as is, except a `422`, which it prints after `Validation error:`, such as `Validation error: body.manifest.sources: Extra inputs are not permitted`.

| Refusal | When |
|---|---|
| `422 invalid_request` | The manifest has a key the instance does not know, no members, a member listed twice, or another mode. |
| `400 manifest_invalid` | A member is not an applied `ixora/v3` agent you may see, the instructions file is missing, or the text holds a credential. |
| `403 not_agent_owner` | Someone other than the team's owner or an admin applies to it. |
| `403 member_run_denied` | You do not hold `agents:<id>:run` for a member. The message names the member, and the CLI adds the `ixora roles edit` command that grants the scope. `teams run` and `teams continue` give the same refusal; see [Who may run a team](#who-may-run-a-team). |
| `409 team_id_taken` | The id belongs to an agent (archived or not), a code-defined agent or team, or a stored team that no team manifest defines. The message says which. |
| `409 team_archived` | The id belongs to an archived team. The CLI adds the `ixora components restore` command. |
| `409 version_conflict` | `--expect-version` does not match the current version. `teams create` prints its own sentence instead, because the team exists. |

A team defined by a manifest is read-only through `ixora components`: an edit there is refused with `409 definition_managed`. There is no team rollback. To roll a team back, apply its earlier file from git.

### The IBM i team

The `ixora-ai/ibmi-examples` repository keeps the IBM i team as an example team manifest in `ibmi-agents/ibmi-team`. Its leader sends each IBM i request to one or more of the four IBM i example agents (`ibmi-agent`, `ibmi-security-agent`, `ibmi-sysadmin-agent` and `ibmi-knowledge-agent`) and combines their answers. The team names the agents as its members, so you apply the four agents first and the team last. Run these commands from the root of that repository, with `acmedev` replaced by the name of your stored IBM i connection:

```bash
ixora agents apply ibmi-agents/ibmi-agent --connection system=acmedev
ixora agents apply ibmi-agents/ibmi-security-agent --connection system=acmedev
ixora agents apply ibmi-agents/ibmi-sysadmin-agent --connection system=acmedev
ixora agents apply ibmi-agents/ibmi-knowledge-agent
ixora teams apply ibmi-agents/ibmi-team
```

Like every team manifest, the leader has no tools, so every IBM i call in a run is a member's call, on that member's own `system` source and under that member's approval mode. After you apply an agent again, apply the team again so that it runs the agent's new version.

---

## `list`

```bash
ixora teams list
ixora teams list --json id,name,mode
```

- Columns: `ID`, `NAME`, `MODE`, `DESCRIPTION`. `MODE` is how the leader works with its members, for example `coordinate` or `route`.
- `--limit <n>` (default `20`) and `--page <n>` (default `1`) page the list.

---

## `get <team_id>`

```bash
ixora teams get ibmi-team
ixora teams get ibmi-team --json members
```

The table shows `ID`, `Name`, `Mode`, `Description`, `Model`, and `Members`: the member IDs, nested teams' members included. JSON output returns the whole team, including `members[]` and `tools[]`.

For a stored team, a member table follows, with the version the team pins of each member, the member's current version and its state. A sentence under the table says what to do about each member that is not current:

```text
MEMBER         PINNED  CURRENT  STATE
sales-analyst  2       4        blocked
support-desk   2       2        current
sales-analyst changed its sources or tools after shop-team pinned it, so runs of shop-team are refused. Pin its current version: ixora teams apply <manifest>
```

| State | Meaning |
|---|---|
| `current` | The team runs the member's current version. |
| `stale` | The team pins an older version, which still runs. |
| `blocked` | The pinned version has other sources or tools than the current one (of any kind: IBM i tools, Toolbox tools, toolkits or file systems), so runs of the team are refused with `409 sources_changed`. |
| `gone` | The member is archived. |
| `hidden` | You may not see the member (another person's draft, for example), so only its id and pinned version show. |

`teams get` shows a stored team's owner in an `Owner` row, read from `GET /components/<team_id>`, and `-o json` adds `owner`. A code-defined team such as Ixora Assistant has no owner, so the row is left out and `owner` is `null`.

With `-o json`, a stored team's answer also holds `member_pins[]`, in the shape of the members in `teams apply -o json`. Ixora Assistant (`superagent`) has no member table and no `member_pins`.

---

## `set-model [team_id] [model]`

Switch the leader model of a team that the instance serves from code, or one member's model with `--member`. Today the only such team is Ixora Assistant (`superagent`, member `platform-builder`). The change applies from the next run and lasts until the instance restarts. Admin only: it needs the `teams:write` scope, which members do not hold.

```bash
ixora teams set-model superagent anthropic:claude-opus-4-6
ixora teams get superagent             # the Members row lists member IDs
ixora teams set-model superagent anthropic:claude-opus-4-6 --member platform-builder
ixora teams set-model                  # in a terminal: choose the team, then the model
```

A team applied from a manifest is refused with `409 definition_managed`, and the CLI prints the instance's sentence: ``Team <team> is defined by a manifest: set model: in its manifest and run ixora teams apply.`` Its leader runs the manifest's `model` while the instance catalog holds it, else the instance default. An id that names no team prints ``Team '<team>' not found. Run `ixora teams list` to see available IDs.``

- `[team_id]`: omit it in a terminal to choose from the teams the instance serves from code. Teams applied from a manifest are not offered.
- `[model]` is `provider:model-id`. Omit it in a terminal to choose from the instance's catalog (`ixora models list`).
- Outside a terminal, or with `-o json` or `-o compact`, `set-model` never prompts: pass the team id and the model. A missing one is an error (exit `1`).
- `--member <member_id>` targets a member, nested members included. Run `ixora teams get <team>` to see member IDs. They are not the ids `ixora agents list` shows. An empty value is rejected, and an unknown member fails with ``Team '<team>' or member '<member>' not found. Run `ixora teams get <team>` to see member IDs.``
- A model outside the instance's catalog is refused with `400 model_not_in_catalog`, as with `agents set-model`: the message names `ixora models add`, which an admin runs to add it. A model the instance cannot build is refused with `model_unavailable`. Both print the server's message and exit `1`.
- To change the model of every team leader and member that has no model of its own, Ixora Assistant included, set the instance default with [`ixora models default`](models.md), with no restart.

`teams run` has no `--model` flag. A per-run model choice exists only on `agents run --model`.

---

## `run <team_id> '<message>'`

```bash
ixora teams run ibmi-team 'audit job log volumes on QSYS'
ixora teams run ibmi-team 'audit job log volumes on QSYS' --stream
ixora teams run ibmi-team 'audit job log volumes on QSYS' --background --bypass-confirmations
```

| Flag | Effect |
|---|---|
| `--stream` | Stream the response over SSE. |
| `--background` | Start the run on the server and return `{run_id, session_id, status}` at once. Poll it with `teams runs`. Needs a database. Cannot be combined with `--stream`. |
| `--bypass-confirmations` | Approve every tool call that asks for confirmation. A foreground run is driven to completion inline. A background run is driven by `teams runs <run_id> --watch`. |
| `--session-id <id>` | Continue an existing session. |
| `--user-id <id>` | Ignored when the instance requires sign-in (`IXORA_AUTH=token`, the default): the run belongs to the signed-in user. |
| `--dry-run` | Check that the team exists and print the request as JSON without running it. |

Pass the message in single quotes. A trailing double quote can be lost on shell-history recall, and the run then hangs.

Exit codes:

- `0`: the run finished.
- `1`: the request was refused, for example an unknown team or a missing scope.
- `2`: the run ended in `ERROR` (a `TeamRunError` event with `--stream`), in any output format, or the server or network failed.
- `4`: the run paused for a tool confirmation. The pending tools and the `teams continue --confirm` and `--reject` commands, with the run's session id, print on stderr, with or without `--stream`.

The run's session belongs to you. Members see only their own sessions; admins see all.

### Who may run a team

A run of a team stored on the instance needs the team's run scope and also `agents:<id>:run` for every agent the team runs, nested teams' members included. The same check applies to `teams continue`. A caller who lacks a member's scope gets `403 member_run_denied`, which names the team and the member, and the CLI adds the command an admin runs to grant the scope:

```text
Error: Team shop-team runs agent sales-analyst, which you may not run: running the team needs agents:sales-analyst:run as well as the team's run scope.
  Ask an admin for a role that holds agents:sales-analyst:run: ixora roles edit <role> --add agents:sales-analyst:run
```

The command exits `1`. A scheduled run is checked against the schedule owner's scopes. Ixora Assistant (`superagent`) is not stored on the instance, so it is not checked per member.

---

## `runs [run_id]`

List the background team runs started from this machine, or poll one.

```bash
ixora teams runs
ixora teams runs <run_id>
ixora teams runs <run_id> --watch
```

| Flag | Default | Effect |
|---|---|---|
| `--watch` | off | Poll until the run finishes. Honors `--bypass-confirmations` from `teams run`. |
| `--status <status>` | none | Filter the list by status. |
| `--interval <seconds>` | `3` | Poll interval for `--watch`. |
| `--session-id <id>` | cached | Session to poll with, when the cache has none. |

- Columns: `RUN ID`, `RESOURCE`, `STATUS`, `AGE`, `PROMPT`. An unfinished run is re-read from the server, so `STATUS` is current; a run the instance does not answer for keeps the last status the CLI saw.
- The CLI caches each background run in `~/.ixora/agentos-background-runs/<run_id>.json` for 7 days. A run started on another machine, or older than that, is not found.
- Exit codes match [`agents runs`](agents.md).
- On an instance with a durable job queue, a waiting run names the run it waits on, and a paused run is continued through the queue. See [Instances with a durable job queue](agents.md#instances-with-a-durable-job-queue).

---

## `continue <team_id> <run_id> ['<message>']`

Resume a paused team run. Pass `--confirm`, `--reject`, `--requirements` or a message, with `--session-id`: the server refuses a continue without the session id, and `teams continue` has no local cache to supply it. The paused run's output prints the `--confirm` and `--reject` commands with the run and session ids filled in.

```text
[Run Paused -- 1 tool call(s) need confirmation]
  Tool: flag_order
  Args: {"order_id":3,"reason":"duplicate charge"}
Approve: ixora teams continue shop-team <run_id> --session-id <session_id> --confirm
Reject:  ixora teams continue shop-team <run_id> --session-id <session_id> --reject
```

- `--confirm` approves every pending tool call. The CLI reads the paused run's `requirements[]` from the server in its session, sets `tool_execution.confirmed` to `true` on each pending entry, and sends the array.
- `--reject ['<note>']` rejects every pending tool call the same way (add the note after `--reject`), with `confirmed` set to `false` and the optional note as `confirmation_note`. None of the calls runs.
- A run that is not paused on a tool confirmation is refused with `Run <run_id> is not waiting for a tool confirmation (status <status>).` and exit `1`. `--confirm` and `--reject` without `--session-id` exit `1` before any request.
- `--requirements <json>` resolves the pause by hand, for example to approve one call and reject another. Take `requirements[]` from the paused run's `-o json` output. On each pending entry, set `tool_execution.confirmed` to `true` or `false` (optionally `tool_execution.confirmation_note`). Keep every entry's `id` and `tool_execution.tool_call_id`, and send the whole array.
- `'<message>'` is appended to the run before it resumes.

```bash
ixora teams run ibmi-team 'audit job log volumes on QSYS' -o json > paused.json   # exits 4 when paused
run=$(jq -r .run_id paused.json)
session=$(jq -r .session_id paused.json)
reqs=$(jq -c '.requirements | map(if .tool_execution.confirmed == null then .tool_execution.confirmed = true else . end)' paused.json)
ixora teams continue ibmi-team "$run" --session-id "$session" --requirements "$reqs"
```

Approve a tool confirmation with `--confirm`, `--reject` or `--requirements` alone:

- A message alone does not resolve the confirmation. The run pauses again on the same requirement.
- A message together with a decision is placed before the tool's result. The next model call is rejected (`tool_use` without `tool_result`) and the run ends in `ERROR`.

Send the follow-up afterwards as a new turn: `teams run --session-id <id>`.

A background run on an instance with a durable job queue is continued in the background. `continue` prints `status: PENDING` (with `-o json`, `{run_id, session_id, status: "PENDING"}`) instead of the result, and the poll command. Poll it with `teams runs <run_id>`. See [Instances with a durable job queue](agents.md#instances-with-a-durable-job-queue).

Teams have no paused-run cache: `--confirm` and `--reject` read the run from the server each time. `teams run --bypass-confirmations` approves inline.

| Flag | Effect |
|---|---|
| `--confirm` | Approve every pending tool call of the paused run. Needs `--session-id`. |
| `--reject ['<note>']` | Reject every pending tool call, with an optional note. Needs `--session-id`. |
| `--requirements <json>` | The resolved `requirements[]`. Must be a JSON array. Only one of `--confirm`, `--reject` and `--requirements` may be passed. |
| `--stream` | Stream the response. |
| `--session-id <id>` | Session of the run. |
| `--user-id <id>` | Same as on `run`. |

### Approve a run Ixora Assistant handed off

When an agent or team that Ixora Assistant (the team `superagent`) runs pauses for a tool confirmation, Ixora Assistant's run pauses on its tool `continue_paused_run`. `teams run superagent` exits `4`; stderr shows `Tool: continue_paused_run` with `Args:` that hold the agent's pending calls. Resolve it with `continue`:

```bash
ixora teams continue superagent <run_id> --session-id <session_id> --confirm
```

- `--confirm` (`confirmed: true`) runs the agent's pending calls, and the reply holds Ixora Assistant's answer with the agent's result. A new pause exits `4` again.
- `--reject ['<note>']` (`confirmed: false`, with the note as `confirmation_note`) ends the agent's pending calls without running them, and Ixora Assistant passes the note to the agent.

---

## `resume <team_id> <run_id>`

Reconnect to a dropped SSE stream. Missed events are replayed.

```bash
ixora teams resume ibmi-team <run_id>
ixora teams resume ibmi-team <run_id> --last-event-index 12
```

- `--last-event-index <n>`: the last event you received (0-based). Omit it to replay from the start.
- `--session-id <id>`: needed when the server no longer buffers the run and reads it from the database.

---

## `cancel <team_id> <run_id>`

```bash
ixora teams cancel ibmi-team <run_id>
```

The CLI checks that the run exists and is still running before it cancels. It reads the run's session from the background-run cache. For any other run, pass `--session-id <id>`, which `ixora sessions list --type team --component-id <team_id>` shows. Without one, the CLI says it has no session id for the run and exits `1`. `--dry-run` prints the plan as JSON without cancelling.

---

## `compact <team_id> <session_id>`

Compacts a team session now. Compaction replaces the older history of the leader's conversation with a summary, so less is sent to the model. A member's own history does not change. The stored transcript does not change.

```bash
ixora teams compact ibmi-team <session_id>
```

- On success the CLI prints the server's message, such as `Compacted 18 messages (15864 -> 3981 tokens).`, and exits `0`.
- The server can decline. Then the CLI prints the status and the server's reason, and exits `1`. The statuses are `not_worth_it`, `nothing_to_fold`, `already_compacted`, `no_history`, `not_enabled` (compaction is not configured on the team) and `summary_failed`.
- No Ixora team configures compaction today, Ixora Assistant (`superagent`) included, and a stored team loses the setting when the instance loads it. So on Ixora the command answers `not_enabled`: `Error: Session <session_id> was not compacted (not_enabled): Compaction is not enabled on this team.`
- `-o json` prints the server's response: `status`, `message`, `compacted`, and `record` with the token counts. A decline also exits `1` there.
- It needs the `teams:run` scope.
- A remote team is refused.
- The instance must run agno 3.3 or later. An older one exits `1` with `<instance> cannot compact a team session: its AgentOS needs agno 3.3 or later.`
- `ixora sessions compactions <session_id> --type team` lists the compactions of a session.

---

## See also

- [`agents`](agents.md): runs, confirmations, sources
- [`schedules`](schedules.md): run a team on a cron schedule
- [`sessions`](sessions.md) and [`traces`](traces.md): inspect a finished run
