# The agent manifest: `agent.yaml` (v2)

`ixora agents apply <file|dir>` and `ixora agents diff <file|dir>` read one manifest: a file, or a folder holding `agent.yaml`. The CLI checks the top-level keys, then sends the manifest, the files it references (`instructions: {file}`, `tools.ibmi_files`), and its git source (tag or branch, commit, dirty) to the instance, which validates, compiles, and versions it. `ixora agents init <dir>` writes a starter folder.

Contents: [Every key](#every-key) · [Agent profiles and `requires`](#agent-profiles-and-requires) · [Toolkits](#toolkits) · [Skills](#skills) · [Versions](#versions) · [Versions and bindings](#versions-and-bindings) · [`options`](#options) · [Errors and their fixes](#errors-and-their-fixes)

## Every key

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/ibmi-agi/ixora/main/docs/schemas/agent-manifest.v2.schema.json
apiVersion: ixora/v2                 # optional
kind: Agent                          # required
id: order-holds                      # required: the stable id every apply finds
name: Order Holds                    # required
description: Reports orders stuck on hold and releases credit holds that qualify
model: anthropic:claude-sonnet-4-6   # a preference: used only if the instance catalog has it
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
skills: [ibmi, {name: ops-runbook, version: 3}, {path: ./skills/my-skill}]   # platform skills; apply pushes a {path} first
knowledge: "User Documents"          # optional: a knowledge base by display name (ixora knowledge bases)
learning: true                       # optional: wires the shared learning machine
options:                             # optional: raw agno Agent fields, under agno's names
  num_history_runs: 3
  add_history_to_context: true
metadata: { owner: ops-team }        # optional, free-form except the reserved key `ixora`
```

The valid top-level keys are `apiVersion, kind, id, name, description, instructions, model, profiles, tools, skills, knowledge, learning, options, metadata`. Keys are snake_case. `tools` groups `profile`, `toolsets`, `ibmi`, `ibmi_files`, and `toolkits`. Any other key is rejected with the list of valid ones.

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

Use a toolkit when the agent needs a service outside the system: the built-in `web` (web search that answers with citations), or a server a user added, such as a ticket tracker. Keep IBM i work in toolsets and custom SQL tools. Toolkit tools use no connection, so they need no agent profile and no binding.

An entry is a toolkit's name, or a mapping that narrows it:

```yaml
tools:
  toolkits:
    - web                                            # built in; takes no options
    - name: tracker
      include_tools: [search_issues, create_issue]   # only these; each must be a tool the toolkit offers
      exclude_tools: [delete_issue]                  # added to the toolkit's own exclusions
      confirm: [create_issue]                        # pause the run for approval; added to the toolkit's own
```

A manifest can narrow a toolkit, never widen it, and never change its URL or header values. Filters take the server's tool names (`name` in `ixora toolkits test <toolkit> -o json`). The agent sees each tool as `<prefix>_<tool>` (`agent_name`), where the prefix defaults to the toolkit's name.

Who may use which toolkit (`ixora toolkits get <name>` shows the owner, whether it is shared, and the filters):

- Anyone may add a toolkit with `ixora toolkits add`, and owns it. An admin can turn this off for members on the instance (`IXORA_MEMBER_TOOLKITS=false`); then only admins add toolkits.
- A manifest may name a toolkit its applier owns or a shared one (only an admin shares). A manifest an admin applies may name any toolkit. Every manifest may name `web`.
- **Every run sends the toolkit owner's header values (API keys, tokens), whoever runs the agent.** Other users and schedules that run the agent use the owner's credential for that service, as they use a connection bound to the agent. Tell the user whose credential the agent will use.
- A member's toolkit may use only an `https` URL whose host resolves to public addresses. A server on a private network, or on the stack's own network, needs a toolkit an admin added.
- Stdio MCP servers are not supported. Run one as a sidecar that serves it over HTTP, and add the sidecar's URL. A sidecar on a private address needs an admin to add it.

When the agent needs a toolkit that does not exist yet, the user adds it and you test it:

```bash
ixora toolkits list -o table
ixora toolkits add tracker https://tracker.example.com/mcp --header Authorization   # the user runs this; it prompts for the value
ixora toolkits test tracker -o table   # connects as a run would; lists the tools agents get after its filters
```

The server URL is `add`'s second argument: `--url` is the global option that picks the instance. `test` warns when the toolkit's own filters name a tool the server does not offer. It does not check the manifest's filters, and nothing before a run does: check each name in the manifest's `include_tools` and `exclude_tools` against `test`'s list, because a name the server does not offer leaves the toolkit out of every run.

Diff and apply print one line per toolkit after the changes and before any findings, checks, and bind lines, even when nothing changed. Relay these lines to the user. JSON output lists them as `toolkits[]` (`{name, owner, host, builtin}`).

```text
  toolkit    tracker (devuser) sends data to tracker.example.com, outside this instance
```

At run time the instance checks the URL again. It leaves a toolkit out of the run, with a warning in the API log, when it cannot connect, when an `include_tools` or `exclude_tools` name (the toolkit's or the manifest's) is a tool the server does not offer, when the applier may no longer use it (it was unshared, or the applier is no longer an admin), or when its owner is disabled. The agent still runs, without those tools. In the verify run, check that the toolkit's tools ran: `ixora sessions runs <session-id> -o json | jq -r '.data[].tools[]?.tool_name'` lists every call.

## Skills

Every platform skill on the instance is visible to everyone, and any manifest may reference it. A skill's name is `name` in its SKILL.md frontmatter, else the folder name. The first push of a name claims it: only its owner (a user, or `sa:<name>` for a service account) or an admin pushes new versions or deletes it, and a push of that name by anyone else is refused with the owner's name. Built-in names (`ibmi`, `sysadmin`, …) are reserved. `ixora agents skills list` shows each skill's owner.

A reference by name pins the latest version when you apply; `{name, version}` pins that version; `{path}` pushes the folder first, under the same rules. A push is refused when a line looks like a secret, such as a private key, an API key, or a token; the error names each file and line, never the value.

## Versions

Apply compares the new definition with the current version. When nothing differs it reports `unchanged`; otherwise it writes a version labelled `<tag or branch>@<commit>` (`, dirty` when bundle files have uncommitted changes) and classifies each change:

- `content`: instructions, statements, skills, knowledge, options.
- `surface`: tools added, removed, or moved between agent profiles; parameters; toolsets; toolkits added or removed, or their filters changed.
- `authority`: agent profiles added or removed; `requires`.

## Versions and bindings

Read this when a run is refused although you applied or bound the agent, a verify run shows `via default` where you expected `binding`, or someone else applies to or rolls back your agent.

- **Your default connection runs the version you applied.** Precisely, it runs an agent's unbound agent profiles when the agent is built in or when you applied the version that runs. When an admin applies a new version of your agent, your default connection stops running it. Applying the same definition again yourself does not help: it is `unchanged`, keeps the admin as the version's author, and warns `the running version was applied by <name>, so your default connection does not run its unbound profiles`. Bind the agent instead.
- **A binding holds for the tools it was made for**: the tools, statements, parameters, toolsets, toolkits, and the agent profile each runs under. Toolkits count because through one the agent can send what it read on the bound connection to another host. Your own applies and rollbacks carry your bindings forward. An apply or rollback by anyone else that changes those (a tool added, removed, or moved to another agent profile, a statement or parameter edited, a toolset changed, a toolkit added, removed, or refiltered) leaves that agent profile unbound until the connection's owner binds it again, even when diff calls the change `content`. Apply warns `profile '<profile>': <owner>'s connection <connection> was bound to other tools; <owner> must bind it again`.
- **A binding on a disabled user's connection** refuses each tool call (`connection_owner_disabled`) until the agent profile is bound to another connection.

## `options`

`options` passes through to the agno `Agent` under agno's own field names, so agno's documentation is the reference. Set only the keys you need.

| Concern | Keys |
|---|---|
| History | `num_history_runs`, `add_history_to_context` |
| Session state | `session_state` (an object), `add_session_state_to_context`, `enable_agentic_state` |
| Memory (legacy) | `enable_agentic_memory` or `update_memory_on_run`, not both, and neither with top-level `learning` |
| Output | `markdown`, `cache_session` |

`options` refuses `tools`, `dependencies`, and `db` (the compiler sets them), every key that has a top-level field of its own (`name`, `description`, `model`, `instructions`, `knowledge`, `learning`, `metadata`), and `learning_name` and `enable_learning` (use top-level `learning`). It is an error that names the key, not a silent strip. In `metadata`, the key `ixora` is reserved: the instance stamps each version there.

## Errors and their fixes

| Error | Fix |
|---|---|
| Missing `kind`, `id`, or `name`, or an unknown key | Refused by the CLI before anything is sent. Fix the key. |
| A reference that leaves the manifest's folder (`..`, an absolute path) | Refused by the CLI. Move the file into the folder. |
| A tool `profile:` that names no declared agent profile, or a tool with neither `profile:` nor `tools.profile` on an agent with several | Declare the agent profile, or set `tools.profile`. |
| `tools.toolsets: unknown toolsets … Available: …` | Use a name from `ixora agents toolsets list`. |
| `skills: unknown skill …` | Push it with `ixora agents skills push <dir>`, or reference it as `{path}`. |
| `Skill '<name>' belongs to <owner>; only its owner or an admin may push it.` | Another user owns the name. Rename your skill (`name` in its SKILL.md frontmatter), reference theirs by name if it is what you need, or ask the owner or an admin to push. |
| `Skill <dir> rejected: <file>:<line> (<kind>)` | That line looks like a secret. Remove it and push again; a skill never holds a credential. |
| `toolkits: unknown toolkit …` | Use a name from `ixora toolkits list`, or have the user add it with `ixora toolkits add`. |
| `toolkits: '<name>' belongs to <owner> and is not shared.` | Use a toolkit you own, or ask an admin to share it (`ixora toolkits update <name> --shared`). |
| `toolkits: '<name>' does not offer '<tool>' (include_tools may only narrow)` | Name only tools the toolkit allows: `ixora toolkits get <name>` shows its Include and Exclude lists. |
| `toolkits: 'web' is built in and takes no options.` | List `web` by name alone. |
| `knowledge: unknown knowledge base …` | Use a display name from `ixora knowledge bases`. |
| An id held by an archived, built-in, or Studio-built agent | Pick another id, or ask an admin to restore it with `ixora components restore <id>`. |
| `not_agent_owner` | Only the agent's owner or an admin can apply to it. |
| A `model` missing from the instance catalog | A warning only: the instance default runs unless `ixora agents set-model` overrides it. |
