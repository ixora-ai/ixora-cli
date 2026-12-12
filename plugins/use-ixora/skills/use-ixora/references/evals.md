# `ixora evals`

An eval runs an agent or team on a prompt and scores the result: against an expected answer, against written criteria, by the tools it called, or by speed.

```bash
ixora evals list [--agent-id <id>] [--type <eval_type>]
ixora evals get [eval_run_id]
ixora evals run (--agent-id <id> | --team-id <id>) --eval-type <type> --input <text> [...]
ixora evals delete --ids <csv>
```

- **Gated.** `evals` is off by default and hidden from `ixora --help`. Turn it on with `ixora features enable evals`, or set `IXORA_FEATURE_EVALS=1`. See `ixora features list`.
- **Scopes.** The shipped `member` role holds `evals:read`, `evals:write`, and `evals:delete`. Roles are editable, so these are the defaults. `ixora roles show member` lists what your instance's role holds. `run` also needs the scope to run the target agent or team; without it the instance answers `403 Access denied to run this agent`.

Every subcommand takes `--db-id <id>` to pick a database when the instance has more than one.

## Eval types

| Type | Measures | Also required |
|---|---|---|
| `accuracy` | A judge model scores the output against an expected answer, 1 to 10 | `--expected-output <text>` |
| `agent_as_judge` | A judge model scores the output against criteria | `--criteria <text>` |
| `reliability` | The run called the expected tools | `--expected-tool-calls <csv>` |
| `performance` | Run time and memory use | — |

---

## `run`

Creates and runs an eval, and waits for the result. Evals with a judge model can take 30 seconds or more.

```bash
# Accuracy
ixora evals run --agent-id ibmi-agent --eval-type accuracy \
  --input 'What is 2+2?' --expected-output '4'

# Agent as judge
ixora evals run --agent-id ibmi-agent --eval-type agent_as_judge \
  --input 'Which jobs are waiting on a message?' \
  --criteria 'Names each job in MSGW status and says what to do next'

# Reliability
ixora evals run --agent-id ibmi-agent --eval-type reliability \
  --input 'List the tables in library ACMEDEV' \
  --expected-tool-calls list_tables

# Performance, with two warm-up runs
ixora evals run --team-id ibmi-team --eval-type performance \
  --input 'Give me a one-line system health summary' --warmup-runs 2
```

| Flag | Default | Purpose |
|---|---|---|
| `--agent-id <id>` or `--team-id <id>` | — | What to evaluate. Exactly one is required |
| `--eval-type <type>` | — | Required. `accuracy`, `agent_as_judge`, `performance`, or `reliability` |
| `--input <text>` | — | Required. The prompt |
| `--expected-output <text>` | — | Required for `accuracy` |
| `--criteria <text>` | — | Required for `agent_as_judge` |
| `--expected-tool-calls <csv>` | — | Required for `reliability`. Comma-separated tool names |
| `--model-id <id>` | the target's model | The model the target runs on for this eval. Pass with `--model-provider`. `<provider>:<id>`, lowercased, must be in the instance's catalog (`ixora models list`), else `400 model_not_in_catalog` |
| `--model-provider <name>` | the target's provider | Provider of `--model-id`, such as `anthropic` (any case) |
| `--scoring-strategy <s>` | `binary` | `binary` (pass or fail) or `numeric` (1 to 10). `agent_as_judge` only |
| `--threshold <n>` | `7` (server) | Passing score, a whole number from 1 to 10. `agent_as_judge` with `numeric` scoring only |
| `--warmup-runs <n>` | `0` (server) | Runs before measuring, for `performance`. The instance accepts 0 to 10 |

### Judge model

`accuracy` and `agent_as_judge` score the run with a second model call, the judge. The judge is the target agent's or team's own model; no flag names a different judge.

- The instance sets the judge only when both `--model-id` and `--model-provider` are in the request. One flag without the other fails before any request.
- With neither flag, the CLI reads the target's model and sends it, so the target and the judge both run on it. With both flags, the target runs on the model you name and the judge stays on the target's own model.
- When the request carries no model (the CLI could not read one from the target), the instance falls back to an OpenAI judge, which fails on an instance with no OpenAI credentials.
- `Model ID` in the result is the model the target ran on for `accuracy`, and the judge's model for `agent_as_judge`.
- If the judge call fails, the instance logs the error and stores the run without a score. The CLI then prints `Warning: The judge model returned no score …`. Find the judge's run with `ixora traces list --limit 2`.

The result has the same fields as [`get`](#get-eval_run_id).

---

## `list`

```bash
ixora evals list
ixora evals list --agent-id ibmi-agent --type accuracy
ixora evals list --json id,name,eval_type
```

| Flag | Default | Purpose |
|---|---|---|
| `--agent-id <id>` | — | Filter by agent ID |
| `--team-id <id>` | — | Filter by team ID |
| `--workflow-id <id>` | — | Filter by workflow ID |
| `--model-id <id>` | — | Filter by model ID |
| `--type <type>` | — | Filter by eval type |
| `--limit <n>` | `20` | Results per page |
| `--page <n>` | `1` | Page number |
| `--sort-by <field>` | — | Sort field |
| `--sort-order <order>` | — | `asc` or `desc` |

Columns: `ID`, `NAME`, `EVAL_TYPE`, `AGENT_ID`, `OWNER`, `CREATED_AT`. `OWNER` is the user who ran the eval: a user name, or `sa:<name>` for a service account. It is blank for runs recorded without an owner.

---

## `get <eval_run_id>`

```bash
ixora evals get 6f2c1a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b
ixora evals get 6f2c1a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b -o json
```

The table shows `ID`, `Name`, `Eval Type`, `Agent ID`, `Team ID`, `Model ID`, `Owner`, `Input`, `Output`, `Expected Output`, `Score`, `Eval Status`, `Passed Tool Calls`, `Failed Tool Calls`, and `Created At`. Which fields are filled depends on the type:

| Type | Filled |
|---|---|
| `accuracy` | `Input`, `Output`, `Expected Output`, `Score` (average, 1 to 10) |
| `agent_as_judge` | `Input`, `Output`, `Score` (blank with `binary` scoring) |
| `reliability` | `Eval Status`, `Passed Tool Calls`, `Failed Tool Calls` |
| `performance` | None; timings are in `-o json` |

`-o json` returns the raw eval run, including `eval_data`: per-iteration results, reasons, and timings.

---

## `delete`

```bash
ixora evals delete --ids 6f2c1a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b,0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d
```

`--ids <csv>` is required.

---

## See also

- [ixora agents](https://ixora-docs.mintlify.app/cli/runtime/agents.md): run an agent by hand
- [ixora traces](https://ixora-docs.mintlify.app/cli/runtime/traces.md): inspect the runs an eval made
- [ixora metrics](https://ixora-docs.mintlify.app/cli/runtime/metrics.md): totals across many runs
