# Exploring with `ixora explore`

`ixora explore -c <conn>` runs on the instance as a stored connection: the same login, options, and (for IBM i) pinned certificate that an agent on that connection uses, with the password left in the vault. `-c` is required and takes one of your own connections or an instance connection. A prebuilt-only agent needs no exploration.

What explore runs depends on the connection's type. On IBM i, `sql` runs only one SELECT, WITH, or VALUES statement, and no `CALL`. On every other type, `sql` goes through Toolbox's `execute_sql` and runs whatever the login's grants allow, so run only queries there. The login's authority is the real limit on both.

## Commands by type

| Command | IBM i | Postgres | MySQL | SQLite | Other Toolbox types |
|---|---|---|---|---|---|
| `schemas [--filter <pattern>]` | yes, at most 100 | yes | the databases | no | its `list_schemas` tool, where it has one |
| `tables [schema]` | yes, schema required, at most 100 | yes | yes | yes | where it has a list tool |
| `columns <schema> <table>` | yes | yes | yes | yes | no |
| `sql [--limit n] -- <statement>` | one read statement | `execute_sql` | `execute_sql` | `execute_sql` | where it has `execute_sql` |
| `tool <name> <manifest>` | yes | yes | yes | yes | yes |
| `describe`, `related`, `validate`, `services` | yes | no | no | no | no |

```bash
ixora explore -c <conn> tables <schema>                  # start here when the user named the schema
ixora explore -c <conn> columns <schema> <table>
ixora explore -c <conn> schemas --filter 'ORD%'          # to find a schema the user did not name
ixora explore -c <conn> sql --limit 20 -- "$(cat <file>.sql)"   # one statement, from a file (default 100 rows)
ixora explore -c <conn> tool <tool> ./<agent-id> --param <name>=<value> --limit 5   # a manifest tool, parameters bound
```

IBM i only:

```bash
ixora explore -c <conn> describe <SCHEMA>.<OBJECT>       # generated DDL; --type VIEW|INDEX|PROCEDURE|…
ixora explore -c <conn> related <LIBRARY> <FILE>         # indexes, views, triggers, keys; --type INDEX|…
ixora explore -c <conn> services --filter 'ACTIVE_JOB%'  # IBM i SQL services
ixora explore -c <conn> validate -- "$(cat <file>.sql)"  # parse only, with the connection's naming
```

- `--json` prints the whole result, including `meta.ran_as` (`login@host/database`, `sqlite:<file>` on SQLite, or `USER@SYSTEM` on IBM i). `--json A,B` keeps only those columns of the rows.
- On IBM i, `schemas` and `tables` return at most 100 rows, and `meta.truncated` is `true` when there are more. Narrow with `schemas --filter`, or query `QSYS2.SYSTABLES` with `explore sql`.
- `describe` takes a qualified `SCHEMA.OBJECT` and needs JDBC access `read call` or `all` on the connection, because it runs `CALL QSYS2.GENERATE_SQL`. Under `read only`, use `columns` and `related`. Names in `describe` and `related` are upper-cased unless you double-quote them.
- `validate` and `sql` take the statement after `--`, from a file (SKILL.md shows the heredoc).

## What each test proves

1. **`explore validate`** (IBM i) parses the statement and lists the objects it references. It does not check that they exist or that the user profile may read them. Take `requires` from diff's `suggested_requires`, not from this list.
2. **`explore tool`** reads the tool from the manifest folder you will apply (inline under `tools` or from `tool_files`), binds its parameters the way the agent does, and runs it as `-c`. It catches placeholder and type errors, wrong columns, a field Toolbox does not know, and missing authority.
   - `--param <name>=<value>` sets one declared parameter (repeatable); `--params '<json>'` sets them all as one object. On IBM i an undeclared name is refused. An `array` takes a JSON list: `--param ids='["A","B"]'`.
   - `--limit <n>` caps the rows returned. A tool's own `limit` parameter is `--param limit=<n>`.
   - It runs on `-c`, not on the source's connection, and the source's type must match the connection's type (`source_type_mismatch`).
   - It refuses a `confirm: true` tool, and on IBM i any statement that is not one SELECT, WITH, or VALUES (a `CALL` included).
3. **`ixora agents diff`** validates the manifest and every tool's shape on the instance, resolves each source's connection, and for an `ibmi` source checks the statements against `requires` through that connection and returns `suggested_requires` and `findings`.
4. **The verify run** (SKILL.md, Verify) is the only proof that the model picks the right tool and that the source's connection runs it, and the only test of a write tool or an IBM i `CALL`. Call an agent done only after a clean verify run.

The full command reference is https://ixora-docs.mintlify.app/cli/runtime/explore.md.
