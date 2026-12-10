# `ixora explore`

Reads the IBM i through the instance as one of your own [connections](connections.md): its user profile, JDBC options, and library list. Use it to build an agent's SQL tools against the schema and the authority the agent will run with.

- Exploration is read-only, whatever the connection's `access` allows.
- The password stays in the instance's vault. The CLI never sees it.
- It works the same on a local instance and on a remote one.
- It does not use the host `ibmi` CLI, which keeps its own sign-ons.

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
  tool <name> <manifest> [--param <name=value>]... [--limit <n>]
```

---

## Choosing the connection

- `-c` takes a connection name or ID. It works before or after the command: `ixora explore -c devuser@acmedev tables ORDLIB` or `ixora explore tables ORDLIB -c devuser@acmedev`.
- Without `-c`, the command uses your [default connection](connections.md#default-name----clear). With no default, it exits `1` and says how to set one.
- You explore only as your own connections, admins included. An admin who names another user's connection (`<owner>/<name>`) gets `403 connection_not_owned`; for a member it is `404 connection_not_found`.
- Connection names resolve per instance. Pass the same `--instance` to every command while you build an agent.

---

## Commands

| Command | What it does |
|---|---|
| `schemas [--filter <pattern>]` | List schemas, `Q*` and `SYS*` included, at most 100. `--filter` is a SQL LIKE pattern, such as `'ORD%'` |
| `tables <schema>` | List the tables, views, and physical files in a schema, at most 100 |
| `columns <schema> <table>` | List a table's columns (`QSYS2.SYSCOLUMNS2`) |
| `related <library> <file> [--type <type>]` | List the objects that depend on a file: indexes, views, triggers, keys (`SYSTOOLS.RELATED_OBJECTS`). `--type` keeps one kind, such as `INDEX`, `VIEW`, `TRIGGER`, `FOREIGN KEY`, `LOGICAL FILE` |
| `describe <schema.object> [--type <type>]` | Print the DDL of a qualified object (`QSYS2.GENERATE_SQL`). `--type`: `TABLE` (default), `VIEW`, `INDEX`, `PROCEDURE`, `FUNCTION`, … |
| `validate [--] <statement>` | Parse a statement with the connection's naming and list the objects it references. Nothing runs, and it does not check that the objects exist |
| `sql [--limit <n>] [--] <statement>` | Run one read-only statement: SELECT, WITH, or VALUES. Returns 100 rows by default |
| `services [--filter <pattern>]` | List IBM i SQL services (`QSYS2.SERVICES_INFO`). `--filter` is a LIKE pattern on the upper-case `SERVICE_NAME`, such as `'ACTIVE_JOB%'` |
| `tool <name> <manifest> [--param <name=value>]... [--limit <n>]` | Run one SQL tool from an agent manifest, read-only, with its parameters bound as the agent binds them ([below](#testing-a-tool-before-apply)) |

```bash
ixora explore -c devuser@acmedev tables ORDLIB
ixora explore -c devuser@acmedev columns ORDLIB ORDHDR
ixora explore -c devuser@acmedev describe ordlib.ordhdr
ixora explore -c devuser@acmedev validate -- 'SELECT * FROM ORDLIB.ORDHDR'
ixora explore -c devuser@acmedev sql --limit 5 -- 'SELECT ORDNO, STATUS FROM ORDLIB.ORDHDR'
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

## What read-only means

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
- `describe` prints the DDL as is, with no row count.
- `validate` prints the referenced objects and a reminder that it only parses.

| Format | Output |
|---|---|
| Table (a terminal) | Rows, then the line above |
| `-o json`, or piped | The instance's result as is: `{ok, command, data, meta, ixora}`. `meta` carries `ran_as`, `connection`, `via: "explore"`, `rows`, and `truncated` |
| `--json A,B` | Only those fields of each row (`validate`: of each referenced object; `describe`: of the DDL object) |

A statement the instance refuses or Db2 rejects prints `Error: <CODE>: <message>` in a table, or the `ok: false` result in JSON. For example, `SQL_ERROR` with `details.sql_state` `42704` (not found) or `42501` (not authorized).

Exit codes:

- `0`: the statement ran.
- `1`: an `ok: false` result, an unknown or foreign connection, a bad manifest or tool, or a bad argument.
- `2`: a system fault, such as an unreachable instance or a server error.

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

`tool` runs one SQL tool from the manifest you are about to apply, as the connection its slot will use:

```bash
ixora explore -c devuser@acmedev tool holds_by_customer ./order-holds --param customer=ACME --limit 5
```

- `<manifest>` is the manifest file or folder, as `ixora agents apply` takes it. The CLI sends the manifest's `tools` block and the `tools.ibmi_files` texts, so the instance tests the definition `apply` would send.
- The tool must be defined in the manifest. A built-in tool with the same name does not count (`422 unknown_tool`).
- The request may hold 4 MiB (`413 request_too_large` otherwise). The manifest's `tools` and files have the [manifest limits](agents.md#manifest-limits), and the `--param` values 64 KiB as JSON.
- `--param <name>=<value>` sets one parameter the tool declares. It is repeatable, and a repeated name keeps the last value. An undeclared name is refused as `unknown parameter(s)`.
- Values are sent as strings, and the declared `type` converts them. A `type: array` parameter takes a JSON list: `--param ids='["A","B"]'`.
- `--limit <n>` caps the rows returned. It is not the tool's own `limit` parameter; pass that as `--param limit=<n>`.
- The tool runs as the `-c` connection. Its `profile:` is ignored.
- `tool` reads `ixora/v2` manifests only and refuses an `ixora/v3` one. Apply a v3 agent first, then call its tool with [`ixora agents call`](agents.md#call-agent_id-tool).
- A write tool (`security.readOnly: false`), a disabled tool (`enabled: false`), and a statement that starts with `CALL` are refused.

To test a write tool, use the agent's verify run without `--bypass-confirmations`. The run pauses at the write tool, and you approve it with `ixora agents continue <run_id> --confirm`. With `--bypass-confirmations`, the write runs without asking.
