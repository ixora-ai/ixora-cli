# `ixora explore`

Reads the IBM i through the instance as one of your own [connections](connections.md): its user profile, JDBC options, and library list. The password stays in the instance's vault; the CLI never sees it. Exploration is read-only whatever the connection's `access` allows, and it works the same on a laptop stack and on a remote instance. It is how you build an agent's SQL tools against the schema, and the authority, the agent will run with.

The host `ibmi` CLI is a separate tool with its own sign-ons. It is unchanged, and `ixora explore` does not use it.

```bash
ixora explore [-c, --connection <name>] <command>
  schemas [--filter <pattern>]
  tables <schema>
  columns <schema> <table>
  related <library> <file> [--type <type>]
  describe <schema.object> [--type <type>]
  validate [--] <statement>
  sql [--limit <n>] [--] <statement>
  services [--filter <pattern>]
  tool <name> <manifest|dir> [--param <name=value>]... [--limit <n>]
```

---

## Choosing the connection

`-c` takes a connection name or ID, before or after the command (`ixora explore -c devuser@acmedev tables ORDLIB` or `ixora explore tables ORDLIB -c devuser@acmedev`). Without `-c`, the command explores as your [default connection](connections.md#default-name----clear); with no default it exits `1` and says how to set one.

You explore only as your own connections, admins included: naming another user's connection (`<owner>/<name>`) is refused. Connection names resolve per instance, so pass the same `--instance` to every command of a build.

---

## Commands

| Command | What it does |
|---|---|
| `schemas [--filter <pattern>]` | List schemas, Q* and SYS* included, at most 100. `--filter` is a SQL LIKE pattern, e.g. `'ORD%'` |
| `tables <schema>` | List the tables, views, and physical files in a schema, at most 100 |
| `columns <schema> <table>` | List a table's columns (`QSYS2.SYSCOLUMNS2`) |
| `related <library> <file> [--type <type>]` | List the objects that depend on a file: indexes, views, triggers, keys (`SYSTOOLS.RELATED_OBJECTS`). `--type` keeps one kind, e.g. `INDEX`, `VIEW`, `TRIGGER`, `FOREIGN KEY` |
| `describe <schema.object> [--type <type>]` | Print the DDL of a qualified object (`QSYS2.GENERATE_SQL`). `--type`: `TABLE` (default), `VIEW`, `INDEX`, `PROCEDURE`, `FUNCTION`, … |
| `validate [--] <statement>` | Parse a statement with the connection's naming and list the objects it references. Nothing runs, and it does not check that the objects exist |
| `sql [--limit <n>] [--] <statement>` | Run one read-only statement: SELECT, WITH, or VALUES (default 100 rows) |
| `services [--filter <pattern>]` | List IBM i SQL services (`QSYS2.SERVICES_INFO`). `--filter` is a LIKE pattern on the upper-case `SERVICE_NAME`, e.g. `'ACTIVE_JOB%'` |
| `tool <name> <manifest\|dir> [--param <name=value>]... [--limit <n>]` | Run one SQL tool from an agent manifest, read-only, with its parameters bound as the agent binds them ([below](#testing-a-tool-before-apply)) |

```bash
ixora explore -c devuser@acmedev tables ORDLIB
ixora explore -c devuser@acmedev columns ORDLIB ORDHDR
ixora explore -c devuser@acmedev describe ordlib.ordhdr
ixora explore -c devuser@acmedev validate -- 'SELECT * FROM ORDLIB.ORDHDR'
ixora explore -c devuser@acmedev sql --limit 5 -- 'SELECT ORDNO, STATUS FROM ORDLIB.ORDHDR'
```

**A statement that starts with `-`.** Commander reads any argument that starts with `-` as an option, so a statement that opens with a `-- comment` (common in a tool's YAML) needs `--` before it, with every option before the `--`: `ixora explore -c <conn> sql --limit 5 -- 'SELECT …'`. Writing `--` before any statement is always safe.

**Quoting a statement.** Inside single quotes the shell changes nothing, so a statement with no apostrophe (`'`) can be single-quoted, as above. A statement with string literals (`'H'`) cannot, and inside double quotes `$` starts an expansion (`MYLIB.CUST$MST` reaches the IBM i as `MYLIB.CUST`, which then fails with `SQL0204`) and `"` ends the string. Pass a statement with string literals, or any pasted from a tool's YAML, from a file; the shell does not expand the output of `$(cat …)`:

```bash
cat > stmt.sql <<'SQL'
SELECT "Name", CUSNO FROM MYLIB.CUST$MST WHERE STATUS = 'H'
SQL
ixora explore -c devuser@acmedev sql --limit 5 -- "$(cat stmt.sql)"
```

---

## What read-only means

- The explore job opens with the connection's JDBC options, except that `access` is at most `read call` (`all` becomes `read call`).
- `sql` and `tool` accept one SELECT, WITH, or VALUES statement. They refuse `CALL`, a second statement, a data-change table reference (`FINAL TABLE`, `NEW TABLE`, `OLD TABLE`), and the routines that act outside the query: `QCMDEXC`, the HTTP functions, `SEND_EMAIL`, `GENERATE_SPREADSHEET`, `GENERATE_PDF`, `IFS_RENAME`, `IFS_UNLINK`, `RECEIVE_DATA_QUEUE*`, `REMOVE_USER_INDEX_ENTRY`, `MQSEND`, `MQRECEIVE*`, `REPLY_INQUIRY_MESSAGES`, `CHANGE_USER_PROFILE`, and `ADD`/`CHANGE`/`REMOVE_VALIDATION_LIST_ENTRY`. They also refuse `NEXT VALUE FOR` and `U&"…"` identifiers. A refusal is an `ok: false` result with `PREFLIGHT_READ_ONLY_VIOLATION`.

That list is a guardrail against mistakes while building an agent, not a complete list of routines with side effects: the connection's user profile and its authority are the real limit. A missing object (`SQL0204`) or authority (`SQL0551`) is exactly what an agent on that connection will hit.

Each request that reaches the connection reads the stored password, which the instance records in its vault audit as purpose `explore`.

---

## Output

In a terminal, the rows print as a table, followed by one line on stderr that names the profile the statement ran as, the connection, the row count, and the time:

```
$ ixora explore -c devuser@acmedev tables ORDLIB
┌──────────────┬────────────┬────────────┬───────────────┬─────────────┬──────────────┐
│ TABLE_SCHEMA │ TABLE_NAME │ TABLE_TYPE │ TABLE_TEXT    │ NUMBER_ROWS │ COLUMN_COUNT │
├──────────────┼────────────┼────────────┼───────────────┼─────────────┼──────────────┤
│ ORDLIB       │ ORDDTL     │ T          │ Order lines   │ 8810        │ 9            │
│ ORDLIB       │ ORDHDR     │ T          │ Order headers │ 1204        │ 14           │
└──────────────┴────────────┴────────────┴───────────────┴─────────────┴──────────────┘
DEVUSER@ACMEDEV via devuser@acmedev · 2 rows · 84 ms
```

The line ends with `· truncated at <n> rows` when more rows exist. `describe` prints the DDL as it is, with no row count. `validate` prints the referenced objects and a reminder that it only parses.

| Format | Output |
|---|---|
| table (a terminal) | rows and the footer, as above |
| `-o json`, or piped | the result exactly as the instance returns it: `{ok, command, data, meta, ixora}`, where `meta` carries `ran_as`, `connection`, `via: "explore"`, `rows`, and `truncated` |
| `--json A,B` | only those fields of each row (`validate`: of each referenced object; `describe`: of the DDL object) |

A statement the instance refuses or Db2 rejects prints `Error: <CODE>: <message>` (table) or the `ok: false` result (JSON), for example `SQL_ERROR` with `details.sql_state` `42704` (not found) or `42501` (not authorized).

Exit codes: `0` when the statement ran; `1` for an `ok: false` result, an unknown or foreign connection, a bad manifest or tool, or a bad argument; `2` for a system fault (instance unreachable, server error).

---

## Limits

- `schemas` and `tables` list at most 100 rows; the footer says `truncated at 100 rows` when there are more. Narrow `schemas` with `--filter`, or query `QSYS2.SYSTABLES` with `explore sql`.
- `validate` only parses, with the connection's naming (`*SYS` under `naming=system`, so `LIB/FILE` works there, else `*SQL`). An empty list can mean the statement does not parse. `sql` and `tool` run the statement and are the real check.
- `describe` needs a qualified `SCHEMA.OBJECT` (an unqualified name would be read from `QSYS2`, not from the connection's library list) and a connection whose `access` is `read call` or `all`: `GENERATE_SQL` is a `CALL`, which `read only` refuses (`SQL_ERROR` `42505`).
- `describe` and `related` upper-case each name unless you write it in double quotes (`ORDLIB."MixedCase"` sends `ORDLIB.MixedCase`). `tables` and `columns` fold case on the server.
- `sql` and `tool` return 100 rows unless `--limit` says otherwise, and at most the instance's `IBMI_MAX_ROWS` (default 1000).
- A request waits at most 10 seconds for one of the connection's two explore jobs, then answers `RUNTIME_MAPEPIRE_TIMEOUT`. A statement times out after the instance's tool timeout (30 seconds by default). A result over 1000 rows or DDL lines can take longer than the CLI's default request timeout: raise it with `--timeout <seconds>`.

---

## Testing a tool before apply

`tool` runs one SQL tool from the manifest you are about to apply, as the connection its slot will use:

```bash
ixora explore -c ohinspect@acmedev tool holds_by_customer ./order-holds --param customer=ACME --limit 5
```

- `<manifest|dir>` is the argument `ixora agents apply` takes. The CLI sends the manifest's `tools` block and the `tools.ibmi_files` texts, so the instance tests the definition apply would send. A name the manifest does not define is refused, even when a built-in tool has that name.
- `--param <name>=<value>` sets one parameter the tool declares (repeatable; a repeated name keeps the last value; an undeclared name is refused as `unknown parameter(s)`). Values are sent as strings and the declared `type` converts them. A parameter declared `type: array` takes a JSON list: `--param ids='["A","B"]'`.
- `--limit <n>` caps the rows returned. It is not the tool's own `limit` parameter, if it declares one: pass that as `--param limit=<n>`.
- The tool runs as `-c`; its `profile:` is ignored.
- A write tool (`security.readOnly: false`), a disabled tool (`enabled: false`), and a statement that starts with `CALL` are refused. Test those with the agent's verify run, without `--bypass-confirmations`: the run pauses at the write tool and you approve it with `ixora agents continue <run_id> --confirm`. With `--bypass-confirmations` the write runs unasked.
