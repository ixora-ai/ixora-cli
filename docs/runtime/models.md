# `ixora models`

List the models the targeted AgentOS knows how to load: every model in use by
agents and teams (team members included) plus the configured catalog
(`IXORA_MODELS`, managed by [`ixora stack models add`](../stack/models.md)).

> Not to be confused with [`ixora stack models`](../stack/models.md), which manages the **local deployment's** model registry (env-driven). This page covers the **runtime** view of that registry.

```bash
ixora models list
```

---

## `list`

```bash
ixora models list
ixora models list --limit 50 --page 2
ixora models list --json
```

| Flag | Default | Purpose |
|---|---|---|
| `--limit <n>` | `20` | Page size |
| `--page <n>` | `1` | Page number |

Output columns: `ID` (the bare model ID, no provider prefix), `PROVIDER` (the display name). Combine them as `<provider>:<id>` (lowercased provider) when a command wants a `provider:model-id`.

Example:

```
$ ixora models list

┌──────────────────────────────────┬───────────┐
│ ID                               │ PROVIDER  │
├──────────────────────────────────┼───────────┤
│ claude-sonnet-4-6                │ Anthropic │
│ claude-haiku-4-5                 │ Anthropic │
│ gpt-4o                           │ OpenAI    │
│ gpt-4o-mini                      │ OpenAI    │
└──────────────────────────────────┴───────────┘
Page 1 of 1 — 4 results
```

Use these IDs in:

- `agents set-model <agent_id> <provider:id>` (persistent override) / `teams set-model <team_id> <provider:id>` (live switch)
- an agent manifest's `model` key (a preference, used when the catalog has it)
- `evals run --model-id ...` (the `evals` group is experimental — enable with `ixora features enable evals`)
- `components create/update --config '{"model":"..."}'`
- The `IXORA_AGENT_MODEL` / `IXORA_TEAM_MODEL` / `IXORA_LEADER_MODEL` env vars (set via [`stack models set`](../stack/models.md))

---

## See also

- [`../stack/models.md`](../stack/models.md) — switch the provider for the local deployment
- [`components.md`](components.md) — wire a specific model into a component
