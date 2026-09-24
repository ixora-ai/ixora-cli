# The agent manifest: `agent.yaml` (v2)

`ixora agents apply <file|dir>` and `ixora agents diff <file|dir>` read one manifest: a file, or a folder holding `agent.yaml`. The CLI checks the top-level keys, then sends the manifest, the files it references (`instructions: {file}`, `tools.ibmi_files`), and its git source (tag or branch, commit, dirty) to the instance, which validates, compiles, and versions it. `ixora agents init <dir>` writes a starter folder.

Contents: [Every key](#every-key) · [Profiles, slots, and `requires`](#profiles-slots-and-requires) · [Versions](#versions) · [`options`](#options) · [Errors and their fixes](#errors-and-their-fixes)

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
profiles:                            # optional; none means one implicit slot, `default`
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
  profile: inspect                   # slot for the built-in IBM i tools, the toolsets, and tools without `profile:`
  toolsets: [daily_health]           # curated bundles: ixora agents toolsets list
  ibmi:                              # custom SQL tools, a mapping keyed by tool name (tool-yaml.md)
    held_orders:
      description: Orders on hold, newest first
      statement: SELECT ORDNO, HOLD_REASON FROM ORDLIB.ORDHDR WHERE HOLD_CODE <> '' FETCH FIRST :limit ROWS ONLY
      parameters:
        - { name: limit, type: integer, default: 25, min: 1, max: 200 }
      security: { readOnly: true }
  ibmi_files: [tools/release.yaml]   # each file's `tools:` mapping joins `ibmi`
skills: [ibmi, {name: ops-runbook, version: 3}, {path: ./skills/my-skill}]   # platform skills; apply pushes a {path} first
knowledge: "User Documents"          # optional: a knowledge base by display name (ixora knowledge bases)
learning: true                       # optional: wires the shared learning machine
options:                             # optional: raw agno Agent fields, under agno's names
  num_history_runs: 3
  add_history_to_context: true
metadata: { owner: ops-team }        # optional, free-form except the reserved key `ixora`
```

The valid top-level keys are `apiVersion, kind, id, name, description, instructions, model, profiles, tools, skills, knowledge, learning, options, metadata`. Keys are snake_case. `tools` groups `profile`, `toolsets`, `ibmi`, and `ibmi_files`. Any other key is rejected with the list of valid ones.

Any instance serves the manifest's JSON Schema at `GET /manifests/schema`, and the `$schema` line gives editors completion. Read it with a YAML 1.2 parser: YAML 1.1 reads the `on:` key of `sql_privileges` as boolean `true`.

## Profiles, slots, and `requires`

Each tool runs under one slot: its own `profile:`, else `tools.profile`, else the only slot. The manifest never names a connection; the instance supplies one (SKILL.md, "How an agent reaches the IBM i").

- **No `profiles:`**: one slot, `default`. Tools need no `profile:`.
- **One declared slot**: every tool uses it, and `ixora agents bind <id> <connection>` binds it without a slot name. Declare one slot to give a single-slot agent `requires`.
- **Several slots**: each tool needs a `profile:` naming a declared slot, or `tools.profile`. Without `tools.profile` the agent has no built-in IBM i tools, and `tools.toolsets` is refused.

`requires` lists what the slot's user profile needs:

| Key | Form | Fix the report prints |
|---|---|---|
| `objects` | `{object, type, authority}`, in CL system names (`QSYS2/SYS_STATUS`, not the SQL view name `SYSTEM_STATUS_INFO`) | `GRTOBJAUT` |
| `sql_privileges` | `{privilege, on}` | `GRANT <privilege> ON <on>` |
| `special_authorities` | `["*JOBCTL"]` | `CHGUSRPRF` |
| `function_usage` | `[QIBM_DB_SQLADM]` | `CHGFCNUSG` |

Diff, apply, and bind check it against the slot's user profile (the bound connection's, or the applier's default for an unbound slot). When a slot declares `requires`, diff also warns about objects and IBM service authorities its tools use that it does not declare. Diff's `suggested_requires` lists what each slot's tools use either way; [profiles.md](profiles.md) turns it into `requires`.

## Versions

Apply compares the new definition with the current version. When nothing differs it reports `unchanged`; otherwise it writes a version labelled `<tag or branch>@<commit>` (`, dirty` when bundle files have uncommitted changes) and classifies each change:

- `content`: instructions, statements, skills, knowledge, options.
- `surface`: tools added, removed, or moved between slots; parameters; toolsets.
- `authority`: profiles or `requires`.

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
| A tool `profile:` that names no declared slot, or a multi-slot tool with neither `profile:` nor `tools.profile` | Declare the slot, or set `tools.profile`. |
| `tools.toolsets: unknown toolsets … Available: …` | Use a name from `ixora agents toolsets list`. |
| `skills: unknown skill …` | Push it with `ixora agents skills push <dir>`, or reference it as `{path}`. |
| `knowledge: unknown knowledge base …` | Use a display name from `ixora knowledge bases`. |
| An id held by an archived, built-in, or Studio-built agent | Pick another id, or ask an admin to restore it with `ixora components restore <id>`. |
| `not_agent_owner` | Only the agent's owner or an admin can apply to it. |
| A `model` missing from the instance catalog | A warning only: the instance default runs unless `ixora agents set-model` overrides it. |
