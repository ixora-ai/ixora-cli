# The agent manifest — `.agent.yaml` (v1)

> The three definition verbs that take a manifest (`create` / `apply` / `update`) read the same **v1 manifest**: a YAML mapping (`-f <file>`, `-f -` for stdin, or a piped file) or `--flag` overrides. The CLI validates it client-side and resolves local file references, sends it to `POST /components:compile`, and writes the compiled result through AgentOS's native `/components` routes. (`delete` just takes an id.) Treat the CLI as source of truth — `ixora agents create --help`, and `ixora agents init` for a starter file.

## The full manifest

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/ibmi-agi/ixora/main/docs/schemas/agent-manifest.v1.schema.json
apiVersion: ixora/v1                 # optional; only ixora/v1 today
kind: Agent                          # optional; only "Agent" today
id: active-jobs-monitor              # stable id — pin it (apply needs one; create may omit it and let AgentOS mint a slug)
name: Active Jobs Monitor
description: Monitors active jobs and long-running SQL on IBM i
model: anthropic:claude-sonnet-4-6   # ALWAYS "provider:id" — never a bare name
instructions: |                      # or {file: ./instructions.md} — resolved relative to the manifest
  You are an IBM i operations assistant. Prefer named SQL tools; fall back to
  validate_and_run_sql only when no named tool fits.
tools:
  toolsets: [daily_health, db_performance]   # curated bundles — `ixora agents toolsets list`
  ibmi:                              # optional custom SQL tools, a MAPPING keyed by tool name (see tool-yaml.md)
    long_running_sql:
      source: default
      description: SQL running longer than :seconds seconds
      statement: |
        SELECT JOB_NAME, ELAPSED_TIME FROM TABLE(QSYS2.ACTIVE_JOB_INFO()) X
        WHERE ELAPSED_TIME > :seconds FETCH FIRST :limit ROWS ONLY
      parameters:
        - { name: seconds, type: integer, default: 5,  min: 1 }
        - { name: limit,   type: integer, default: 25, min: 1, max: 200 }
      security: { readOnly: true }
  ibmi_files: [./tools/jobs.yaml]    # optional; each file's `tools:` block is merged into `ibmi` by the CLI
skills: [ibmi, {name: ops-runbook, version: 3}, {path: ./skills/my-skill}]   # platform skills — `ixora agents skills list`; a {path} is pushed first
knowledge: "User Documents"          # optional; attach a knowledge base by DISPLAY name (`ixora knowledge bases`)
learning: true                       # optional; true | false | "<machine name>" — the shared learning machine
db: agentos-db                       # optional; defaults to the primary database
stage: published                     # published (served) or draft (saved, not served). default: published
options:                             # optional raw agno Agent fields, agno's own names (see below)
  num_history_runs: 3
  add_history_to_context: true
metadata: { owner: ops-team }        # optional free-form
```

Valid top-level keys: **`apiVersion, kind, id, name, description, model, instructions, tools, skills, knowledge, learning, db, stage, options, metadata`**. Any other key is **rejected** (a typo like `instructionz` errors with the valid list — not silently dropped). Keys are **snake_case**; `tools` groups `toolsets`, `ibmi`, `ibmi_files`.

## Canonical schema

The manifest has a JSON Schema: `docs/schemas/agent-manifest.v1.schema.json` in the Ixora platform repo, served live at `GET /manifests/schema` on any stack, and vendored into the CLI (the client-side key check reads it). Put the `# yaml-language-server: $schema=…` line above at the top of every manifest for editor completion and inline errors. The server validates the same schema with `extra: forbid` (unknown key → 422) and then checks the platform catalogs (toolset, model, knowledge base, learning machine, skill names → 400 naming the fix).

## What the manifest is — and is not

The manifest is an **input format**. `POST /components:compile` turns it into the AgentOS component config that is actually stored (the same config the in-app Studio agent produces), and `ixora agents … --dry-run` prints exactly that compiled body. Only the compiled config is persisted, so a future manifest schema change never needs a data migration. `apply` compares the compiled config with the component's current version and writes a new version only on a real change, guarded so a concurrent write is a clean error rather than a silent overwrite.

## `options` — agno knobs (history / memory / session)

`options` is an object passed through to the agno `Agent` **under agno's own field names** — agno's docs are the docs. Set only the keys you need; omit to inherit defaults. Common ones:

| Concern | Keys |
|---|---|
| History | `num_history_runs`, `add_history_to_context` |
| Session state | `session_state` (object), `add_session_state_to_context`, `enable_agentic_state` |
| Memory (legacy) | `enable_agentic_memory` **XOR** `update_memory_on_run` — and neither together with top-level `learning` |
| Output | `markdown`, `cache_session` |

From flags, pass `--options '{"num_history_runs":5,"add_history_to_context":true}'` (a JSON object). **Never** put `tools` / `dependencies` / a `db` config-object in `options` — those are server-managed and get ignored with a warning. Learning is the top-level `learning:` key (or `--learning true|false|<name>`), not an option.

## Flags vs. file

Every top-level field has a flag (`--name`, `--id`, `--model`, `--instructions`, `--description`, `--toolsets a,b`, `--skills a,b`, `--knowledge`, `--learning`, `--db`, `--stage`, `--options <json>`); custom tools attach via the repeatable `--ibmi-tools <file>` (merged into `tools.ibmi`). Flags **win** over file fields, so a file + a flag override is a clean way to tweak one value. `update` is a **sparse** merge — only the fields you pass change; it requires at least one.

## Mistakes the CLI / server catch

- `model` must be `provider:id` with both halves non-empty → `Invalid model …`.
- A bad toolset name → `tools.toolsets: unknown toolsets … Available: …`.
- An unknown skill name → `skills: unknown skill '…'; push it with ixora agents skills push <dir>`.
- `update` on a missing id → `not found` (create it first); `create` on an existing id → `already exists. Use apply/update.`; an archived id → `restore it with ixora components restore <id>`.
- `apply` with no `id:` uses a slug of the name and warns — pin `id:` in the file so every apply finds the same component.
- An unknown `knowledge` name → rejected with the list of available bases (`ixora knowledge bases`).
- **Stage:** default `published` (served immediately). `--stage draft` saves without serving — a draft is absent from `ixora agents list` (served only) though present in `ixora components list`; re-apply `--stage published` to serve it.

## See also
- [`tool-yaml.md`](tool-yaml.md) — author the custom SQL tools
- [`introspection.md`](introspection.md) — introspect the schema first, with the container `ibmi`
- [`hardening.md`](hardening.md) — probe-test after creating
