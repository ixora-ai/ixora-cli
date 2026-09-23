# Observability — `status`, `health`, `metrics`, `approvals`, `components`, `models`, `registries`, `databases`

> For exact flag tables on any subcommand, see the matching page under [`../docs/runtime/`](../docs/runtime/). This page covers the workflows and "when to use which" decisions.

These commands answer "what's running, is it healthy, and what did it produce?" Each targets the resolved instance (`--instance` / `--url` apply).

---

## `ixora status` — resource overview

What's loaded on the targeted AgentOS: databases, storage table mapping, agents, teams, workflows, knowledge bases, exposed interfaces.

```bash
ixora status                                                    # full table
ixora status --json                                             # raw /config payload
ixora --instance prod status -o json | jq '.knowledge.knowledge_instances'
```

Use this **first** when wiring an external tool, debugging "why isn't my agent loading," or cross-checking with `ixora stack packs list` (the image's manifest).

Compared to `ixora stack status`: stack-status is *containers*, runtime-status is *what the API thinks is loaded*. They can disagree (e.g. compose says api-default is Up but its components were misconfigured and zero agents loaded).

Source: [`../docs/runtime/status.md`](../docs/runtime/status.md).

---

## `ixora health` — uptime + latency

Pings `/health`. Exits non-zero when unhealthy — wire into scripts and monitors.

```bash
ixora health                                                    # table form
ixora --instance prod health --json                               # JSON; keys mirror the --instance vocabulary
ixora --instance prod health > /dev/null || echo "prod unhealthy"
```

Output fields (`--json`): `ok`, `status`, `url`, `instance_id`, `instantiated_at`, `uptime_seconds`, `latency_ms`.

Exit codes:

| Condition | Exit |
|---|---|
| `status == "ok"` | `0` |
| anything else (incl. HTTP/network errors) | `1` |

Source: [`../docs/runtime/health.md`](../docs/runtime/health.md).

---

## `ixora metrics` — daily rollups

```bash
ixora metrics get                                               # last window the server tracks
ixora metrics get --start-date 2026-05-01 --end-date 2026-05-15
ixora metrics get --start-date 2026-05-01 --json | jq '.metrics[]'
ixora metrics refresh                                           # async server-side rebuild
```

Output columns: `DATE`, `AGENT_RUNS`, `TEAM_RUNS`, `WORKFLOW_RUNS`, `USERS`. Window inclusive on both ends.

Run `metrics refresh` after backfilling traces or when daily aggregates look stale; rerun `metrics get` after a short pause.

For per-run / per-trace detail, use `traces` instead — `metrics` is daily granularity.

Source: [`../docs/runtime/metrics.md`](../docs/runtime/metrics.md).

---

## `ixora approvals` — out-of-band approval workflow

> **Gated command (off by default).** `approvals` is hidden and errors out until enabled: `ixora features enable approvals` (persists) or `IXORA_FEATURE_APPROVALS=1` for one invocation. Check state with `ixora features list`.

Distinct from the inline `agents continue --confirm` pause flow. Approvals exist as first-class objects when a component (typically a workflow) emits one programmatically.

```bash
ixora approvals list                                            # paginated
ixora approvals list --status pending --agent-id sql-agent
ixora approvals get <id>
ixora approvals resolve <id> --status approved --resolved-by alice
ixora approvals resolve <id> --status rejected --resolved-by alice \
  --resolution-data '{"reason":"insufficient justification"}'
```

| Surface | Use when | How to resolve |
|---|---|---|
| Inline `agents continue` | An agent run paused mid-execution on a tool call | `ixora agents continue <agent_id> <run_id> --confirm \| --reject` |
| `approvals list/resolve` | A generic approval object was emitted (any component can emit one) | `ixora approvals resolve <id> --status approved` |

Not sure which? Check the run's trace (`ixora traces list --run-id <run_id>` for its trace id, then `ixora traces get <trace_id>`) — it includes the approval ID (if any) in trace metadata.

Source: [`../docs/runtime/approvals.md`](../docs/runtime/approvals.md).

---

## `ixora components` — agents/teams/workflows as data

Distinct from `ixora stack packs list`, which inspects the packs in the **image manifest**. This is the **live, mutable** component API on the running AgentOS.

```bash
ixora components list                                           # paginated
ixora components list --type agent
ixora components list --include-deleted                         # archived rows too (DELETED_AT column)
ixora components get <id> [--include-deleted]
ixora components create --name "QSYS Audit" --type agent \
  --config '{"model":"anthropic:claude-sonnet-4-6","tools":["db.query"]}'
ixora components update <id> --stage published
ixora components delete <id>                                    # archives (soft delete); the id stays reserved
ixora components restore <id>                                   # undoes an archive; exits 1 (409) if not archived

# Versioned configuration
ixora components config list <id>
ixora components config create <id> --config '<json>'
ixora components config update <id> <version> --config '<json>'    # drafts only — published is immutable
ixora components config delete <id> <version>
```

`STAGE` is typically `draft` or `published`. **Published versions are immutable** — to change one, create a new draft and promote it.

Use this when authoring or editing components at runtime (rare — most components are baked into the image). For "which packs does this image declare?" use `ixora stack packs list` instead.

Source: [`../docs/runtime/components.md`](../docs/runtime/components.md).

---

## `ixora models` — runtime model registry

The models the **running AgentOS** can load: everything in use by agents and teams (team members included) plus the configured catalog (`IXORA_MODELS`, managed by `ixora stack models add`).

```bash
ixora models list
ixora models list --limit 50
```

Output columns: `ID` (the bare model ID, e.g. `claude-sonnet-4-6`), `PROVIDER` (display name, e.g. `Anthropic`). Combine as `<provider>:<id>` (lowercased provider) when a command wants a `provider:model-id`.

Use these IDs in `agents set-model` (a persistent override) / `teams set-model` (live model switch), `evals run --model-id ...`, `components create/update --config '{"model":"..."}'`, or `IXORA_AGENT_MODEL` / `IXORA_TEAM_MODEL` / `IXORA_LEADER_MODEL` env vars (set via `ixora stack models set`).

Not the same as `ixora stack models` (list/add/set/show), which manages the **local deployment's** model registry. See [`../docs/runtime/models.md`](../docs/runtime/models.md) and [`../docs/stack/models.md`](../docs/stack/models.md).

---

## `ixora registries list` — versioned references

Versioned registry entries — typically published component references.

```bash
ixora registries list
ixora registries list --type agent
ixora registries list --name sql-agent --json
```

Output columns: `ID`, `NAME`, `TYPE`, `VERSION`.

The registry is for **published versions** — distinct from the **live components** on the instance. Use `components.md` for the live set, `registries.md` for the version history.

Source: [`../docs/runtime/registries.md`](../docs/runtime/registries.md).

---

## `ixora databases migrate --all | <db_id>` — re-run schema migrations

```bash
ixora databases migrate --all                          # every database the instance owns
ixora databases migrate agentos-db                     # one database (ids: `ixora status`)
ixora databases migrate --all --target-version 2.5.6   # revert to the pre-3.0 schema
```

Prints the server's own verdict. `--all` keeps going past a failing database and then exits 1 listing each failed database under its id — a partial migration never looks like a success. Most users never run this — the API migrates at boot. Reach for `databases migrate` when:

- The boot migration failed part-way (e.g. duplicate schedule names abort the 3.0 migration): fix the cause, then re-run
- A command failed with `Database schema is behind this AgentOS version … Run \`ixora databases migrate --all\`` — the image is newer than the schema
- You're rolling the schema back before re-pinning an older image

Covers the `agentos-db` table set only; knowledge `*_contents` tables are migrated at boot. Run once per `--instance` (each has its own `ai_<id>` database).

Source: [`../docs/runtime/databases.md`](../docs/runtime/databases.md).

---

## Quick recipes

### Confirm a freshly restarted stack is healthy

```bash
ixora stack status                                  # containers Up?
ixora health --json | jq '.ok'                      # API responding?
ixora status -o json | jq '.agents | length'        # agents loaded?
```

### Find unhealthy instances across a multi-instance deployment

```bash
ixora instances list --json | jq -r '.[].id' | while read id; do
  ixora --instance "$id" health --json | jq --arg id "$id" '{instance:$id, ok, latency_ms}'
done
```

### Pending approvals across all instances

```bash
for id in $(ixora instances list --json | jq -r '.[].id'); do
  ixora --instance "$id" approvals list --status pending --json \
    | jq --arg id "$id" '.data[] | {instance:$id, id, type, created_at}'
done
```

### Weekly cost rollup

```bash
ixora metrics get --start-date 2026-05-08 --end-date 2026-05-15 --json \
  | jq '[.metrics[] | .agent_runs_count + .team_runs_count + .workflow_runs_count] | add'
```

---

## Status / health / traces / metrics — which to use

| Need | Use |
|---|---|
| "Is the AgentOS responding?" | `ixora health` |
| "What's loaded on it?" | `ixora status` |
| "What's running on the host?" | `ixora stack status` |
| "What ran today / this week?" | `ixora metrics get` |
| "What just failed?" | `ixora traces list --status error` |
| "What did this specific run do?" | `ixora traces get <trace_id>` |
| "Who's waiting on me to approve something?" | `ixora approvals list --status pending` |

---

## See also

- [`../docs/runtime/status.md`](../docs/runtime/status.md), [`../docs/runtime/health.md`](../docs/runtime/health.md), [`../docs/runtime/metrics.md`](../docs/runtime/metrics.md), [`../docs/runtime/approvals.md`](../docs/runtime/approvals.md), [`../docs/runtime/components.md`](../docs/runtime/components.md), [`../docs/runtime/models.md`](../docs/runtime/models.md), [`../docs/runtime/registries.md`](../docs/runtime/registries.md), [`../docs/runtime/databases.md`](../docs/runtime/databases.md)
- [`traces-sessions.md`](traces-sessions.md) — per-run debug detail
- [`agents-teams-workflows.md`](agents-teams-workflows.md) — the inline approval flow via `agents continue`
