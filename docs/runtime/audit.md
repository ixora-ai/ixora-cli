# `ixora audit`

The instance keeps two audit trails in its database. Only admins can read them.

- The **change trail** records who changed a role, and who gave a role to a user or a service account.
- The **decision trail** records what each authenticated request was allowed or denied, including the calls an MCP client makes.

```bash
ixora audit [changes] [--limit <n>] [--page <n>] [--search <text>] [--since <when>]
ixora audit decisions [--limit <n>] [--page <n>] [--search <text>] [--since <when>]
```

- `changes` is the default: `ixora audit` and `ixora audit changes` do the same.
- Both subcommands read one page, newest first. Each run makes one request.
- `ixora audit --help` lists the two subcommands but not their options. `ixora audit changes --help` and `ixora audit decisions --help` list them.
- Both trails need `IXORA_AUTH=token`. An instance that runs with authentication off keeps neither.

| Flag | Default | Purpose |
|---|---|---|
| `--limit <n>` | `20` | Rows per page, 1 to 1000 |
| `--page <n>` | `1` | Page number |
| `--search <text>` | none | Only rows whose actor, action, or target contains the text, up to 200 characters. Case-insensitive; `%` and `_` match themselves |
| `--since <when>` | none | Only rows newer than `30m`, `24h`, `7d`, or an ISO date or time such as `2026-10-01` or `2026-10-01T09:00Z` |

- The instance has no date filter. `--since` drops the older rows from the page it returns. When every row on the page is newer than the cutoff and more pages exist, stderr adds `More rows: --page <n>`.
- A time without an offset is read in your time zone, and a bare date in UTC.
- Rows that arrive in the same second can move between pages while you read.

---

## `changes`

```text
$ ixora audit -i prod
  TIME      ACTOR       ACTION                     TARGET          CHANGE
 ─────────────────────────────────────────────────────────────────────────────────────────
  2m ago    admin       user.assigned              devuser         member → analyst
  10m ago   devuser     service_account.assigned   sa:ci-nightly   – → mcp-client
  1h ago    admin       role.set_scopes            mcp-client      +agents:run +teams:run
  1h ago    admin       role.set_scopes            mcp-client      created: 1 scope
  2d ago    migration   user.assigned              devuser         – → member
  5d ago    admin       role.removed               old             removed (2 scopes)
```

| Column | Meaning |
|---|---|
| `TIME` | When it happened. `-o wide` shows the UTC time |
| `ACTOR` | Who made the change: a user name, `sa:<name>`, or a system actor (below) |
| `ACTION` | What kind of change |
| `TARGET` | The role, user, or `sa:<account>` the change applies to. The `role:` prefix is dropped |
| `CHANGE` | What changed |

| `ACTION` | Written when | `CHANGE` |
|---|---|---|
| `user.assigned` | A user is invited, `users role` changes their role, `python -m auth invite` assigns one, the bootstrap admin is created, or the boot moves an earlier role into the store | `member → analyst`; `–` stands for none |
| `user.unassigned` | A user is removed | `analyst → –` |
| `service_account.assigned` | `sa create`, `mcp add`, or `sa role` gives an account a role | `– → mcp-client`, or `ops → mcp-client` |
| `role.set_scopes` | `roles create`, `roles edit` (scopes), `roles reset`, or the boot adds new shipped scopes to a built-in role | `created: 3 scopes` for a new role, else the diff: `+agents:run −vault:read`, or `+3 −1` when the diff is long |
| `role.updated` | `roles edit --description` or `--default` | `<before> → <after>` |
| `role.removed` | `roles delete` | `removed (2 scopes)` |

- System actors: `boot` for the instance's start-up steps, `container-exec` for `python -m auth invite` run in the API container, and `migration` for the step that moved each existing person's role into the role store.
- An assignment that changes nothing writes no row.
- The change trail has no retention limit.

---

## `decisions`

```text
$ ixora audit decisions --limit 4 -i prod
  TIME      ACTOR           DECISION   TARGET                                       REQUIRED           TOKEN
 ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  40s ago   devuser         allowed    GET /connections                             connections:read   3f0c2b1e.a1b2c3d4e5f6
  1m ago    devuser         denied     GET /secrets (insufficient_scope)            vault:read         3f0c2b1e.a1b2c3d4e5f6
  2m ago    sa:ci-nightly   allowed    POST /mcp                                    -                  c0ffee123456
  2h ago    sa:ci-nightly   denied     GET /agents (service_account_exceeds_role)   agents:read        c0ffee123456
```

| Column | Meaning |
|---|---|
| `TIME` | When the request arrived |
| `ACTOR` | The user, or `sa:<name>` |
| `DECISION` | `allowed`, or `denied` (red) |
| `TARGET` | `METHOD /path`. A denial adds its reason in parentheses |
| `REQUIRED` | The scopes the route needs, or `-` when it needs none |
| `TOKEN` | Which token made the request (below) |

