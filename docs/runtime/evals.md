# `ixora evals`

Manage eval runs — automated correctness/performance tests over agents and teams.

> **Experimental (gated).** The `evals` group is hidden from `ixora --help` by default. Enable it with `ixora features enable evals` (or set `IXORA_FEATURE_EVALS=1`); see `ixora features list`.

```bash
ixora evals list
ixora evals get <eval_run_id>
ixora evals run --agent-id <id>|--team-id <id> --eval-type <t> --input "..." [...]
ixora evals delete --ids id1,id2
```

All subcommands accept `--db-id <id>`.

---

## Eval types

| Type | What it measures | Required extra flag |
|---|---|---|
| `accuracy` | Output matches an expected string | `--expected-output "..."` |
| `agent_as_judge` | Another agent judges the output against criteria | `--criteria "..."` |
| `performance` | Latency / throughput | none |
| `reliability` | Specific tools were called | `--expected-tool-calls "tool1,tool2"` |

---

## `list`

```bash
ixora evals list
ixora evals list --agent-id sql-agent --type accuracy
ixora evals list --json id,name,eval_type
```

| Flag | Purpose |
|---|---|
| `--agent-id <id>` | Filter |
| `--team-id <id>` | Filter |
| `--workflow-id <id>` | Filter |
| `--model-id <id>` | Filter by model used |
| `--type <t>` | Filter by eval type |
| `--limit <n>` | Default `20` |
| `--page <n>` | Default `1` |
| `--sort-by <field>` | Sort field |
| `--sort-order asc\|desc` | Sort direction |
| `--db-id <id>` | Database ID |

Output columns: `ID`, `NAME`, `EVAL_TYPE`, `AGENT_ID`, `OWNER`, `CREATED_AT`. `OWNER` is the user id that created the run — the API key id on an ixora stack — and is blank for runs created before ownership was tracked.

---

## `get <eval_run_id>`

```bash
ixora evals get er_abc
ixora evals get er_abc --json
```

Default fields: `ID`, `Name`, `Eval Type`, `Agent ID`, `Team ID`, `Model ID`, `Owner`, `Input`, `Output`, `Expected Output`, `Score`, `Eval Status`, `Passed Tool Calls`, `Failed Tool Calls`, `Created At`.

Which fields are populated depends on the eval type — the API stores results as `eval_input` / `eval_data` dicts, and the table flattens them:

| Eval type | Populated |
|---|---|
| `accuracy` | `Input`, `Output`, `Expected Output`, `Score` (the run's `avg_score`, 1–10) |
| `agent_as_judge` | `Input`, `Output`, `Score` (`avg_score`; blank under `binary` scoring) |
| `reliability` | `Eval Status`, `Passed Tool Calls`, `Failed Tool Calls` |
| `performance` | none of the above (timing data is in `--json`) |

`--json` prints the raw eval run, including the full `eval_data` (per-iteration results, reasons, timings).

| Flag | Purpose |
|---|---|
| `--db-id <id>` | Database ID |

---

## `run`

Create and execute an eval synchronously. LLM-judge evals can take 30+ seconds.

```bash
# Accuracy
ixora evals run --agent-id sql-agent --eval-type accuracy \
  --input "What is 2+2?" --expected-output "4"

# Agent-as-judge
ixora evals run --agent-id sql-agent --eval-type agent_as_judge \
  --input "Summarize today's job logs" \
  --criteria "Must mention at least three jobs and identify any failures"

# Reliability
ixora evals run --agent-id sql-agent --eval-type reliability \
  --input "Look up the largest table" \
  --expected-tool-calls "db.query,db.describe_table"

# Performance with numeric scoring
ixora evals run --team-id security-team --eval-type performance \
  --input "Run a quick audit" \
  --scoring-strategy numeric --threshold 7 --warmup-runs 2
```

### Required flags

| Flag | Notes |
|---|---|
| Exactly one of `--agent-id <id>` / `--team-id <id>` | The CLI errors if both or neither is provided. |
| `--eval-type <t>` | `accuracy`, `agent_as_judge`, `performance`, or `reliability`. |
| `--input <text>` | Prompt to evaluate. |

### Type-specific required flags

| `--eval-type` | Also required |
|---|---|
| `accuracy` | `--expected-output <text>` |
| `agent_as_judge` | `--criteria <text>` |
| `reliability` | `--expected-tool-calls <csv>` |

### Optional flags

| Flag | Default | Purpose |
|---|---|---|
| `--model-id <id>` | the target's configured model | Judge model for `accuracy` / `agent_as_judge`; must be paired with `--model-provider` |
| `--model-provider <name>` | the target's configured provider | Provider of `--model-id`, spelled as the server reports it (`ixora agents get <id>` → `model.provider`, e.g. `Anthropic`) |
| `--scoring-strategy <s>` | `binary` | `binary` or `numeric` |
| `--threshold <n>` | — | Score threshold (1–10) — only with `numeric` scoring |
| `--warmup-runs <n>` | — | Warmup runs before measurement (useful for `performance`) |
| `--db-id <id>` | — | Database ID |

### Judge model

`accuracy` and `agent_as_judge` score the run with a second model call. The server only uses the model you name when **both** `--model-id` and `--model-provider` are in the request (a lone flag errors client-side); with neither, the CLI reads the evaluated agent's or team's configured model and sends that, so the judge runs on the same provider as the stack — the run's `Model ID` shows what was used. Without this default the server falls back to an OpenAI judge, which fails on a stack that has no OpenAI credentials; that failure is only logged server-side and the run is stored with no results. When a scored run comes back that way the CLI prints `Warning: The judge model returned no score …` instead of a blank `Score` — inspect the judge's run with `ixora traces list --limit 2`.

Result fields are the same as [`get`](#get-eval_run_id): `ID`, `Name`, `Eval Type`, `Agent ID`, `Team ID`, `Model ID`, `Owner`, `Input`, `Output`, `Expected Output`, `Score`, `Eval Status`, `Passed Tool Calls`, `Failed Tool Calls`, `Created At`.

---

## `delete`

```bash
ixora evals delete --ids er_a,er_b,er_c
```

| Flag | Required | Purpose |
|---|---|---|
| `--ids <csv>` | yes | Comma-separated eval run IDs |
| `--db-id <id>` | no | Database ID |

---

## See also

- [`agents.md`](agents.md) — manual runs (an eval is a structured one-off run)
- [`metrics.md`](metrics.md) — aggregated metrics over many runs
