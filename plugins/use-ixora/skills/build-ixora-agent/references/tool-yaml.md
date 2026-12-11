# SQL tool YAML

A tool is a named, parameterized statement that the agent calls by name. Each tool runs on one source, and its `type` must match that source's type. The instance checks every tool's shape on each `ixora agents diff` and `apply`; `ixora explore -c <conn> tool` runs it.

## The fields every tool has

| Field | Holds |
|---|---|
| `type` | `ibmi-sql` on an `ibmi` source, `postgres-sql` on `postgres`, `mysql-sql` on `mysql`, `sqlite-sql` on `sqlite`. Other Toolbox types use Toolbox's own tool type for that source. |
| `source` | A key of the manifest's `sources:`. A tool in a tool file names it too. |
| `description` | What the tool returns and when to use it. The model reads this to pick the tool. |
| `statement` | The SQL. |
| `parameters` | A list of objects, each with `name`, `type` and `description`. |
| `confirm` | `true` for a tool that changes data: the run pauses for the user's approval before it runs. |

The tool's name is its key under `tools:` and matches `^[a-zA-Z][a-zA-Z0-9_]{0,63}$`. Do not write `name` or `kind`; Ixora sets them.

## Placeholders by type

| Type | Placeholder | Example |
|---|---|---|
| `ibmi-sql` | `:name`, matching a parameter's name | `WHERE WORKDEPT = :department_id` |
| `postgres-sql` | `$1`, `$2`, … in parameter order | `WHERE status = $1` |
| `mysql-sql` | `?`, in parameter order | `WHERE status = ?` |
| `sqlite-sql` | `?`, in parameter order | `WHERE sku = ?` |

A Toolbox tool binds its parameters by position, so their order in `parameters` must match the placeholders. Cast a string where the database needs another type (`$1::date` on Postgres).

## A Toolbox tool (Postgres, MySQL, SQLite)

```yaml
# tools/orders.yaml
tools:
  orders_by_status:
    type: postgres-sql
    source: shop
    description: Orders with one status, newest first.
    statement: |
      SELECT id, customer_id, order_date, status
        FROM orders
       WHERE status = $1
       ORDER BY order_date DESC
       LIMIT $2
    parameters:
      - { name: status, type: string, description: "Order status, such as shipped or cancelled" }
      - { name: limit, type: integer, description: "Number of orders to return, such as 20" }
```

Toolbox parses a tool's own fields only when its source starts, and the instance starts it for `explore tool` and for a run. A field Toolbox does not know therefore passes diff and fails at `explore tool` with `RUNTIME_TOOLBOX_UNAVAILABLE` and Toolbox's parse error.

- Parameter `type` is `string`, `integer`, `float`, `boolean` or `array`. Every parameter needs a `description`.
- Quote a description that contains a comma, a colon or a `#` inside a flow mapping (`{ … }`). Unquoted, `{ description: Order status, such as shipped }` splits at the comma, and Toolbox reports `unknown field "such as shipped"`.
- A Toolbox tool returns its rows only. To show which login a source runs as, add a `whoami` tool: `SELECT session_user AS login` on Postgres, `SELECT CURRENT_USER() AS login` on MySQL.

## An IBM i tool (`ibmi-sql`)

```yaml
tools:
  active_jobs:
    type: ibmi-sql
    source: system
    description: Active jobs in one subsystem, highest CPU first.
    statement: |
      SELECT JOB_NAME, AUTHORIZATION_NAME, CPU_TIME
        FROM TABLE(QSYS2.ACTIVE_JOB_INFO(SUBSYSTEM_LIST_FILTER => :subsystem)) X
       ORDER BY CPU_TIME DESC
       FETCH FIRST :limit ROWS ONLY
    parameters:
      - { name: subsystem, type: string, required: true, description: "Subsystem name, such as QBATCH" }
      - { name: limit, type: integer, default: 50, min: 1, max: 500, description: "Rows to return" }
```

An `ibmi-sql` tool follows the platform's `sql-tools-config` schema (a snapshot is in [`../assets/sql-tools-config.schema.json`](../assets/sql-tools-config.schema.json)). The instance validates it on diff, so diff reports these mistakes:

- `parameters` is a list of objects, each with at least `name` and `type`.
- `type` is lowercase: `string`, `boolean`, `integer`, `float`, or `array`. `number` is invalid.
- Numeric bounds are `min` and `max`, not `minimum` and `maximum`. String and array bounds are `minLength` and `maxLength`.
- `profile:` and `security:` are refused. A tool runs on its `source`, and a tool that changes data sets `confirm: true`.
- `sensitive: true` on a parameter masks its value as `********` in the logs and in the stored record of the run that passed it. Use it for every secret a tool takes.
- Qualify every object (`QSYS2.ACTIVE_JOB_INFO`, `ORDLIB.ORDHDR`). Diff warns about unqualified names, and on a source with `requires`, about objects it does not declare.

What only a run catches, so `explore tool` finds it:

- A `:name` placeholder with no declared parameter fails with `no value for parameter ':name'`.
- A `default` is converted to the declared type when the tool runs, so write it in that type: `50`, not `"50"`.
- An `array` parameter's items bind as strings unless it sets `itemType`.

## Tool files

A tool file holds only a `tools:` mapping, in the same shape as the manifest's `tools:`, and each tool names its `source`. List the file under `tool_files` (a path inside the manifest's folder). It holds no `sources:` block, host or credential, and no YAML anchors. A tool defined in two places is refused. An error names where the tool came from: `tool_files[tools/orders.yaml]: …` or `tools.<name>…`.

## Writes

A tool that changes data sets `confirm: true`, and runs on a source whose connection's login is allowed to make that change. Give it a source of its own on a read-write login, and keep the read tools on a read-only one.

- On IBM i, a tool whose statement is not one SELECT, WITH, or VALUES (a `CALL` that only reads included) must set `confirm: true`; apply warns otherwise. Prefer a stored procedure, with `EXECUTE` on it in the source's `requires`; [ibmi.md](ibmi.md) explains procedures that adopt their owner's authority.
- `explore tool` refuses a `confirm: true` tool. Test a write in the verify run, where it pauses for the user (SKILL.md, Verify). `ixora agents call` runs a Toolbox write at once without a pause, so do not use it to test a write.
