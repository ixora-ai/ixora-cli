# SQL tool YAML

The instance validates every custom tool on each `ixora agents diff` and `apply`, against the platform's `sql-tools-config` schema (a snapshot is in [`../assets/sql-tools-config.schema.json`](../assets/sql-tools-config.schema.json)). The validator is the source of truth: write the tool, diff it, and fix what the instance reports.

A custom tool is a named, parameterized statement the agent calls by name. Read-only tools run through `run_tool` without a confirmation pause. The built-in IBM i tools on the `tools.profile` agent profile (`validate_and_run_sql`, `run_cl`, `list_schemas`, and others) handle free-form work, so custom tools are for the domain queries the agent should get right every time.

## Two places to put a tool

Inline, `tools.ibmi` in the manifest is a mapping keyed by tool name:

```yaml
# agent.yaml
tools:
  ibmi:
    active_jobs:
      profile: inspect               # the agent profile it runs under; omit when the agent has one
      description: "What it returns and when to use it (the model reads this to pick the tool)"
      statement: |
        SELECT JOB_NAME, SUBSYSTEM, CPU_TIME
        FROM   TABLE(QSYS2.ACTIVE_JOB_INFO(SUBSYSTEM_LIST_FILTER => :subsystem))
        FETCH FIRST :limit ROWS ONLY
      parameters:                     # a list of objects
        - { name: subsystem, type: string,  required: true }
        - { name: limit,     type: integer, default: 50, min: 1, max: 500 }
      security:
        readOnly: true
```

In a file, the same mapping sits under a top-level `tools:` key, and the manifest lists the file in `tools.ibmi_files` (a path inside the manifest's folder). Apply sends the file with the manifest, and the instance merges it into `tools.ibmi`:

```yaml
# tools/jobs.yaml
tools:
  active_jobs:
    description: Active jobs on the system
    statement: SELECT JOB_NAME FROM TABLE(QSYS2.ACTIVE_JOB_INFO()) X FETCH FIRST :limit ROWS ONLY
    parameters:
      - { name: limit, type: integer, default: 10, min: 1, max: 100 }
    security: { readOnly: true }
```

A tool names no host or credentials: there is no `sources:` block and no `source:` key.

## Mistakes the validator reports

- Both forms are a mapping keyed by tool name, not a list of `- name: my_tool` items.
- The SQL field is `statement`, not `sql`. Every tool needs a `description`, and a tool without a `statement` fails with `tools: '<name>' has no statement.`
- `profile:` must name a declared agent profile. On an agent with several, a tool without `profile:` uses `tools.profile`; with neither it is refused.
- `parameters` is a list of objects, each with at least `name` and `type`.
- `type` is lowercase: `string`, `boolean`, `integer`, `float`, or `array`. `number` is invalid.
- Numeric bounds are `min` and `max`, not `minimum` and `maximum`. String and array bounds are `minLength` and `maxLength`.
- `sensitive: true` on a parameter marks its value as a secret, such as a password or a key: once the tool runs, the value is masked as `********` in the logs and in the stored record of the run that passed it. Traces are masked on a best-effort basis, and the session record and other runs keep the value as typed. A value over 1,024 characters is not masked. Use it for every secret a tool takes.
- Qualify every object (`QSYS2.ACTIVE_JOB_INFO`, `ORDLIB.ORDHDR`). Diff warns about unqualified names, and on an agent profile with `requires`, objects it does not declare.

An error names its source: `tools.ibmi_files[tools/jobs.yaml]: …` for a file, `tools.ibmi.<name>…` for an inline tool.

## What only a run catches

Diff checks the tool's shape, not how values bind, so `explore tool` is what finds these:

- A `:name` placeholder with no declared parameter fails when the tool runs: `no value for parameter ':name'`.
- A `default` is converted to the declared type when the tool runs, so one that cannot convert (`"all"` on an `integer`) fails then. Write it in the declared type: `50`, not `"50"`.
- An `array` parameter's items bind as strings unless it sets `itemType`.

## Writes

A tool that changes data sets `security: { readOnly: false }` (SKILL.md, Gotchas, says how it runs and what SQL access level it needs). So does any tool whose statement is not one SELECT, WITH, or VALUES, such as a `CALL` that only reads: `run_tool` refuses it on every connection, and `apply` warns about it. Prefer a stored procedure on an agent profile of its own, with `EXECUTE` on it in that agent profile's `requires`; [profiles.md](profiles.md) explains procedures that adopt their owner's authority. `explore tool` refuses write tools, so a write is tested in the verify run (SKILL.md, Verify).
