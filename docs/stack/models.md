# `ixora stack models`

Manages the local stack's models: the catalog of models it can run and the default each agent and team uses.

```bash
ixora stack models                     # same as `models list`
ixora stack models list [--json]
ixora stack models show
ixora stack models add [model] [--force]
ixora stack models set [model | endpoint | provider] [--team-member | --team-leader] [--force]
ixora stack models discover [endpoint] [--json]
ixora stack models endpoint add|list|show|remove
```

Everything here edits `~/.ixora/.env` and applies after a restart. [`ixora models`](../runtime/models.md) changes a running instance instead, with no restart: `ixora models add` adds a model to its catalog, and `ixora models providers add` stores a provider key.

---

## What the settings mean

`stack models` writes these keys in `~/.ixora/.env`:

| Key | Meaning |
|---|---|
| `IXORA_AGENT_MODEL` | The **base model**. Every agent, team member, and team leader uses it unless something overrides it. |
| `IXORA_TEAM_MODEL` | Optional override for team members. Unset means the base model. |
| `IXORA_LEADER_MODEL` | Optional override for team leaders. Unset means the base model. |
| `IXORA_MODELS` | Comma-separated extra catalog entries (`provider:model-id`). |
| `IXORA_ENDPOINTS` | JSON map of named OpenAI-compatible endpoints. |
| `IXORA_EP_<NAME>_API_KEY` | The API key for endpoint `<name>`. |

The instance **catalog** is the base, team-member, and team-leader models plus `IXORA_MODELS`, which the instance reads at startup (a change applies after `ixora stack restart`), plus the models an admin adds to the running instance with `ixora models add`.

The catalog limits what people can choose at run time:

- `ixora agents set-model <agent> <model>` sets an agent's default model. It persists across applies and restarts; `--clear` removes it. Only the agent's owner or an admin can set it.
- `ixora agents run <agent> '<message>' --model <model>` uses another model for one run.
- Both refuse a model that is not in the catalog. Add it to the running instance with `ixora models add`, or here with `ixora stack models add` and a restart.

An agent's model is, in order: its `set-model` override, then its manifest's `model` preference (when the catalog holds it), then the base model.

---

## `models list`

The default subcommand. Lists the catalog, where each model routes, and which default it holds. `*` marks the base model.

```text
$ ixora stack models list

  Configured Models

  * anthropic:claude-sonnet-4-6              → Anthropic (base default, team-member default, team-leader default)
    anthropic:claude-opus-4-6                → Anthropic
    local:meta-llama/Llama-3.1-8B-Instruct   → local (http://host.docker.internal:8000/v1)  ⚠ endpoint unreachable
```

The CLI probes each endpoint with a 2-second timeout. It flags `⚠ likely not served` when the endpoint no longer lists the model, and `⚠ endpoint unreachable` when the probe fails.

`--json`, or piped output, prints `[{model, provider, roles, endpoint_url?}]` without probing.

---

## `models show`

Shows the provider, the base model, the two overrides, the provider's API key (masked), the configured endpoints, and the providers you can switch to.

```text
$ ixora stack models show

  Model Configuration

  ── Provider ─────────────────────────────────────────
  Provider             anthropic
  Base model           anthropic:claude-sonnet-4-6  (all agents, members & leaders)
  Team members         ↳ inherits base
  Team leaders         ↳ inherits base
  ANTHROPIC_API_KEY    sk-a****

  ── Endpoints ────────────────────────────────────────
  local                http://host.docker.internal:8000/v1  key: IXORA_EP_LOCAL_API_KEY
```

---

## `models add [model]`

Adds a model to `IXORA_MODELS`.

```bash
ixora stack models add                              # interactive picker
ixora stack models add anthropic:claude-opus-4-6
ixora stack models add local:qwen2.5-coder-32b      # a model on endpoint "local"
```

- The picker offers Anthropic, OpenAI, Google, Ollama, an OpenAI-compatible endpoint (an existing one or a new one), and Custom.
- The prefix must be a bundled provider (`anthropic`, `openai`, `google`, `ollama`) or a configured endpoint. Anything else, such as `groq:*`, fails because the image cannot run it. `--force` skips the check.
- A provider stored with `ixora models providers add` lives on the instance, not in `.env`, so this check does not see it: add its models with `ixora models add` instead.
- If the provider's API key is missing, a terminal prompts for it. Without a terminal, the model is still added and the CLI prints the `ixora stack config set <PROVIDER>_API_KEY <value>` command to run.

The model is registered after the next restart; in a terminal, the command offers to restart for you. To add it to the running instance now: `ixora models add <model>`.

---

## `models set [model | endpoint | provider]`

Sets the base model, or with `--team-member` or `--team-leader`, that override. The two flags cannot be combined.

```bash
ixora stack models set                                          # pick the role, then the model
ixora stack models set anthropic:claude-opus-4-6                # base model
ixora stack models set openai:gpt-4o --team-member              # team-member override
ixora stack models set anthropic:claude-opus-4-6 --team-leader  # team-leader override
ixora stack models set local                                    # pick from endpoint "local"
```

- The previous and the new model both stay in the catalog, so you can switch back.
- The prefix check from `add` applies, because a default that cannot run stops agents from starting. `--force` skips it.
- With an endpoint name, the picker lists that endpoint's catalog entries and the models it serves.

### When the change applies

`set` writes `.env`. When the CLI can pick a running stack instance without `--instance` (the only one running, or the default), it also switches that instance's running teams' leader and member models and prints what it changed:

```text
==> Set base model to anthropic:claude-opus-4-6
==> Applied live to 1 team leader, 4 team members.
==> Agents pick up the new model on restart.
```

