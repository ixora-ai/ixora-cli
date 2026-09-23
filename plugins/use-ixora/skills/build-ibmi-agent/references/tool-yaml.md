# SQL-tool YAML — authoring & validation

> Custom SQL tools are validated against the platform's `sql-tools-config` schema (snapshot at [`../assets/sql-tools-config.schema.json`](../assets/sql-tools-config.schema.json)) by the **instance**, on every `ixora agents diff` and `apply`. **Treat the validator as the source of truth:** write a draft, diff it, fix what the instance reports. This page is the shape and the non-obvious gotchas it catches.

A custom-tool agent's tools are named, parameterized statements the agent calls by name. The agent may also have the built-in IBM i toolkit (`validate_and_run_sql`, `list_schemas`, …) on its `tools.profile` slot, so custom tools are for the *domain* queries. Read-only named tools run via `run_tool` (no confirmation pause); `validate_and_run_sql`, `run_cl`, and write tools (`run_write_tool`) pause for approval.

## Two ways to attach a tool

**Inline in the manifest** — `tools.ibmi:` is a **mapping** keyed by the tool name (the same shape as a file's `tools:` block):

```yaml
# in agent.yaml
tools:
  ibmi:
    active_jobs:
      profile: inspect               # the slot it runs under; omit on a one-slot agent
      description: "What it returns and when to use it (the model reads this to pick it)"
      statement: |
        SELECT JOB_NAME, SUBSYSTEM, CPU_TIME
        FROM   TABLE(QSYS2.ACTIVE_JOB_INFO(SUBSYSTEM_LIST_FILTER => :subsystem))
        FETCH FIRST :limit ROWS ONLY
      parameters:                     # a LIST of objects
        - { name: subsystem, type: string,  required: true }
        - { name: limit,     type: integer, default: 50, min: 1, max: 500 }
      security:
        readOnly: true
```

**From a separate file** — a top-level `tools:` **mapping** keyed by tool name, listed under `tools.ibmi_files:` in the manifest (paths relative to it, inside its folder). `apply` sends each file with the manifest, and the instance merges its block into `tools.ibmi`:

```yaml
# tools/jobs.yaml
tools:
  active_jobs:
    profile: inspect
    description: Active jobs on the system
    statement: SELECT JOB_NAME FROM TABLE(QSYS2.ACTIVE_JOB_INFO()) X FETCH FIRST :limit ROWS ONLY
    parameters:
      - { name: limit, type: integer, default: 10, min: 1, max: 100 }
    security: { readOnly: true }
```

A tool file names no host or credentials — no `sources:` block, no `source:` key. The tool runs on the connection bound to its slot.

## Gotchas the validator catches

- **Both forms are a MAPPING keyed by tool name** — `tools:` (file) or `tools.ibmi:` (manifest), then `  my_tool:` then its keys; **not** a list of `- name: my_tool` items.
- **The SQL field is `statement`** — not `sql`. Every tool needs a **`description`**.
- **`profile:` must name a slot the manifest declares.** On a multi-slot agent a tool without `profile:` uses `tools.profile`; with neither it is refused.
- **`parameters` is a LIST of objects**, not a mapping; each needs at least `name` + `type`.
- **Numeric bounds are `min`/`max`** — not `minimum`/`maximum`.
- **String/array bounds are `minLength`/`maxLength`** (camelCase — yes, inconsistent with `min`/`max`).
- **`type` is lowercase, one of `string|boolean|integer|float|array`.** `number` is invalid → use `integer`/`float`. `type: array` needs `itemType`.
- **`default` must match the declared type** (`50`, not `"50"`).
- **SQL placeholders are `:param_name`** and must match a declared parameter.
- **Qualify every object** (`QSYS2.ACTIVE_JOB_INFO`, `ORDLIB.ORDHDR`) and declare it in the slot's `requires`: diff reports unqualified names and objects `requires` does not list.

## Writes

A tool that changes data sets `security: { readOnly: false }`. The agent can run it only through `run_write_tool`, which pauses for the user to confirm, and only as far as the bound connection's `access` allows (`read call` permits `CALL`; `INSERT`/`UPDATE`/`DELETE` need `access=all`). Prefer a stored procedure on its own slot, with `EXECUTE` on it in that slot's `requires`.

## Test before you apply

Run each tool as the connection its slot will use before you apply:

```bash
cat > <file>.sql <<'SQL'                                                       # the statement, verbatim, in a scratch file
<the tool's exact statement>
SQL
ixora explore -c <conn> validate -- "$(cat <file>.sql)"                        # objects it references -> the slot's `requires`
ixora explore -c <conn> tool <tool> ./<agent-id> --param <name>=<value> --limit 5   # binds and runs it, read-only, as <conn>
ixora agents diff ./<agent-id>                                                 # the instance validates every tool; writes nothing
ixora agents apply ./<agent-id>
```

`validate` takes the statement from a file so that it arrives verbatim: pasted inside `"…"`, a `$` in a name (`CUST$MST`) is expanded away and a `"Delimited"` identifier ends the quotes. `explore tool` reads the tool from the manifest folder you are about to apply (inline under `tools.ibmi`, or from `tools.ibmi_files`), so it tests the definition apply sends and nothing is pasted. Pass each parameter the tool declares with `--param <name>=<value>` (repeatable; an undeclared name is refused). The declared `type` converts the value, and an `array` takes a JSON list: `--param ids='["A","B"]'`. `--limit <n>` caps the rows returned; a tool's own `limit` parameter is `--param limit=<n>`. It ignores `profile:` and runs as `-c`. It refuses a write tool (`readOnly: false`) and a statement that starts with `CALL`: their test is the verify run. For a write tool, run it without `--bypass-confirmations`, so it pauses at the write for the user's approval (`ixora agents continue <run_id> --confirm`); with the flag the write runs unasked. The instance reports a bad tool with a precise path naming its file (`tools.ibmi_files[tools/jobs.yaml]: …`), and a tool with no `statement` as `tools: '<name>' has no statement.`

## See also

- [`manifest.md`](manifest.md) — wiring these tools into an agent, slots, and `requires`
- [`introspection.md`](introspection.md) — explore the real schema first, with `ixora explore`
