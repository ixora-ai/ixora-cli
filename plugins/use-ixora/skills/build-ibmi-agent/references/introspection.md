# Exploring with `ixora explore`

`ixora explore -c <conn>` runs on the instance as your stored connection: the same user profile, JDBC options (naming, library list), and pinned certificate the agent uses, with the password left in the vault. It is read-only whatever the connection's SQL access level: one `SELECT`, `WITH`, or `VALUES` statement per call, no `CALL`, and no routine that acts outside the query. That guard catches mistakes; the user profile's authority is the real limit. `-c` takes only your own connections, admins included. A toolset-only agent needs no exploration.

## Commands

```bash
ixora explore -c <conn> tables <SCHEMA>                  # start here when the user named the schema
ixora explore -c <conn> columns <SCHEMA> <TABLE>
ixora explore -c <conn> describe <SCHEMA>.<OBJECT>       # generated DDL; --type VIEW|INDEX|PROCEDURE|…
ixora explore -c <conn> related <LIBRARY> <FILE>         # indexes, views, triggers, keys; --type INDEX|…
ixora explore -c <conn> schemas --filter 'ORD%'          # to find a schema the user did not name
ixora explore -c <conn> services --filter 'ACTIVE_JOB%'  # IBM i SQL services
ixora explore -c <conn> sql --limit 20 -- "$(cat <file>.sql)"   # one read-only statement, from a file (default 100 rows)
ixora explore -c <conn> tool <tool> ./<agent-id> --param <name>=<value> --limit 5   # a manifest tool, parameters bound
```

- `-o json` prints the whole result, including `meta.ran_as`. `--json A,B` keeps only those columns of the rows.
- `schemas` and `tables` return at most 100 rows, and the footer says `truncated at 100 rows` when there are more. Narrow with `schemas --filter`, or query `QSYS2.SYSTABLES` with `explore sql`.
- `describe` takes a qualified `SCHEMA.OBJECT` and needs SQL access level `read call` or `all`: it runs `CALL QSYS2.GENERATE_SQL`. Under `read only`, use `columns` and `related`.
- Names in `describe` and `related` are upper-cased unless you double-quote them.
- `validate` and `sql` take the statement after `--`, from a file (SKILL.md shows the heredoc). `validate` parses with the connection's naming, so `LIB/FILE` works under `naming=system`; `sql` and `tool` run the statement, which is the real naming check.

## What each test proves

1. **`explore validate`** parses the statement and lists the objects it references. It does not check that they exist or that the user profile may read them, and an empty list can mean the statement does not parse. Take `requires` from diff's `suggested_requires`, not from this list.
2. **`explore tool`** reads the tool from the manifest folder you will apply (inline under `tools.ibmi` or from `tools.ibmi_files`), binds its parameters the way the agent does, and runs it read-only as `-c`. It catches parameter and type errors (Db2 `SQL0418`), wrong columns, and missing authority.
   - `--param <name>=<value>` sets one declared parameter (repeatable; an undeclared name is refused with `unknown parameter(s)`). The declared `type` converts the value; an `array` takes a JSON list: `--param ids='["A","B"]'`.
   - `--limit <n>` caps the rows returned. A tool's own `limit` parameter is `--param limit=<n>`.
   - It ignores the tool's `profile:` and runs as `-c`.
   - It refuses a write tool (`readOnly: false`), any statement that starts with `CALL` (even in a read-only tool), and a tool with `enabled: false`, which the agent cannot call either.
3. **`ixora agents diff`** validates the manifest and every tool on the instance, checks each agent profile's statements against `requires` through its connection (its binding, else your default connection), and returns `suggested_requires` and `references`.
4. **The verify run** (SKILL.md, Verify) is the only proof that the model picks the right tool and that the agent profile's connection runs it, and the only test of a write tool or a `CALL`. Call an agent done only after a clean verify run.

The use-ixora skill's `docs/runtime/explore.md` is the full command reference.
