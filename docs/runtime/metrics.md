# `ixora metrics`

Daily run counts for agents, teams, and workflows, and the number of users active each day.

```bash
ixora metrics get [--start-date YYYY-MM-DD] [--end-date YYYY-MM-DD] [--user-id <id>]
ixora metrics refresh [--background]
ixora metrics refresh-status
```

Every subcommand takes `--db-id <id>` to pick the metrics database. An Ixora instance has one, so leave it out.

## Who can run it

The shipped `member` role holds `metrics:read`, so a member can run `get` and `refresh-status`. `refresh` needs `metrics:write`, which only `admin` holds by default, and a member gets a 403. Roles are editable, so these are the defaults. `ixora roles show member` lists what your instance's role holds.

A service account takes its scopes from its role: `metrics:read` for `get` and `refresh-status`, and `metrics:write` for `refresh`. A caller without the admin scope sees only their own rows in `get`, and `--user-id` is ignored.

---

## `get`

Print one row per day.

```bash
ixora metrics get
ixora metrics get --start-date 2026-09-01 --end-date 2026-09-23
ixora metrics get --user-id devuser
```

| Flag | Purpose |
|---|---|
| `--start-date <date>` | First day, inclusive (`YYYY-MM-DD`). Default: no lower bound. |
| `--end-date <date>` | Last day, inclusive (`YYYY-MM-DD`). Default: no upper bound. |
| `--user-id <id>` | Only this user's rows. Without it, each day is one row summed over every user. |

The user ID is the person's user name (`devuser`), `sa:<name>` for a service account, or `__scheduler__` for a schedule with no owner.

```text
  DATE                   AGENT_RUNS   TEAM_RUNS   WORKFLOW_RUNS   USERS
 ───────────────────────────────────────────────────────────────────────
  2026-09-23T00:00:00Z   5            0           0               1
```

`-o json` prints the full server response: `{metrics: [...], updated_at}`. Each day also carries session counts, token counts, and per-model run counts.

---

## `refresh`

Recalculate the daily rows from the raw run data. Run it when `get` looks stale.

```bash
ixora metrics refresh
ixora metrics refresh --background
```

| Flag | Purpose |
|---|---|
| `--background` | Start the refresh on the server and return at once. Check it with `refresh-status`. |

Without `--background`, the command waits and prints the recalculated days in the `get` table. When no day needed recalculating, it prints:

```text
Success: Metrics already up to date.
```

With `--background`:

```text
Success: Metrics refresh started in background. Poll with `ixora metrics refresh-status`.
```

Use `--background` when a refresh takes longer than the request timeout (60 seconds, or `--timeout`).

A refresh already running on the same database is not started twice. The command prints a warning and exits 0:

```text
Warning: A metrics refresh is already in progress for this database. Poll with `ixora metrics refresh-status`.
```

`-o json` prints the raw response: the list of days, or `{status, message}`.

---

## `refresh-status`

Show the state of the last refresh.

```bash
ixora metrics refresh-status
```

```text
Status:       idle
Started At:
Finished At:
Error:
```

`Status` is `idle`, `running`, `completed`, or `failed`. The API process keeps this state in memory: it reads `idle` until a refresh runs, and resets when the API restarts.

---

## See also

- [`traces.md`](traces.md): one record per run
- [`status.md`](status.md): what the instance serves right now
- [`access.md`](access.md#service-accounts-sa): mint a service account whose [role](roles.md) holds `metrics:read`
