# Postgres and MySQL sources

A Postgres or MySQL source runs in an MCP Toolbox process that the instance starts for the agent and stops when it is idle. The connection's database login is the agent's authority. `access: read_only`, the default, sets a read-only session default (`default_transaction_read_only` on Postgres, `transaction_read_only` on MySQL), but SQL can change a session setting, so only the login's grants keep a source read-only.

Contents: [The source](#the-source) · [Prebuilt toolsets](#prebuilt-toolsets) · [A read-only login](#a-read-only-login) · [A login for writes](#a-login-for-writes) · [SQLite and other types](#sqlite-and-other-types)

## The source

The user adds the connection once:

```bash
ixora connections add shop_ro --type postgres --host db.example.com --port 5432 --database shop --user shop_ro   # prompts for the password
ixora connections add support_ro --type mysql --host db.example.com --port 3306 --database support --user support_ro
```

```yaml
sources:
  shop: { type: postgres, connection: shop_ro }
```

`--database-url postgres://shop_ro@db.example.com:5432/shop` sets the host, port, database and login in one value, without the password. An admin adds a connection every member may use with `--scope instance`. `ixora connections check <name>` signs on again and reports the result.

## Prebuilt toolsets

`ixora agents prebuilt postgres` and `ixora agents prebuilt mysql` list each type's toolsets and their tools. On Postgres they are `data` (`execute_sql`, `list_tables`, `list_views`, `list_schemas`, and others), `monitor` (active queries, locks, query statistics), `health`, `view-config` and `replication`. On MySQL they are `data` (`execute_sql`, `list_tables`, `get_query_plan`, `list_active_queries`) and `monitor`. `data` is the default. Attach them under `prebuilt` ([agent manifest reference](https://ixora-docs.mintlify.app/guides/manifests/agent.md)), and put `execute_sql` under `confirm:` so each free-form statement pauses for approval, or under `exclude:` to leave it off:

```yaml
prebuilt:
  - { source: shop, toolsets: [data, monitor], confirm: [execute_sql] }
```

The monitor and health tools, and `list_active_queries` on MySQL, read the database's statistics views, which need grants of their own (below).

## A read-only login

Give the agent a login whose grants allow only what its tools read. Write the script to `roles/<source>.sql` in the agent folder for the user to adapt and run as a database administrator. Write `<choose>` for the password: the user types it in their SQL client when they run the script and never saves it to the file (SKILL.md, Boundaries, has the check to run before a commit).

Postgres:

```sql
-- roles/shop.sql: a read-only login for source 'shop' of agent <agent-id>.
CREATE ROLE shop_ro LOGIN PASSWORD '<choose>';
GRANT CONNECT ON DATABASE shop TO shop_ro;
GRANT USAGE ON SCHEMA public TO shop_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO shop_ro;
-- Only for the monitor and health toolsets: read the statistics views. pg_monitor grants no write privilege.
GRANT pg_monitor TO shop_ro;
```

`GRANT SELECT ON ALL TABLES` covers the tables that exist now. Grant on the tables the tools need instead when the schema holds tables the agent should not read, and add `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO shop_ro` only when new tables should become readable too.

MySQL:

```sql
-- roles/support.sql: a read-only login for source 'support' of agent <agent-id>.
CREATE USER 'support_ro'@'%' IDENTIFIED BY '<choose>';
GRANT SELECT, SHOW VIEW ON support.* TO 'support_ro'@'%';
-- Only for list_active_queries (in data and monitor) and the monitor toolset: other sessions' queries and the performance schema. PROCESS grants no write privilege.
GRANT PROCESS ON *.* TO 'support_ro'@'%';
GRANT SELECT ON performance_schema.* TO 'support_ro'@'%';
```

Replace `'%'` with the address the instance connects from when the shop restricts logins by host.

After the user creates the login and adds its connection, read back what it may do, with a query rather than a test write. On Postgres, run `SELECT table_name, privilege_type FROM information_schema.role_table_grants WHERE grantee = current_user` through `ixora explore -c <conn> sql` (from a file, as SKILL.md shows); on MySQL, `SHOW GRANTS`. Expect `SELECT` only, plus the monitor grants if you added them.

## A login for writes

A tool that changes data runs on a source of its own, on a login with only the write it needs, and sets `confirm: true`. The tool keys are in [Write SQL tools](https://ixora-docs.mintlify.app/guides/build/sql-tools.md), and the access each type needs in [Write to a database](https://ixora-docs.mintlify.app/guides/build/write-tools.md):

```sql
-- Postgres: flag orders for review, nothing else.
CREATE ROLE shop_flag LOGIN PASSWORD '<choose>';
GRANT USAGE ON SCHEMA public TO shop_flag;
GRANT SELECT, UPDATE (flagged) ON orders TO shop_flag;
```

```yaml
sources:
  shop: { type: postgres, connection: shop_ro }
  shop_flag: { type: postgres, connection: shop_flag, access: read_write }
tools:
  flag_order:
    type: postgres-sql
    source: shop_flag
    description: Flag one order for review.
    statement: UPDATE orders SET flagged = true WHERE id = $1 RETURNING id, flagged
    parameters:
      - { name: order_id, type: integer, description: Order number }
    confirm: true
```

The connection must be added with `--access read_write`; `access: read_write` on a source whose connection is read-only is refused (`source_access_widened`): a manifest can only narrow a connection's access. When the write connection is the user's personal one, applying the agent lends it to everyone who may run the agent (SKILL.md, Diff and apply).

## SQLite and other types

- **SQLite** sources are for admins only (`sqlite_admin_only`), because SQL on a SQLite file can write any file the instance can write, whatever `access` says. Leave `execute_sql` off with `exclude: [execute_sql]` and give the agent named tools.
- **Other MCP Toolbox types** (BigQuery, SQL Server, Oracle, and the rest of Toolbox's source types) render and load, and `ixora agents prebuilt <type>` lists their toolsets. Only `ibmi`, `postgres`, `mysql` and `sqlite` were verified against a real database, so tell the user that another type is not verified, and test every tool with `explore tool` before you rely on it. `access: read_only` sets nothing on those types: only the login's grants, or a read-only field of the type's own, limit them.
