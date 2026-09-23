# Exploration: `ixora explore`, as the connection the agent runs on

> Build custom SQL tools against the **real** schema, as the **real** profile. Db2 for i names differ per system and release, so never guess. A **toolset-only** agent needs none of this.

## Why through the instance

`ixora explore -c <conn>` runs on the instance as your stored connection `<conn>`: the same user profile, JDBC options (naming, library list), and pinned certificate the agent uses. The password stays in the instance's vault. It works the same with `--instance <remote>`; use the same instance for every command of a build. It is read-only whatever the connection's `access` says: one SELECT, WITH, or VALUES statement per call, no CALL, no data-change table reference, and no routine that acts outside the query (QCMDEXC, HTTP functions, file writers, destructive queue reads, MQ, `NEXT VALUE FOR`). That list is a guardrail, not a complete one: the profile's authority is the real limit. A missing object (`SQL0204`) or authority (`SQL0551`) here is exactly what the agent will hit. The host `ibmi` CLI is the user's own tool with its own sign-ons; don't use it to build.

## The surface

```bash
ixora explore -c <conn> tables <SCHEMA>                  # start here when the user named the schema
ixora explore -c <conn> columns <SCHEMA> <TABLE>
ixora explore -c <conn> describe <SCHEMA>.<OBJECT>       # generated DDL; --type VIEW|INDEX|PROCEDURE|…
ixora explore -c <conn> related <LIBRARY> <FILE>         # indexes, views, triggers, keys; --type INDEX|…
ixora explore -c <conn> schemas --filter 'ORD%'          # only to find an unknown schema
ixora explore -c <conn> services --filter 'ACTIVE_JOB%'  # IBM i SQL services
cat > <file>.sql <<'SQL'                                 # a statement, verbatim, in a scratch file
<statement>
SQL
ixora explore -c <conn> validate -- "$(cat <file>.sql)"  # objects it references; parse only
ixora explore -c <conn> sql --limit 20 -- "$(cat <file>.sql)"  # one read-only statement (default 100 rows)
ixora explore -c <conn> tool <tool> ./<agent-id> --param <name>=<value> --limit 5   # a tool's statement, read from its YAML
```

`-o json` prints the full result, including `meta.ran_as`; `--json A,B` keeps only those columns of the rows. Pass a statement from a file as above, never pasted inside `"…"`: there the shell expands `$` (`MYLIB.CUST$MST` reaches the IBM i as `MYLIB.CUST`, which fails with `SQL0204` although the file exists) and a `"Delimited"` identifier ends the quotes. Run a tool's own statement with `explore tool`, not by pasting it into `sql`. Put `--` before a statement (one that starts with a `-- comment` is otherwise read as an option), with every option before it. Names in `describe` and `related` are upper-cased unless you double-quote them. `schemas` and `tables` return at most 100 rows and the footer says `truncated at 100 rows` when there are more: narrow with `schemas --filter`, or query `QSYS2.SYSTABLES` with `explore sql`. `describe` takes a qualified `SCHEMA.OBJECT` and needs a connection whose access is `read call` or `all` (it runs `CALL QSYS2.GENERATE_SQL`). `validate` parses with the connection's naming (`*SYS` under `naming=system`, so `LIB/FILE` works there). In `tool`, `--param <name>=<value>` sets a parameter the tool declares and `--limit` caps the rows returned; a tool's own `limit` parameter is `--param limit=<n>`.

## Where the agent's definition lives

`ixora agents apply` sends the manifest and the files it references (`instructions: {file}`, `tools.ibmi_files`) to the instance, which compiles them and stores a new version. Nothing is written into the stack's filesystem. Your manifest folder in the repo stays the **source of truth**; `ixora agents versions <agent-id>` shows which commit each version came from.

## Test layers

1. `explore validate` parses the statement and lists the objects it references. diff's `suggested_requires`, not this list, is the source for `requires` ([profiles.md](profiles.md)). It does not prove that the objects exist or that the profile may read them, and an empty list can mean the statement does not parse.
2. `explore tool` binds the parameters and runs the tool from the manifest folder, read-only, as `<conn>`. It catches parameter-marker and type errors (Db2 `SQL0418`), wrong columns, and missing authority. It refuses write tools (`readOnly: false`) and any statement that starts with `CALL`, even in a read-only tool.
3. `ixora agents diff` validates the manifest and every tool on the instance and checks each slot's statements against `requires` through the slot's connection (its binding, else your default), and returns `suggested_requires` and `references`.
4. **The verify run** (`ixora agents run`, then the run's trace via `ixora traces list --run-id` → `ixora traces get <trace_id> --json`) is the only proof that the model picks the tool and that the slot's connection runs it, and the only test of a write tool or a `CALL` tool. For an agent with a write tool, run it without `--bypass-confirmations`: it pauses at the write, and the user approves with `ixora agents continue <run_id> --confirm` (or `--reject`). Never call an agent done before a clean verify run.

## See also
- [`tool-yaml.md`](tool-yaml.md) · [`manifest.md`](manifest.md) · `use-ixora` skill → `docs/runtime/explore.md`, `docs/runtime/connections.md`
