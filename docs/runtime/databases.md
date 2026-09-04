# `ixora databases`

Database administration.

```bash
ixora databases migrate --all
ixora databases migrate <db_id>
```

---

## `migrate`

Re-run agno's schema migrations on every database the instance owns (`--all`)
or on one database (`<db_id>`), and report the server's verdict.

```bash
ixora databases migrate --all
ixora databases migrate agentos-db
ixora databases migrate --all --target-version 2.5.6
```

| Flag / argument | Purpose |
|---|---|
| `--all` | Migrate every local database the AgentOS owns (`POST /databases/all/migrate`). Remote databases are skipped and listed. `migrate all` means the same. |
| `<db_id>` | Migrate one database. IDs come from `ixora status`; on an Ixora instance every table set shares the id `agentos-db`. |
| `--target-version <v>` | Migrate to that agno schema version instead of the latest — `2.5.6` reverts to the pre-3.0 schema (see [Database migration](../stack/lifecycle.md#database-migration)). |

### Output

The success line is the server's own message. Migrations are idempotent, so
re-running on an up-to-date database reports success again:

```
$ ixora databases migrate --all
Success: All databases migrated successfully to latest version

$ ixora databases migrate agentos-db
Success: Database migrated successfully to latest version
```

With `-o json` (or piped) the result is `{action, all | db_id, message, skipped?}`.

`--all` migrates each database independently and carries on past a failure, so
when a database fails the command prints the server's tally, each failed
database under its id, and exits 1:

```
$ ixora databases migrate --all
Error: Migrated 0/1 databases to latest version
  agentos-db: Cannot create unique index agno_schedules_owner_name_uq on agno_schedules: duplicate schedule names exist within one owner bucket. Resolve the duplicates (the router enforces per-owner uniqueness on create, so these predate it), then re-run the migration.
```

agno stops a database's migration at the first failing table and stamps only
the tables that completed — fix the cause and re-run; finished tables are not
repeated. A `<db_id>` failure is a plain server error (exit 2) with the same
detail.

Remote databases (owned by another AgentOS) are never migrated here; `--all`
lists them after the success line as `Skipped remote databases (…)`.

---

## When to run this

The API migrates its databases at boot (`ixora stack upgrade` waits for it —
see [Database migration](../stack/lifecycle.md#database-migration)), so day to
day nothing calls this command. Reach for it to:

- **Re-run after a failed boot migration.** Duplicate schedule names, for
  example, abort the 3.0 migration: dedupe them (`ixora schedules list`), then
  `ixora databases migrate --all`.
- **Roll back the schema** before re-pinning an older image:
  `ixora databases migrate --all --target-version 2.5.6` against the new image.
- **Answer the migrate hint.** A command that fails with
  `Database schema is behind this AgentOS version (table …). Run \`ixora databases migrate --all\`, then retry.`
  read a table the running image cannot use until it is migrated. agno 3.0
  validates schemas on first read, so `ixora health` stays green until then.

Scope: the route covers the `agentos-db` table set (sessions, runs, memories,
metrics, evals, schedules, components, learnings). Knowledge `*_contents`
tables are migrated by the boot migration only. Each stack instance has its own
`ai_<id>` database, so run it once per `--instance`.

---

## See also

- [`../stack/lifecycle.md#database-migration`](../stack/lifecycle.md#database-migration) — the boot-time migration, backup and rollback
- [`../configuration.md`](../configuration.md#per-system-database-isolation-default) — per-system DBs vs shared
- [`status.md`](status.md) — list databases the AgentOS knows about
