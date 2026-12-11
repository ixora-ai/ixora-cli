# `ixora explore`

Reads a database through the instance as one of your [connections](connections.md). On an IBM i connection it reads with the connection's user profile, JDBC options, and library list; on a Postgres, MySQL, SQLite, or other Toolbox connection it reads with the connection's login. Use it to build an agent's SQL tools against the schema and the authority the agent will run with.

Most of this page describes IBM i connections. [On a Toolbox connection](#on-a-toolbox-connection) says what differs on the other types.

- On an IBM i connection, exploration is read-only whatever the connection's `access` allows: the instance caps `access` at `read call` and accepts only SELECT, WITH, and VALUES ([What read-only means on IBM i](#what-read-only-means-on-ibm-i)).
- On a Toolbox connection, `sql` has no statement gate and runs whatever the login's grants allow. A `read_only` postgres or mysql connection starts each session read-only and a `read_only` sqlite file opens read-only, but those are defaults, not limits. `tool` refuses a manifest tool marked `confirm: true` on every type.
- The password stays in the instance's vault. The CLI never sees it.
- It works the same on a local instance and on a remote one.
- It does not use the host `ibmi` CLI, which keeps its own sign-ons.

```bash
ixora explore [-c, --connection <name>] <command>
  schemas [--filter <pattern>]
  tables [schema]
  columns <schema> <table>
  related <library> <file> [--type <type>]
  describe <schema.object> [--type <type>]
  validate [--] <statement>
  sql [--limit <n>] [--] <statement>
  services [--filter <pattern>]
  tool <name> <manifest> [-p, --param <name=value>]... [--params <json>] [--limit <n>]
```

---

## Choosing the connection

- `-c` takes a connection name or ID. It works before or after the command: `ixora explore -c devuser@acmedev tables ORDLIB` or `ixora explore tables ORDLIB -c devuser@acmedev`.
- `-c` is required. Without it, the command sends nothing and exits `1` with `Name a connection: ixora explore -c <connection> …`.
- You explore as your own personal connections or as an instance connection. Only its owner explores a personal connection, admins included: an admin who names another user's connection (`<owner>/<name>`) gets `403 connection_not_owned`, and for a member it is `404 connection_not_found`. Only an admin explores a `sqlite` connection.
- Connection names resolve per instance. Pass the same `--instance` to every command while you build an agent.

---

## Commands

| Command | What it does |
|---|---|
| `schemas [--filter <pattern>]` | List schemas, `Q*` and `SYS*` included, at most 100. `--filter` is a SQL LIKE pattern, such as `'ORD%'` |
| `tables [schema]` | List the tables in a schema, or in every schema the login may read. On IBM i it lists views and physical files too, at most 100, and the schema is required |
| `columns <schema> <table>` | List a table's columns (`QSYS2.SYSCOLUMNS2`) |
| `related <library> <file> [--type <type>]` | List the objects that depend on a file: indexes, views, triggers, keys (`SYSTOOLS.RELATED_OBJECTS`). `--type` keeps one kind, such as `INDEX`, `VIEW`, `TRIGGER`, `FOREIGN KEY`, `LOGICAL FILE` |
| `describe <schema.object> [--type <type>]` | Print the DDL of a qualified object (`QSYS2.GENERATE_SQL`). `--type`: `TABLE` (default), `VIEW`, `INDEX`, `PROCEDURE`, `FUNCTION`, … |
| `validate [--] <statement>` | Parse a statement with the connection's naming and list the objects it references. Nothing runs, and it does not check that the objects exist |
| `sql [--limit <n>] [--] <statement>` | Run one read-only statement: SELECT, WITH, or VALUES. Returns 100 rows by default |
| `services [--filter <pattern>]` | List IBM i SQL services (`QSYS2.SERVICES_INFO`). `--filter` is a LIKE pattern on the upper-case `SERVICE_NAME`, such as `'ACTIVE_JOB%'` |
| `tool <name> <manifest> [--param <name=value>]... [--limit <n>]` | Run one SQL tool from an agent manifest, of any source type, with its parameters bound as the agent binds them. A `confirm: true` tool is refused ([below](#testing-a-tool-before-apply)) |

```bash
ixora explore -c devuser@acmedev tables ORDLIB
ixora explore -c devuser@acmedev columns ORDLIB ORDHDR
ixora explore -c devuser@acmedev describe ordlib.ordhdr
ixora explore -c devuser@acmedev validate -- 'SELECT * FROM ORDLIB.ORDHDR'
ixora explore -c devuser@acmedev sql --limit 5 -- 'SELECT ORDNO, STATUS FROM ORDLIB.ORDHDR'
```

The same commands read a Postgres, MySQL, or SQLite connection; [On a Toolbox connection](#on-a-toolbox-connection) lists which ones each type has:

```bash
ixora explore -c shop_ro tables public
ixora explore -c shop_ro columns public orders
```

### Passing a statement

- **Put `--` before the statement, with every option before it.** The CLI reads any argument that starts with `-` as an option, so a statement that opens with a `-- comment` (common in a tool's YAML) fails without it. `--` is always safe.
- **Single-quote a statement with no apostrophe.** Inside single quotes the shell changes nothing.
- **Pass a statement with string literals from a file.** A literal such as `'H'` cannot sit inside single quotes. Inside double quotes, `$` starts a shell expansion (`MYLIB.CUST$MST` reaches the IBM i as `MYLIB.CUST` and fails with `SQL0204`), and `"` ends the string. The shell does not expand the output of `$(cat …)`:

```bash
cat > stmt.sql <<'SQL'
SELECT "Name", CUSNO FROM MYLIB.CUST$MST WHERE STATUS = 'H'
SQL
ixora explore -c devuser@acmedev sql --limit 5 -- "$(cat stmt.sql)"
```

---

## On a Toolbox connection

A connection of any type but `ibmi` runs on a Toolbox process that the instance keeps for exploring that connection, through the type's built-in tools. The result has the same shape as on IBM i, so the output below applies to every type.

| Command | postgres | mysql | sqlite | other types |
|---|---|---|---|---|
| `schemas` | The schemas (`list_schemas`) | The databases (`SHOW DATABASES`) | Refused with `explore_op_unsupported` | The type's `list_schemas` tool where it has one: shaped and filtered as on postgres when the tool is Postgres's own kind (`alloydb-postgres`, `cloud-sql-postgres`), else its rows as the tool returns them (`bigtable`); else `explore_op_unsupported` |
| `tables [schema]` | `list_tables`, kept to the schema when you name one | The same | The same; the schema is `main` | `list_tables` where the type has it; a row of another shape comes back as the tool returns it |
| `columns <schema> <table>` | `information_schema.columns` | The same | `pragma_table_info`; any schema name, such as `main` | Refused with `explore_op_unsupported` |
| `sql` | `execute_sql` | `execute_sql` | `execute_sql` | The type's read-only execute-sql tool when it has one (Spanner's `execute_sql_readonly`), else `execute_sql`; refused with `explore_op_unsupported` when it has neither |
| `tool` | One tool of the manifest | The same | The same | The same |

Which built-in tools a type has comes from its prebuilt toolset in MCP Toolbox. A type without one has only `tool`, which runs a tool of your manifest.

`tables` lists what the type's Toolbox `list_tables` tool lists, and on Postgres, MySQL, and SQLite that tool lists no views. List the views with `sql`: `SELECT table_schema, table_name FROM information_schema.views` on Postgres and MySQL, and `SELECT name FROM sqlite_master WHERE type = 'view'` on SQLite.

```bash
ixora explore -c shop_ro tables public
ixora explore -c shop_ro sql -- 'SELECT count(*) FROM orders'
```

- `describe`, `related`, `validate`, and `services` are IBM i only. On another type they print the server's `explore_ibmi_only` message with `Where this connection's type has execute_sql, use: ixora explore -c <connection> sql '<statement>'`, and exit `1`.
- A schema or table name that goes into a fixed query must be a plain identifier (letters, digits, `_` and `$`), else `422 invalid_identifier`.
- `sql` has no statement gate. It runs whatever the login's grants allow. On a `read_only` postgres or mysql connection the session starts read-only, so a write fails with the database's read-only transaction error, and a `read_only` sqlite file opens with `mode=ro`, but those settings are defaults and not limits. On any other type Ixora sets nothing, and only the login's or identity's grants, or the type's own read-only field, bound what `sql` can do.
- Only an admin explores a `sqlite` connection (`403 sqlite_admin_only`).
- Only an admin explores a connection whose type signs in as the instance's cloud identity, such as `bigquery`, or a `redis` or `valkey` connection with `useGCPIAM` set to anything but `false` (`403 source_admin_only`).

---

## What read-only means on IBM i

- The explore job opens with the connection's JDBC options, except that `access` is at most `read call`: `all` becomes `read call`.
- `sql` and `tool` accept one SELECT, WITH, or VALUES statement. They refuse:
  - `CALL`, a second statement, and data-change table references (`FINAL TABLE`, `NEW TABLE`, `OLD TABLE`);
  - routines that act outside the query: `QCMDEXC`, the HTTP functions, `SEND_EMAIL`, `GENERATE_SPREADSHEET`, `GENERATE_PDF`, `IFS_RENAME`, `IFS_UNLINK`, `RECEIVE_DATA_QUEUE*`, `REMOVE_USER_INDEX_ENTRY`, `MQSEND`, `MQRECEIVE*`, `REPLY_INQUIRY_MESSAGES`, `CHANGE_USER_PROFILE`, and `ADD`/`CHANGE`/`REMOVE_VALIDATION_LIST_ENTRY`;
  - `NEXT VALUE FOR` and `U&"…"` identifiers.
- A refusal is an `ok: false` result with the code `PREFLIGHT_READ_ONLY_VIOLATION`.

The refused list guards against mistakes while you build an agent. It is not a complete list of routines with side effects: the user profile's authority is the real limit. A missing object (`SQL0204`) or missing authority (`SQL0551`) is exactly what an agent on that connection will hit.

Each request that reaches the connection reads the stored password. The instance records the read in its vault audit with the purpose `explore`.

---

## Output

In a terminal, rows print as a table. A dim line on stderr then names the profile the statement ran as, the connection, the row count, and the time:

```text
$ ixora explore -c devuser@acmedev tables ORDLIB
  TABLE_SCHEMA   TABLE_NAME   TABLE_TYPE   TABLE_TEXT      NUMBER_ROWS   COLUMN_COUNT
 ─────────────────────────────────────────────────────────────────────────────────────
  ORDLIB         ORDDTL       T            Order lines     8810          9
  ORDLIB         ORDHDR       T            Order headers   1204          14
DEVUSER@ACMEDEV via devuser@acmedev · 2 rows · 84 ms
```

- The line ends with `· truncated at <n> rows` when more rows exist.
- When the instance could not do all that was asked, a `Note:` line follows with its explanation. For example, `tables <schema>` on a database whose table list gives some rows no schema name returns those rows unfiltered, and the note says how many.
- `describe` prints the DDL as is, with no row count.
- `validate` prints the referenced objects and a reminder that it only parses.

| Format | Output |
|---|---|
| Table (a terminal) | Rows, then the line above |
| `-o json`, or piped | The instance's result as is: `{ok, command, data, meta, ixora}`. `meta` carries `ran_as`, `connection`, `via: "explore"`, `rows`, `truncated`, and `note` when there is one |
| `--json A,B` | Only those fields of each row (`validate`: of each referenced object; `describe`: of the DDL object) |

A statement the instance refuses or Db2 rejects prints `Error: <CODE>: <message>` in a table, or the `ok: false` result in JSON. For example, `SQL_ERROR` with `details.sql_state` `42704` (not found) or `42501` (not authorized).

Exit codes:

- `0`: the statement ran.
- `1`: an `ok: false` result, an unknown or foreign connection, a bad manifest or tool, or a bad argument.
- `2`: a system fault, such as an unreachable instance or a server error, or an `ok: false` result with `RUNTIME_TOOLBOX_AT_CAPACITY` or `RUNTIME_TOOLBOX_UNAVAILABLE`, because the instance's Toolbox process is busy or did not start.

---

## Limits

- `schemas` and `tables` list at most 100 rows, and the line says `truncated at 100 rows` when there are more. Narrow `schemas` with `--filter`, or query `QSYS2.SYSTABLES` with `explore sql`.
- `validate` only parses, with the connection's naming: `*SYS` under `naming=system` (so `LIB/FILE` works), else `*SQL`. An empty list can mean the statement does not parse. `sql` and `tool` run the statement and are the real check.
- `describe` needs a qualified `SCHEMA.OBJECT`: an unqualified name is read from `QSYS2`, not from the connection's library list. It also needs `access` of `read call` or `all`, because `GENERATE_SQL` is a `CALL` that `read only` refuses (`SQL_ERROR` `42505`).
- `describe` and `related` upper-case each name unless you double-quote it (`ORDLIB."MixedCase"` sends `ORDLIB.MixedCase`). `tables` and `columns` fold case on the server.
- `sql` and `tool` return 100 rows unless `--limit` says otherwise, and at most the instance's `IBMI_MAX_ROWS` (default 1000).
- Each connection has two explore jobs. A request waits at most 10 seconds for a free one, then fails with `RUNTIME_MAPEPIRE_TIMEOUT`.
- You have at most 4 explore requests open at once, your service accounts' included, each until its response has been read. Another fails with `429 rate_limited` and exits `1`.
- A result too large for the instance to hold (about 64 MiB once parsed) fails with `RUNTIME_RESULT_TOO_LARGE`. Ask for fewer columns or rows. When `details.retry_later` is `true`, the instance's result memory is in use: run the statement again later.
- A statement times out after the instance's tool timeout, `MCP_TOOL_TIMEOUT_SECONDS` (default 30).
- A result over 1000 rows or DDL lines can take longer than the CLI's 60-second request timeout. Raise it with `--timeout <seconds>`.

---

## Testing a tool before apply

`tool` runs one SQL tool from the manifest you are about to apply, as the `-c` connection. The tool's source type must be the connection's type (`400 source_type_mismatch` otherwise):

```bash
ixora explore -c devuser@acmedev tool holds_by_customer ./order-holds --param customer=ACME --limit 5   # IBM i
ixora explore -c shop_ro tool orders_by_status ./order-status --param status=open --limit 5           # Postgres
```

- `<manifest>` is the manifest file or folder, as `ixora agents apply` takes it. The CLI finds the tool in the manifest's `tools` or in one of its `tool_files`. It sends the tool's document without its `source`, with the type of the source it names; an `ibmi-sql` tool's source must be an `ibmi` source.
- The tool must be defined in the manifest; otherwise the CLI names the tools it defines and exits `1`. A Toolbox tool whose `source` is not a declared source of the manifest is refused before any request.
- On a Toolbox connection the tool runs on a process of its own, which stops after the call. Toolbox does not convert values, so a value that reads as JSON (`3`, `true`, `["A"]`) is sent typed, except for a parameter the tool declares as `string`. `--params '<json object>'` sets every parameter at once, and each `--param` overrides its key.
- The request may hold 4 MiB (`413 request_too_large` otherwise). The manifest's `tools` and files have the [manifest limits](agents.md#manifest-limits), and the `--param` values 64 KiB as JSON.
- `--param <name>=<value>` sets one parameter the tool declares. It is repeatable, and a repeated name keeps the last value. An undeclared name is refused as `unknown parameter(s)`.
- On IBM i, values are sent as strings, and the declared `type` converts them. A `type: array` parameter takes a JSON list: `--param ids='["A","B"]'`.
- `--limit <n>` caps the rows returned. It is not the tool's own `limit` parameter; pass that as `--param limit=<n>`.
- The tool runs as the `-c` connection, whatever its `source:` names.
- A tool that changes data (`confirm: true`), a disabled tool (`enabled: false`), and on IBM i a statement that starts with `CALL` are refused.

To test a write tool, use the agent's verify run without `--bypass-confirmations`. The run pauses at the write tool, and you approve it with `ixora agents continue <run_id> --confirm`. With `--bypass-confirmations`, the write runs without asking.
