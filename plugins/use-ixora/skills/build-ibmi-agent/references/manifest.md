# The agent manifest: `agent.yaml` (v2)

`ixora agents apply <file|dir>` and `ixora agents diff <file|dir>` read one manifest: a file, or a folder holding `agent.yaml`. The CLI checks the top-level keys, then sends the manifest, the files it references (`instructions: {file}`, `tools.ibmi_files`), and its git source (tag or branch, commit, dirty) to the instance, which validates, compiles, and versions it. `ixora agents init <dir>` writes a starter folder.

Contents: [Every key](#every-key) · [Agent profiles and `requires`](#agent-profiles-and-requires) · [Toolkits](#toolkits) · [Skills](#skills) · [Versions](#versions) · [Versions and bindings](#versions-and-bindings) · [`options`](#options) · [Errors and their fixes](#errors-and-their-fixes)

## Every key

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/ixora-ai/ixora/main/docs/schemas/agent-manifest.v2.schema.json
apiVersion: ixora/v2                 # optional
kind: Agent                          # required
id: order-holds                      # required: the stable id every apply finds
name: Order Holds                    # required
description: Reports orders stuck on hold and releases credit holds that qualify
model: anthropic:claude-sonnet-4-6   # a preference: used only if the instance catalog has it
# reasoning_model: openai:o3         # optional: plans before answering; off unless the catalog has it
# followup_model: anthropic:claude-haiku-4-5   # optional: suggests follow-up prompts; off unless the catalog has it
instructions: { file: instructions.md }   # or an inline string; paths are relative to the manifest
profiles:                            # agent profiles, optional; none means one, `default`
  inspect:
    description: Read orders and holds
    requires:                        # guidance: reported with fixes, never enforced
      objects:
        - { object: ORDLIB, type: "*LIB", authority: "*EXECUTE" }
        - { object: ORDLIB/ORDHDR, type: "*FILE", authority: "*USE" }
  release:
    description: Release a credit hold
    requires:
      sql_privileges:
        - { privilege: EXECUTE, on: PROCEDURE ORDLIB.RELEASE_HOLD }
tools:
  profile: inspect                   # agent profile for the built-in IBM i tools, the toolsets, and tools without `profile:`
  toolsets: [daily_health]           # curated bundles: ixora agents toolsets list
  ibmi:                              # custom SQL tools, a mapping keyed by tool name (tool-yaml.md)
    held_orders:
      description: Orders on hold, newest first
      statement: SELECT ORDNO, HOLD_REASON FROM ORDLIB.ORDHDR WHERE HOLD_CODE <> '' FETCH FIRST :limit ROWS ONLY
      parameters:
        - { name: limit, type: integer, default: 25, min: 1, max: 200 }
      security: { readOnly: true }
  ibmi_files: [tools/release.yaml]   # each file's `tools:` mapping joins `ibmi`
  toolkits:                          # external MCP servers: ixora toolkits list (see Toolkits)
    - web
    - { name: tracker, include_tools: [search_issues, create_issue], confirm: [create_issue] }
skills: [ibmi, {name: ops-runbook, scope: instance, version: 3}, {path: ./skills/my-skill}]   # platform skills (see Skills); apply pushes a {path} first
knowledge: "User Documents"          # optional: a knowledge base by display name (ixora knowledge bases)
learning: true                       # optional: true (own namespace, reads shared too) | shared | isolated | false
# company: false                     # optional: leave the Company tools off (on by default: read Goals, Projects and Tasks, propose a Project or Task)
filesystem:                          # optional: files kept across runs (see File systems)
  store: { scope: agent }            # agent, user, or shared (with name:); access: read or read_write
options:                             # optional: raw agno Agent fields, under agno's names
  num_history_runs: 3
  add_history_to_context: true
metadata: { owner: ops-team }        # optional, free-form except the reserved key `ixora`
```

The valid top-level keys are `apiVersion, kind, id, name, description, instructions, model, reasoning_model, followup_model, sources, tools, tool_files, prebuilt, toolkits, skills, knowledge, learning, company, allow_override, filesystem, options, metadata`. Keys are snake_case. `apiVersion` must be `ixora/v3`: `sources` names the databases the agent reaches, `tools` maps each tool name to its typed declaration, `tool_files` lists more tool files, `prebuilt` picks built-in toolsets per source, and `toolkits` names external MCP servers. Any other key is rejected with the list of valid ones.

`reasoning_model` and `followup_model` name a model for one job each, in the same `provider:model-id` form as `model`. A role runs only while the instance catalog (`ixora models list`) has its model. Otherwise the role is off, and `agents diff` and `agents apply` print a warning; it never runs on another model.

Any instance serves the manifest's JSON Schema at `GET /manifests/schema`, and the `$schema` line gives editors completion. Read it with a YAML 1.2 parser: YAML 1.1 reads the `on:` key of `sql_privileges` as boolean `true`.

## Agent profiles and `requires`

Each tool runs under one agent profile: its own `profile:`, else `tools.profile`, else the only agent profile. The manifest never names a connection; the instance supplies one (SKILL.md, "How an agent reaches a system").

- **No `profiles:`**: one agent profile, `default`. Tools need no `profile:`.
- **One declared agent profile**: every tool uses it, and `ixora agents bind <id> <connection>` binds it without naming it. Declare one to give the agent `requires`.
- **Several agent profiles**: each tool needs a `profile:` naming a declared agent profile, or `tools.profile`. Without `tools.profile` the agent has no built-in IBM i tools, and `tools.toolsets` is refused.

`requires` lists what the user profile behind the agent profile needs:

| Key | Form | Fix the report prints |
|---|---|---|
| `objects` | `{object, type, authority}`, in CL system names (`QSYS2/SYS_STATUS`, not the SQL view name `SYSTEM_STATUS_INFO`) | `GRTOBJAUT` |
| `sql_privileges` | `{privilege, on}` | `GRANT <privilege> ON <on>` |
| `special_authorities` | `["*JOBCTL"]` | `CHGUSRPRF` |
| `function_usage` | `[QIBM_DB_SQLADM]` | `CHGFCNUSG` |

Diff, apply, and bind check it against that user profile: the bound connection's, or your default connection's for an unbound agent profile. When an agent profile declares `requires`, diff also warns about objects and IBM service authorities its tools use that it does not declare. Diff's `suggested_requires` lists what each agent profile's tools use either way; [profiles.md](profiles.md) turns it into `requires`.

## Toolkits

`tools.toolsets` and `tools.toolkits` name different things:

| Key | What it names | Where its tools run |
|---|---|---|
| `tools.toolsets` | Curated IBM i SQL bundles that ship with the platform (`ixora agents toolsets list`) | On the system, through the agent profile's connection |
| `tools.toolkits` | External MCP servers stored on the instance (`ixora toolkits list`) | On the toolkit's host, outside the instance |

Use a toolkit when the agent needs a service outside the system: the built-in `web` (web search that answers with citations), the built-in `slack` (see [Slack](#slack)), or a server a user added, such as a ticket tracker. Keep IBM i work in toolsets and custom SQL tools. Toolkit tools use no connection, so they need no agent profile and no binding.

An entry is a toolkit's name, or a mapping that narrows it:

```yaml
tools:
  toolkits:
    - web                                            # built in; takes no options
    - name: tracker
      include_tools: [search_issues, create_issue]   # only these; each must be a tool the toolkit offers
      exclude_tools: [delete_issue]                  # added to the toolkit's own exclusions
      confirm: [create_issue]                        # pause the run for approval; added to the toolkit's own
    - {name: jira, scope: instance}                  # this scope only
```

A manifest can narrow a toolkit, never widen it, and never change its URL or header values. Filters take the server's tool names (`name` in `ixora toolkits test <toolkit> --json`). The agent sees each tool as `<prefix>_<tool>` (`agent_name`), where the prefix defaults to the toolkit's name.

Which toolkit a name means, and which ones an agent may use (`ixora toolkits list --json` shows each toolkit's `scope` and `owner`):

- Each toolkit lives in a scope: `personal` (one person's), `instance` (shared; admins add it), or `builtin` (`web`, and `slack` when the instance has a Slack token). Names are unique within a scope, so you and the instance can each have a `tracker`.
- A name resolves as the person who applies: their personal toolkit, then the instance's, then the built-in one. `scope:` in an entry picks one. Apply pins the result, so nobody else's personal toolkits change the agent.
- An agent may use its applier's personal toolkits, instance toolkits, and the built-in ones. Another person's personal toolkit is unknown to the apply.
- `ixora toolkits add` makes a personal toolkit; an admin adds one every agent may use with `--scope instance`. An admin can stop members adding personal toolkits (`IXORA_MEMBER_TOOLKITS=false`).
- **Every run sends the toolkit's header values (API keys, tokens), whoever runs the agent**: a personal toolkit's owner's, an instance toolkit's own. Other users and schedules that run the agent use that credential, as they use a connection bound to the agent. Tell the user whose credential the agent will use.
- A member's personal toolkit may use only an `https` URL whose host resolves to public addresses. A server on a private network, or on the instance's own network, needs an admin's personal toolkit or an instance toolkit.
- Stdio MCP servers are not supported. Run one as a sidecar that serves it over HTTP, and add the sidecar's URL. A sidecar on a private address needs an admin to add it.

When the agent needs a toolkit that does not exist yet, the user adds it and you test it:

```bash
ixora toolkits list --json
ixora toolkits add tracker https://tracker.example.com/mcp --header Authorization   # the user runs this; it prompts for the value
ixora toolkits test tracker --json     # connects as a run would; lists the tools agents get after its filters
```

The server URL is `add`'s second argument: `--url` is the global option that picks the instance. `test` warns when the toolkit's own filters name a tool the server does not offer. It does not check the manifest's filters, and nothing before a run does: check each name in the manifest's `include_tools` and `exclude_tools` against `test`'s list, because a name the server does not offer leaves the toolkit out of every run.

Diff and apply print one line per skill and per toolkit, with the scope each name resolved to, after the changes and before any findings, checks, and bind lines, even when nothing changed. Relay the toolkit lines to the user, and check that each name resolved to the scope you meant. JSON output lists them as `skills[]` (`{name, version, scope, owner}`) and `toolkits[]` (`{name, scope, owner, host, builtin}`).

```text
  skill      ibmi (builtin) v1
  toolkit    tracker (personal: devuser) sends data to tracker.example.com, outside this instance
  toolkit    jira (instance) sends data to jira.example.com, outside this instance
```

At run time the instance checks the URL again. It leaves a toolkit out of the run, with a warning in the API log, when it cannot connect, when an `include_tools` or `exclude_tools` name (the toolkit's or the manifest's) is a tool the server does not offer, or when it is a personal toolkit whose owner did not apply the running version or is disabled. The agent still runs, without those tools. In the verify run, check that the toolkit's tools ran: `ixora sessions runs <session-id> --json | jq -r '.data[].tools[]?.tool_name'` lists every call.

### Slack

`slack` exists only when the instance has a Slack token; `ixora toolkits list` shows it then. It reads and posts as the instance's Slack bot for every agent that uses it, so the agent's messages come from that bot whoever runs it. Its tools are `send_message`, `send_message_thread`, `list_channels`, `get_channel_history`, `upload_file`, and `download_file`; an entry may narrow them, and apply refuses a name outside that list.

```yaml
tools:
  toolkits:
    - name: slack
      include_tools: [send_message, list_channels]
      confirm: [send_message]        # each post waits for approval
```

The manifest has no channel setting. Name the channel in the agent's instructions, for example "Post the summary to #ops". The `channel` argument accepts a name like `#ops` or an ID, and the model can find IDs with `list_channels`. The bot reads and posts only in channels Slack lets it reach, usually the ones it was invited to.

## File systems

`filesystem` gives the agent files it keeps across runs. Turn it on when the agent produces working files it reads back later or hands to another agent: snapshots, findings, a checklist. For facts about a person that the agent recalls without a path, use `learning`; for reference documents people upload, use `knowledge`.

```yaml
filesystem:
  company: read                # the shared Company files: none (default), read, read_write
  store:
    scope: shared              # agent: one set of files for every run; user: each user's own; shared: every agent naming it
    name: acmedev-perf         # shared only: a lower-case letter or digit, then letters, digits, _ or -
    access: read               # read, or read_write (default)
```

- One store per agent. Give a reader `access: read` and the writer `read_write` when two agents share a store.
- A `user` store fails a run that has no user, such as a schedule with no owner. Use `agent` for scheduled work.
- A shared store's owner (the owner of its first agent) can make it private (`ixora filesystems private <name>`); `diff` and `apply` then refuse another owner's agent with `403 file_store_private`.
- `company: read_write` also writes Company files and saves pages; saving a page pauses the run for confirmation. With Company OS off on the instance, `diff` warns and the agent runs without the Company files.
- Do not name a file tool (`read_file`, `write_file`, …) in a toolkit's `include_tools` beside a store: apply refuses it.
- Verify with `ixora filesystems entries --agent <id>` after a run that writes, and `ixora filesystems read --agent <id> <path>`.

## Skills

A skill's name is `name` in its SKILL.md frontmatter, else the folder name. Each skill lives in a scope: `builtin` (seeded at boot: `ibmi`, `sysadmin`, …), `instance` (shared; admins push with `--scope instance`), or `personal` (yours; the default for `ixora agents skills push`). Names are unique within a scope. `ixora agents skills list --json` shows every skill, other members' personal ones included, with its `scope` and `owner`.

A name resolves as the person who applies: their personal skill, then the instance's, then the builtin. An instance skill with a builtin's name (an `ibmi` tailored to the shop) therefore replaces the builtin for everyone without a personal one.

- A name pins the latest version of the skill it resolves to when you apply.
- `{name, scope}` resolves in that scope only; `{name, version}` pins that version.
- `owner/name` (or `{name, owner}`) pins another member's personal skill; a bare name never reaches it. Their later pushes reach the agent only when you apply again.
- `{path}` pushes the folder to your personal scope first, then pins what it pushed.

A push is refused when a line looks like a secret, such as a private key, an API key, or a token; the error names each file and line, never the value.

## Versions

Apply compares the new definition with the current version. When nothing differs it reports `unchanged`; otherwise it writes a version labelled `<tag or branch>@<commit>` (`, dirty` when bundle files have uncommitted changes) and classifies each change:

- `content`: instructions, statements, skills, knowledge, options.
- `surface`: tools added, removed, or moved between agent profiles; parameters; toolsets; toolkits added or removed, or their filters changed; `filesystem`.
- `authority`: agent profiles added or removed; `requires`.

## Versions and bindings

Read this when a run is refused although you applied or bound the agent, a verify run shows `via default` where you expected `binding`, or someone else applies to or rolls back your agent.

- **Your default connection runs the version you applied.** Precisely, it runs an agent's unbound agent profiles when the agent is built in or when you applied the version that runs. When an admin applies a new version of your agent, your default connection stops running it. Applying the same definition again yourself does not help: it is `unchanged`, keeps the admin as the version's author, and warns `the running version was applied by <name>, so your default connection does not run its unbound profiles`. Bind the agent instead.
- **A binding holds for the tools it was made for**: the tools, statements, parameters, toolsets, toolkits, and the agent profile each runs under. Toolkits count because through one the agent can send what it read on the bound connection to another host. Your own applies and rollbacks carry your bindings forward. An apply or rollback by anyone else that changes those (a tool added, removed, or moved to another agent profile, a statement or parameter edited, a toolset changed, a toolkit added, removed, or refiltered) leaves that agent profile unbound until the connection's owner binds it again, even when diff calls the change `content`. Apply warns `profile '<profile>': <owner>'s connection <connection> was bound to other tools; <owner> must bind it again`.
- **A binding on a disabled user's connection** refuses each tool call (`connection_owner_disabled`) until the agent profile is bound to another connection.
- **A binding that allows override** (`bind --allow-override`) runs each person on their own default connection (`via default`); people without one, service accounts, and schedules run on the binding. It lapses with the binding, and bind refuses it while the agent uses a personal toolkit.

## `options`

`options` passes through to the agno `Agent` under agno's own field names, so agno's documentation is the reference. Set only the keys you need. `ixora agents inspect <id>` shows every setting the applied agent runs with and agno's default for each; `--changed` lists only the ones that differ.

| Concern | Keys |
|---|---|
| History | `num_history_runs`, `add_history_to_context` |
| Chat history tools | `read_chat_history` (reads the earlier turns of the current session), `search_chat_history` (finds literal text in them). Both read only the session the run is in; `search_past_sessions` reads the person's other sessions |
| Session state | `session_state` (an object), `add_session_state_to_context`, `enable_agentic_state` |
| Memory (legacy) | `enable_agentic_memory` or `update_memory_on_run`, not both, and neither with top-level `learning` |
| Output | `markdown`, `cache_session` |

`compaction` is accepted and stored, but has no effect: agno 3.3 does not restore it when it loads a stored agent.

`options` refuses `tools`, `dependencies`, and `db` (the compiler sets them), every key that has a top-level field of its own (`name`, `description`, `model`, `instructions`, `knowledge`, `learning`, `metadata`), `learning_name` and `enable_learning` (use top-level `learning`), and `filesystem`, `offload_tool_results`, and `save_response_to_file` (no stored agent can set them under agno's names; use the top-level `filesystem` key). It is an error that names the key, not a silent strip. In `metadata`, the key `ixora` is reserved: the instance stamps each version there.

## Errors and their fixes

| Error | Fix |
|---|---|
| Missing `kind`, `id`, or `name`, or an unknown key | Refused by the CLI before anything is sent. Fix the key. |
| A reference that leaves the manifest's folder (`..`, an absolute path) | Refused by the CLI. Move the file into the folder. |
| A tool `profile:` that names no declared agent profile, or a tool with neither `profile:` nor `tools.profile` on an agent with several | Declare the agent profile, or set `tools.profile`. |
| `tools.toolsets: unknown toolsets … Available: …` | Use a name from `ixora agents toolsets list`. |
| `skills: unknown skill …` | Push it with `ixora agents skills push <dir>`, or reference it as `{path}`. With `scope:`, it must exist in that scope. |
| `admin_required` on `skills push --scope instance` or `toolkits add --scope instance` | Only an admin shares a skill or toolkit. Keep it personal, or ask an admin. |
| `Skill <dir> rejected: <file>:<line> (<kind>)` | That line looks like a secret. Remove it and push again; a skill never holds a credential. |
| `toolkits: unknown toolkit …` | Use a name from `ixora toolkits list` (another person's personal toolkit is not yours to use), or have the user add it with `ixora toolkits add`. |
| `toolkits: '<name>' does not offer '<tool>' (include_tools may only narrow)` | Name only tools the toolkit allows: `ixora toolkits get <name>` shows its Include and Exclude lists. |
| `toolkits: 'web' is built in and takes no options.` | List `web` by name alone. |
| `toolkits: Toolkit 'slack' is not configured on this instance: …` | The instance has no Slack token. An admin stores one with `ixora secrets set SLACK_TOKEN` and restarts the instance; until then, leave `slack` out. |
| `toolkits: 'slack' does not offer '<tool>'; it offers …` | Use tool names from that list. |
| `knowledge: unknown knowledge base …` | Use a display name from `ixora knowledge bases`. |
| An id held by an archived, built-in, or Studio-built agent | Pick another id. An archived agent's owner or an admin can restore it with `ixora components restore <id>`. |
| `not_agent_owner` | Only the agent's owner or an admin can apply to it. |
| A `model` missing from the instance catalog | A warning only: the instance default runs unless `ixora agents set-model` overrides it, or an admin adds it with `ixora models add`. |
