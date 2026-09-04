# `ixora metrics`

Aggregated daily metrics across agents, teams, workflows, and users.

```bash
ixora metrics get [--start-date YYYY-MM-DD] [--end-date YYYY-MM-DD] [--user-id <id>]
ixora metrics refresh [--background]
ixora metrics refresh-status
```

All subcommands accept `--db-id <id>`.

---

## `get`

```bash
ixora metrics get
ixora metrics get --start-date 2026-05-01 --end-date 2026-05-15
ixora metrics get --user-id key_abc123
ixora metrics get --start-date 2026-05-01 --json
```

| Flag | Format | Purpose |
|---|---|---|
| `--start-date <d>` | `YYYY-MM-DD` | Window start (inclusive) |
| `--end-date <d>` | `YYYY-MM-DD` | Window end (inclusive) |
| `--user-id <id>` | string | Only this user's rows. Metrics are stored per user and day; without the flag each day collapses to one aggregated row. On an ixora stack the user id is the API key id. |
| `--db-id <id>` | string | Database ID |

Output columns: `DATE`, `AGENT_RUNS`, `TEAM_RUNS`, `WORKFLOW_RUNS`, `USERS`.

Example:

```
$ ixora metrics get --start-date 2026-05-13 --end-date 2026-05-15

┌────────────┬────────────┬───────────┬───────────────┬───────┐
│ DATE       │ AGENT_RUNS │ TEAM_RUNS │ WORKFLOW_RUNS │ USERS │
├────────────┼────────────┼───────────┼───────────────┼───────┤
│ 2026-05-13 │ 142        │ 27        │ 4             │ 7     │
│ 2026-05-14 │ 168        │ 24        │ 5             │ 8     │
│ 2026-05-15 │  44        │  9        │ 0             │ 4     │
└────────────┴────────────┴───────────┴───────────────┴───────┘
```

---

## `refresh`

Recalculate the daily aggregates from the raw run data — useful after backfilling traces or when `get` looks stale.

```bash
ixora metrics refresh
ixora metrics refresh --db-id ai_prod
ixora metrics refresh --background
ixora metrics refresh --json
```

| Flag | Purpose |
|---|---|
| `--background` | Start the refresh server-side and return immediately; poll with `refresh-status` |
| `--db-id <id>` | Database ID |

By default the refresh runs **synchronously** and prints the recalculated days in the same `DATE`/`AGENT_RUNS`/… table as `get`. When every day was already calculated the server returns no rows and the CLI prints `Success: Metrics already up to date.`

If another refresh for the same database is still running, the server does not start a second one; the CLI prints a `Warning:` and exits 0 without a success line. `--json` emits the raw response body in every case — the day list, or `{"status": "already_running", ...}`.

`--background` returns as soon as the server has queued the refresh (`Success: Metrics refresh started in background.`). Use it when a synchronous refresh would exceed the request `--timeout`.

---

## `refresh-status`

Show the state of the most recent refresh for a database.

```bash
ixora metrics refresh-status
ixora metrics refresh-status --db-id ai_prod --json
```

Fields: `Status` (`idle`, `running`, `completed`, or `failed`), `Started At`, `Finished At`, `Error`.

The status is held in memory by the API process: it reads `idle` until a refresh has run since the process started, and resets on restart.

---

## See also

- [`traces.md`](traces.md) — per-run detail (higher granularity)
- [`status.md`](status.md) — current resource overview (point in time)