Agents read the base model at startup, so a base change still offers `ixora stack restart`. A `--team-member` or `--team-leader` change touches teams only and ends with `no restart needed`. When no stack instance can be picked (the stack is stopped, the only target is external, or two or more run with no default), or no team changed, the command offers the restart instead.

### Switch provider

A bare provider name replaces the base model with that provider's default and clears both overrides.

| Provider | Base model | Asks for |
|---|---|---|
| `anthropic` | `anthropic:claude-sonnet-4-6` | `ANTHROPIC_API_KEY`, if not set |
| `openai` | `openai:gpt-4o` | `OPENAI_API_KEY`, if not set |
| `google` | `google:gemini-2.5-pro` | `GOOGLE_API_KEY`, if not set |
| `ollama` | `ollama:llama3.1` | Ollama URL and model; checks the URL. No key. |
| `openai-compatible` | `<name>:<model>` | Endpoint name (default `local`), URL, model, and an optional key. Saves a [named endpoint](#named-endpoints). |
| `custom` | you choose | Model strings and the API key variable |

`ollama`, `openai-compatible` and `custom` need a terminal. `--team-member` and `--team-leader` do not apply to a provider switch.

---

## Named endpoints

An OpenAI-compatible server (vLLM, LiteLLM, LocalAI) is a **named endpoint**. Its name is the model prefix: models on endpoint `local` are `local:<served-model-id>`. `openai:` always means OpenAI itself, so endpoints and OpenAI can share one catalog.

### `models endpoint add [name]`

Adds an endpoint, or updates one with the same name. It probes the endpoint's `/models` route and offers the served models for the catalog.

```text
$ ixora stack models endpoint add
✔ Endpoint name (becomes the model prefix, e.g. "local"): local

==> OpenAI-Compatible Endpoint
  Any OpenAI-protocol server: vLLM, LiteLLM, LocalAI, self-hosted fine-tunes, etc.
  Base URL should include the API version (e.g., /v1).

✔ Base URL http://host.docker.internal:8000/v1
✔ API key (leave blank if the endpoint has no auth)
==> Endpoint is reachable (2 models served)
==> Saved endpoint "local"
✔ Add served models to the catalog: meta-llama/Llama-3.1-8B-Instruct
==> Added 1 model to the catalog
  Set one active:  ixora stack models set local:meta-llama/Llama-3.1-8B-Instruct
```

```bash
ixora stack models endpoint add local \
  --base-url http://host.docker.internal:8000/v1 --api-key "$KEY" --discover
```

| Flag | Effect |
|---|---|
| `--base-url <url>` | Base URL, including `/v1`. Required without a terminal. |
| `--api-key <key>` | Bearer token. Omit for an endpoint without auth. |
| `--discover` | Add every served model to the catalog. |

- The base URL is the address **from inside the container**. For a server on your machine, use `host.docker.internal`. Probes run from your shell translate it to `localhost`.
- The key is stored as `IXORA_EP_<NAME>_API_KEY`, never inside the `IXORA_ENDPOINTS` JSON. Rotate it with `ixora stack config set IXORA_EP_<NAME>_API_KEY <value>`.
- Names match `[a-z][a-z0-9_-]{0,31}`. `anthropic`, `openai`, `google`, `ollama`, `custom`, and `openai-compatible` are reserved.
- An unreachable endpoint is saved anyway, with a warning.

### `models endpoint list`, `show`, `remove`

```bash
ixora stack models endpoint list            # name, URL, key, model count (JSON when piped)
ixora stack models endpoint show local      # URL, key status, catalog entries, defaults using it
ixora stack models endpoint remove local --prune
```

`remove` refuses while the base model or an override uses the endpoint: switch those first. When catalog entries use it:

- `--prune` removes those entries too.
- `--keep-models` keeps them. They stop resolving and `models list` flags them.
- With neither flag, a terminal asks; without a terminal, the command fails.

`remove` also deletes the endpoint's `IXORA_EP_<NAME>_API_KEY`.

### `models discover [endpoint]`

Lists what an endpoint serves and marks the models already in the catalog. It changes nothing. The endpoint name is optional when only one exists. It fails when the endpoint is unreachable. JSON when piped.

```text
$ ixora stack models discover local

  Models served by "local" http://host.docker.internal:8000/v1

  local:meta-llama/Llama-3.1-8B-Instruct           (in catalog)
  local:mistralai/Mistral-7B-Instruct-v0.3
```

---

## Set the keys directly

```bash
ixora stack config set IXORA_AGENT_MODEL 'openai:gpt-4o'
ixora stack config set IXORA_TEAM_MODEL 'openai:gpt-4o-mini'
ixora stack config set IXORA_MODELS 'openai:gpt-4o,anthropic:claude-opus-4-6'
ixora stack config set OPENAI_API_KEY 'sk-...'
ixora stack restart
```

Use `models endpoint add` for endpoints: it writes the `IXORA_ENDPOINTS` JSON and the key variable together.

A provider key in `.env` reaches the container's environment, which makes that provider an [environment provider](../runtime/models.md#environment-providers): it wins over a provider stored with `ixora models providers add`, and a new key applies after a restart.

---

## See also

- [`../runtime/agents.md`](../runtime/agents.md): `agents set-model` and `agents run --model`
- [`../runtime/teams.md`](../runtime/teams.md): `teams set-model`, a live switch that lasts until restart
- [`../runtime/models.md`](../runtime/models.md): a running instance's catalog and model providers, changed with no restart
- [`../configuration.md`](../configuration.md): every `.env` key