- **Reasons.** A denial's reason is the refusal's error id: `insufficient_scope`, `session_stale`, `session_revoked`, `service_account_exceeds_role`, `no_role`, `schedule_owner_denied`, `authz_read_only`, and the route's own refusals. `--search session_stale` finds them.
- **Token.** The ref ties a decision to one token. For a person it is the first 8 characters of the sign-in key's ID, a dot, and 12 hex characters that tell that sign-in's access tokens apart. For a service account it is 12 hex characters of a hash of the token, so a rotated account shows a new ref. `-o wide` and `-o json` show the full ref.
- **What is allowed.** For a request from a service account or the scheduler, or to one of the instance's own routes such as `/connections`, `allowed` means the response was not `401` or `403`. For a person's request to an AgentOS route such as `/agents`, the authorization check writes the row, so `allowed` means the check admitted the request. A route can still refuse it afterwards, for example because you do not own the agent. That request then has two rows: the check's `allowed` and a `denied` that carries the error id.
- **Scheduled requests.** The instance fires a schedule or a Routine through its system service account `sa:scheduler-worker`. An allowed scheduled request has two rows: agno's row for the dispatch, with actor `sa:scheduler-worker` and reason `scheduler_account_allowed`, and a row with the schedule's owner as the actor. A request agno refuses on the scheduler's role has agno's row alone, with reason `scheduler_account_denied`.
- **Ixora Assistant.** A schedule or Routine that Ixora Assistant pauses, resumes, deletes or runs from the chat (`run_routine` included) has a row with the person as the actor and the route the change stands for as the target, marked `[Ixora Assistant]`, for example `POST /company/routines/<id>/trigger [Ixora Assistant]`. A refusal is recorded too: `not_owner`, `admin_only`, or a missing scope.
- **MCP.** Every message an MCP client sends is one `POST /mcp` row. Each tool call adds a row for the route the tool maps to, such as `POST /agents/{agent_id}/runs`. The tool's name is not recorded.
- **Scopes.** On a denied row, `-o json` shows the scopes the instance recorded for the caller in `metadata.scopes`. An allowed row stores none.

Not recorded: requests with no valid credential (no credential, a person's expired or invalid access token, or an unknown, revoked, or expired service-account token), `429` responses, public paths, `OPTIONS` requests, and WebSockets. A caller without a valid credential cannot grow the trail.

**Retention.** The instance deletes decision rows older than `IXORA_AUDIT_RETENTION_DAYS`, 30 by default (1 to 3650). On a local instance, set `IXORA_AUDIT_RETENTION_DAYS=7` in the `.env` next to its `compose.yaml`, then run `docker compose up -d api` (or `podman compose up -d api`). On any other instance, the operator sets it in the instance's environment.

**Reading the trail is recorded.** Each call to `audit` writes one `allowed` row for the admin who made it, so polling the trail grows it.

---

## Output

- A table in a terminal. `-o wide` shows the full time and the full token ref; narrow terminals hide `TOKEN`, `REQUIRED`, and `ACTION` first.
- `-o json`, or piped output, prints the server's `{data, meta}` envelope with `data` after the `--since` cut. `--json <fields>` prints a flat array.
- A change row is `{created_at, actor, action, target, before, after}`. `created_at` is epoch seconds. `before` and `after` hold what the change replaced and what it wrote: role slugs (`role:analyst`) for an assignment, `{scope, effect}` entries for a scope change, and plain strings for `role.updated` and `role.removed`.
- A decision row is `{created_at, actor, action, target, metadata}`, where `action` is `access.allowed` or `access.denied` and `metadata` is `{required, token, scopes}`.
- A page with no rows prints `No items found.`

---

## Recipes

```bash
ixora audit --search devuser                                  # changes to devuser, or made by devuser
ixora audit --search mcp-client --since 7d                    # who edited the role in a week
ixora audit decisions --search access.denied --since 24h      # every refusal today
ixora audit decisions --search session_stale                  # people whose role changed under an open session
ixora audit decisions --search sa:mcp-claude-code-devuser -o wide   # what one MCP client did
```

---

## Errors

| Message | Cause |
|---|---|
| `Only admins read the audit trail on <instance>.` | `403`: you do not hold the admin role. A service account can read it only if it holds the admin role |
| `The audit trail is not available on <instance>: it needs IXORA_AUTH=token and an Ixora build with the audit trail.` | `404`: the instance runs with authentication off, runs an older build, or has the trail turned off |
| `option '--since <when>' argument '<value>' is invalid. Use 30m, 24h, 7d, or an ISO date or time.` | The value is none of those. A bare number is refused |
| `option '--limit <n>' argument '<value>' is invalid. Must be at most 1000.` | `--limit` is 1 to 1000 |
| `option '--search <text>' argument '<value>' is invalid. Use up to 200 characters.` | The search text is too long |
