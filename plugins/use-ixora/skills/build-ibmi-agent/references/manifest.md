# The agent manifest — `agent.yaml` (v2)

> `ixora agents apply <file|dir>` and `ixora agents diff <file|dir>` read one manifest: a file, or a folder holding `agent.yaml`. The CLI checks the top-level keys, reads the files the manifest references, and sends them as one bundle with the git source (tag or branch, commit, dirty) to the instance, which validates, compiles, and versions it. Treat the CLI as source of truth — `ixora agents apply --help`, and `ixora agents init <dir>` for a starter folder.

## The full manifest

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/ibmi-agi/ixora/main/docs/schemas/agent-manifest.v2.schema.json
apiVersion: ixora/v2                 # optional
kind: Agent                          # required
id: order-holds                      # required — the stable agent id every apply finds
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
      special_authorities: ["*JOBCTL"]
      function_usage: [QIBM_DB_SQLADM]
tools:
  profile: inspect                   # slot for the built-in IBM i tools, toolsets, and tools without `profile:`
  toolsets: [daily_health]           # curated bundles — `ixora agents toolsets list`
  ibmi:                              # custom SQL tools, a MAPPING keyed by tool name (see tool-yaml.md)
    held_orders:
      description: Orders on hold, newest first
      statement: SELECT ORDNO, HOLD_REASON FROM ORDLIB.ORDHDR WHERE HOLD_CODE <> '' FETCH FIRST :limit ROWS ONLY
      parameters:
        - { name: limit, type: integer, default: 25, min: 1, max: 200 }
      security: { readOnly: true }
  ibmi_files: [tools/release.yaml]   # each file's `tools:` block joins `ibmi`
skills: [ibmi, {name: ops-runbook, version: 3}, {path: ./skills/my-skill}]   # platform skills; a {path} is pushed by apply
knowledge: "User Documents"          # optional; a knowledge base by DISPLAY name (`ixora knowledge bases`)
learning: true                       # optional; true wires the shared learning machine
options:                             # optional raw agno Agent fields, agno's own names (see below)
  num_history_runs: 3
  add_history_to_context: true
metadata: { owner: ops-team }        # optional free-form
```

Valid top-level keys: **`apiVersion, kind, id, name, description, instructions, model, profiles, tools, skills, knowledge, learning, options, metadata`**. Any other key is **rejected** (a typo like `instructionz` errors with the valid list — not silently dropped). `stage`, `db`, and `sources:` no longer exist. Keys are **snake_case**; `tools` groups `profile`, `toolsets`, `ibmi`, `ibmi_files`.

## Profiles, slots, and `requires`

A slot is a named set of authority. Each tool runs under one slot (`profile:` on the tool, else `tools.profile`, else the only slot). A slot runs on the connection bound to it on the instance (`ixora agents bind`), else, for the user who applied the agent, on their default connection — never on anything in the manifest.

- **No `profiles:`** — one slot, `default`; bind it with `ixora agents bind <id> <connection>`.
- **One declared slot** — every tool uses it, and `ixora agents bind <id> <connection>` binds it without a slot name; declare one slot to give a one-slot agent `requires`.
- **Several slots** — every tool needs a `profile:` naming a declared slot, or `tools.profile`. Without `tools.profile` the agent has no built-in IBM i tools and no toolsets (least authority); `tools.toolsets` is then refused.

`requires` lists what the slot's user profile needs: `objects` (`GRTOBJAUT` form, **system names in CL form** — `QSYS2/SYS_STATUS`, not the SQL view name `SYSTEM_STATUS_INFO`), `sql_privileges` (`GRANT <privilege> ON <on>`), `special_authorities`, and `function_usage`. Apply, diff, and bind check it against the slot's user profile (the bound connection's, or for an unbound slot the applier's default) and print each missing grant with the command that fixes it. `requires` is optional. When a slot declares it, diff reports objects and IBM service authorities its tools use that it does not declare; diff's `suggested_requires` lists them either way ([profiles.md](profiles.md)).

## Canonical schema

The manifest has a JSON Schema: `docs/schemas/agent-manifest.v2.schema.json` in the Ixora platform repo, served live at `GET /manifests/schema` on any instance, and vendored into the CLI. Put the `# yaml-language-server: $schema=…` line above at the top of every manifest for editor completion. Read it with a YAML 1.2 parser: YAML 1.1 reads the `on:` key of `sql_privileges` as boolean `true`.

## What the manifest is — and is not

The manifest is an **input format**. The instance compiles the bundle into the component config it stores, one published version per changed definition. `apply` compares the new definition with the current version and reports `unchanged` when nothing differs; otherwise it writes a new version labelled `<tag or branch>@<commit>` and classifies the change as `content` (instructions, statements, skills, knowledge, options), `surface` (tools added, removed, or moved between slots; parameters; toolsets), or `authority` (profiles or `requires`). `--expect-version <n>` makes a concurrent apply a clean error. Bindings and a model override are instance wiring and survive every apply.

## `options` — agno knobs (history / memory / session)

`options` is an object passed through to the agno `Agent` **under agno's own field names** — agno's docs are the docs. Set only the keys you need; omit to inherit defaults. Common ones:

| Concern | Keys |
|---|---|
| History | `num_history_runs`, `add_history_to_context` |
| Session state | `session_state` (object), `add_session_state_to_context`, `enable_agentic_state` |
| Memory (legacy) | `enable_agentic_memory` **XOR** `update_memory_on_run` — and neither together with top-level `learning` |
| Output | `markdown`, `cache_session` |

`options` **refuses** `tools`, `dependencies`, and `db` (server-managed) and every key with a top-level field of its own (`name`, `model`, `instructions`, `knowledge`, `learning`, …).

## Mistakes the CLI / server catch

- A missing `kind`, `id`, or `name`, or an unknown key → refused before anything is sent.
- A reference that leaves the manifest's folder (`..`, an absolute path) → refused by the CLI.
- A tool `profile:` that names no declared slot, or a multi-slot agent whose tool has neither `profile:` nor `tools.profile` → refused by the instance.
- A bad toolset name → `tools.toolsets: unknown toolsets … Available: …`.
- An unknown skill name → push it first with `ixora agents skills push <dir>` (or use `{path}`).
- An unknown `knowledge` name → rejected with the list of available bases (`ixora knowledge bases`).
- An `id` held by an archived agent or by one built in Studio → refused, never taken over; restore it with `ixora components restore <id>` or pick another id.
- A `model` missing from the instance catalog → a warning; the instance default runs.

## See also
- [`tool-yaml.md`](tool-yaml.md) — author the custom SQL tools
- [`introspection.md`](introspection.md) — explore the schema first, with `ixora explore`
- [`hardening.md`](hardening.md) — probe-test after applying
