# `ixora models`

List the models the targeted instance can run: every model its agents and
teams use (team members included), plus the configured catalog.

The **catalog** is the instance's default models plus the models added with
[`ixora stack models add`](../stack/models.md) (`IXORA_MODELS`). `agents run
--model` and `agents set-model` accept only catalog models.

`ixora stack models` is different: it changes the local stack's model
configuration. This page covers the running instance's view.

```bash
ixora models list
```

---

## `list`

```bash
ixora models list
ixora models list --limit 50 --page 2
ixora models list -o json
```

| Flag | Default | Purpose |
|---|---|---|
| `--limit <n>` | `20` | Results per page. |
| `--page <n>` | `1` | Page number. |

```text
  ID                  PROVIDER
 ───────────────────────────────
  claude-sonnet-4-6   Anthropic
  claude-opus-4-6     Anthropic
```

- `ID` is the bare model id, with no provider prefix.
- `PROVIDER` is the provider's display name. A model served by a named
  OpenAI-compatible endpoint shows the endpoint name, for example `local`.
- `-o json` prints `{data: [{id, provider}], meta}`. Pagination happens in the
  CLI.

## Using a model id

Commands that take a model want `provider:model-id`: the provider in lowercase,
a colon, then the id. For example, `anthropic:claude-opus-4-6`, or
`local:meta-llama/Llama-3.1-8B-Instruct` for an endpoint model.

| Where | What it does |
|---|---|
| `ixora agents run <agent_id> '<message>' --model <provider:model-id>` | One run with this model. |
| `ixora agents set-model <agent_id> <provider:model-id>` | The agent's default model. Persists. Owner or admin. |
| `model:` in an agent manifest | A preference, used when the catalog has it. |
| `ixora teams set-model <team_id> <provider:model-id>` | A team's (or member's) model until the instance restarts. |
| `ixora stack models set <provider:model-id>` | The stack default (`IXORA_AGENT_MODEL`; `--team-member` sets `IXORA_TEAM_MODEL`, `--team-leader` sets `IXORA_LEADER_MODEL`). |

`agents set-model` and the model picker read this list. See
[`agents.md`](agents.md#set-model-agent_id-model----clear) for how an agent's
model is resolved.

---

## See also

- [`../stack/models.md`](../stack/models.md): add models to the catalog and set the stack defaults
- [`agents.md`](agents.md): `run --model` and `set-model`
- [`teams.md`](teams.md): `teams set-model`
