# `ixora databases`

Re-run the database schema migrations of the targeted instance. The API migrates its databases at boot, so you need this only after a failed migration or to roll the schema back.

```bash
ixora databases migrate --all
ixora databases migrate <db_id>
```

Admin only: the routes need `config:write`, which members do not hold.

---

## `migrate`

Run agno's schema migrations on every database the instance owns (`--all`) or on one (`<db_id>`).

```bash
ixora databases migrate --all
ixora databases migrate agentos-db
ixora databases migrate --all --target-version 2.5.6
```

| Argument / flag | Purpose |
|---|---|
| `<db_id>` | One database. IDs are listed by `ixora status`; an Ixora instance has one, `agentos-db`. `all` means the same as `--all`. |
| `--all` | Every local database the instance owns. Databases owned by another AgentOS are skipped and named in a `Skipped remote databases` warning after the success line. |
| `--target-version <v>` | Migrate to this agno schema version instead of the latest. `2.5.6` is the schema before agno 3.0. |

Pass a `<db_id>` or `--all`, not both and not neither. The CLI rejects either mistake before sending a request (exit 1).

### Output

The success line is the server's message. Migrations are idempotent, so a re-run on a current database succeeds again:

```text
$ ixora databases migrate --all
Success: All databases migrated successfully to latest version

$ ixora databases migrate agentos-db
Success: Database migrated successfully to latest version
```

`-o json` (and piped output) prints `{action, all | db_id, message, skipped?}`.

`--all` migrates each database on its own and continues past a failure. When one fails, the command prints the server's tally and each failed database, then exits 1:

```text
$ ixora databases migrate --all
Error: Migrated 0/1 databases to latest version
  agentos-db: Cannot create unique index agno_schedules_owner_name_uq on agno_schedules: duplicate schedule names exist within one owner bucket. Resolve the duplicates (the router enforces per-owner uniqueness on create, so these predate it), then re-run the migration.
```

A failure on one `<db_id>` is a server error: exit 2, same detail.

agno stops a database's migration at the first failing table and records the tables that finished. Fix the cause and re-run; finished tables are not migrated again.

### What it covers

- The `agentos-db` tables: sessions, runs, memories, metrics, evals, schedules, components, and learnings.
- Not the knowledge contents tables (`agentos-db:<table>` in `ixora status`). Only the boot migration reaches them; `migrate agentos-db:<table>` fails as not found.
- One instance. By default each stack instance has its own `ai_<id>` Postgres database, so run the command once per instance (`-i <instance>`).

---

## When to run it

- **After a failed boot migration.** Duplicate schedule names, for example, stop the agno 3.0 migration. Remove the duplicates (`ixora schedules list`, after `ixora features enable schedules`), then run `ixora databases migrate --all`.
- **Before going back to an older image.** Run `ixora databases migrate --all --target-version 2.5.6` against the new image, then re-pin the old one. The metrics table is not reverted once it holds per-user rows (the API logs a warning and skips it); restore a volume backup in that case. See [Database migration](../stack/lifecycle.md#database-migration).
- **When a command says so.** agno checks a table's schema the first time it reads it, so `ixora health` stays green while a command fails with:

  ```text
  Database schema is behind this AgentOS version (table …). Run `ixora databases migrate --all`, then retry.
  ```

---

## See also

- [`../stack/lifecycle.md#database-migration`](../stack/lifecycle.md#database-migration): the boot migration, backup, and rollback
- [`../configuration.md`](../configuration.md#per-system-database-isolation-default): one database per instance, or one shared
- [`status.md`](status.md): the database IDs an instance reports
