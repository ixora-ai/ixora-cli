# `ixora models`

Manage the model catalog of the targeted instance, its default model, and the model providers its models use. Changes made here apply without a restart.

- **Catalog.** The models `agents run --model`, `agents set-model` and a manifest's `model:` accept. It has two sources:
  - `environment`: the instance's environment defaults (`IXORA_AGENT_MODEL`, `IXORA_TEAM_MODEL`, `IXORA_LEADER_MODEL`) and `IXORA_MODELS`. Only a restart changes them.
  - `api`: models an admin adds with `ixora models add`. They apply on the next request.
- **Default model.** The model every agent, team member and team leader runs when nothing else names one. An admin sets it with `ixora models default`, and it wins over the environment default (`IXORA_AGENT_MODEL`). Agents on the default use a new one on their next request; a run in progress finishes on its model. `IXORA_TEAM_MODEL` and `IXORA_LEADER_MODEL`, when the environment sets them, still pin team members and team leaders.
- **Provider.** A named sign-on to a model API. Its name is the model-ID prefix: `vllm-lab:meta-llama/Llama-3.1-8B` runs on the provider `vllm-lab`.
  - `anthropic`, `openai` and `google` are built in: fixed URL, key required.
  - A custom API provider is one of agno's other providers that takes one API key, such as `deepseek`, `xai` or `together`: agno's URL, key required. See [Custom API providers](#custom-api-providers).
  - Any other name is an OpenAI-compatible server (vLLM, LiteLLM, LocalAI, …): a base URL, and a key only when the server needs one.
  - The instance tests the key before it stores it, and keeps it encrypted in its vault. Agents use a new or changed provider on their next model call.
- **Who.** `models list` and `models default` with no model are open to every signed-in user. `models add`, `models remove`, setting or clearing the default, and every `models providers` command need the admin role (`config:write`); a member gets `403`.

A new instance has no provider: an admin stores one with `models providers add`, then sets the default with `models default`.

```bash
ixora models list [--limit <n>] [--page <n>]
ixora models add [provider:model-id]
ixora models remove [provider:model-id]
ixora models default [provider:model-id] [--clear]
ixora models providers list
ixora models providers add [name] [--base-url <url>] [--api-key-stdin | --no-api-key] [--discover]
ixora models providers update [name] [--base-url <url>] [--new-api-key | --api-key-stdin]
ixora models providers check [name]
ixora models providers remove [name]
```

An argument in `[…]` can be omitted in a terminal with table output: the CLI lists the choices. Without a terminal, or with `-o json` or `-o compact`, it is required and the command fails before any request. `default` is the exception: with no argument there, it shows the current default.

The provider's key flags say `api-key`: `--key` and `--key-stdin` are the [global options](../global-options.md) that pass your credential for the request. `add` and `update` refuse a `--key` that is not an Ixora credential (`ixp_…` or `agno_pat_…`), before any request, so a provider key typed there is never sent.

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
  MODEL                              SOURCE        PROVIDER      ADDED BY   DEFAULT
 ───────────────────────────────────────────────────────────────────────────────────
  anthropic:claude-sonnet-4-6        environment   environment
  vllm-lab:meta-llama/Llama-3.1-8B   api           api           admin      *
  openai:gpt-4.1                     api           missing       admin
```

- `MODEL` is the `provider:model-id` value the other commands take.
- `SOURCE` is `environment` or `api` (see above). A model in both is listed once, as `environment`.
- `PROVIDER` says where the prefix's provider comes from: `api` (stored with `models providers add`), `environment` (set in the instance environment), `agno` (a provider agno builds from its own environment variables, such as `ollama`), or `missing`. A run on a model whose provider is `missing` fails until an admin adds the provider.
- `DEFAULT` marks the instance's default model with `*`: exactly one entry.
- `-o json` prints `{data: [CatalogModel], meta}`. Pagination happens in the CLI.

---

## `add [provider:model-id]`

Adds a model to the catalog. Admin only.

```bash
ixora models add vllm-lab:meta-llama/Llama-3.1-8B -i prod
ixora models add -i prod        # choose a provider, then type the model ID
```

With no argument, a terminal lists the instance's providers (stored and environment), then **Add a provider…**. After you choose a provider, you type the model ID, the part after `<provider>:`. **Add a provider…** runs the `providers add` prompts first (a built-in and its key, a custom API provider and its key, or an OpenAI-compatible server's name, URL and optional key). A server that lists its models then offers them, with **Type another model ID** as the last choice. Without a terminal, or with `-o json` or `-o compact`, the model argument is required.

```text
✓ Added vllm-lab:meta-llama/Llama-3.1-8B to the catalog on prod. Agents can use it now.
```

- A model already in the catalog is left as is: `openai:gpt-4.1 is already in the catalog on prod (api).`
- The instance builds the model first. A prefix that is not a built-in provider, an environment provider, an agno provider or a stored provider fails with `400 model_unavailable`, which names the `models providers add` command to run.
- A built-in or custom prefix with no provider yet is accepted. The CLI then prints `No 'openai' provider on prod yet. Add it: ixora models providers add openai`.
- `-o json` prints the server's response: the `CatalogModel` plus `"action": "created"` or `"unchanged"`.

---

## `remove [provider:model-id]`

Removes a model added with `models add`. Admin only.

```bash
ixora models remove vllm-lab:meta-llama/Llama-3.1-8B -i prod
ixora models remove -i prod        # choose from the models added with `models add`, then confirm
```

With no argument, a terminal lists the catalog's `api` models. After you choose one, the CLI asks to confirm (default no); a no prints `Nothing changed.` and exits `0`. With no `api` models, it says to add one with `ixora models add`. A model given by name is removed without a prompt.

```text
✓ Removed vllm-lab:meta-llama/Llama-3.1-8B from the catalog on prod
```

- A model from the instance environment cannot be removed here (`409 model_from_environment`): change the variable and restart.
- A model that agents have as their `set-model` override is refused (`409 model_in_use`). The CLI prints `ixora agents set-model <id> --clear` for each agent.
- The default model set with `models default` is refused too (`409 model_in_use`): change the default or clear it first.
- Manifest agents that prefer a removed model run the instance default on their next load.
- `-o json` prints `{"removed": "<model>"}`.

---

## `default [provider:model-id]`

Shows, sets or clears the instance's default model. Setting and clearing are admin only.

```bash
ixora models default vllm-lab:meta-llama/Llama-3.1-8B -i prod
ixora models default -i prod            # in a terminal: choose from the catalog
ixora models default -i prod -o json    # show the default and its source
ixora models default --clear -i prod    # back to the environment default
```

| Flag | Purpose |
|---|---|
| `--clear` | Remove the default set here. The instance goes back to its environment default. |

- With a model, the CLI sets it. A model outside the catalog is added first, as `models add` does; a model that does not build is refused (`400 model_unavailable`).
- With no model, a terminal with table output lists the catalog for an admin, starting on the current default, which is marked `(current default)`. A member, a run without a terminal, and `-o json` or `-o compact` get the default instead: `Default model on prod: anthropic:claude-sonnet-4-6 (environment)`.
- The source is `api` for a default set here, `environment` for the instance's environment default (`IXORA_AGENT_MODEL`, the deployment YAML, or the built-in fallback).
- A stored default whose model left the catalog or no longer builds is ignored: the instance runs the environment default and logs a warning.
- `--clear` succeeds when no default was set, too.

```text
✓ Default model on prod is now vllm-lab:meta-llama/Llama-3.1-8B. Agents on the default use it on their next request.
```

- Setting the model that is already the default stores nothing and prints `<model> is already the default model on prod (<source>).` An `environment` default stays one, so a later `IXORA_AGENT_MODEL` change still applies.
- Agents with their own model are not affected: a `set-model` override, a per-agent model in the deployment YAML, or a manifest `model:` preference the catalog has.
- `-o json` prints the server's response: `{"model", "source": "api", "previous"}` when setting; `{"model", "source"}` when showing, when the model is already the default, and after `--clear`.

---

## Model providers

### Names

- `anthropic`, `openai` and `google` are the built-in providers. They take no `--base-url` and need a key.
- The [custom API providers](#custom-api-providers) (`deepseek`, `xai`, `together`, …) take no `--base-url` and need a key.
- Any other name is an OpenAI-compatible provider: a lower-case letter, then up to 31 lower-case letters, digits, `_` or `-`. It needs `--base-url`, including the `/v1` path.
- Reserved names are refused (`409 provider_name_reserved`): `custom`, `openai-compatible`, and every other agno provider name, such as `ollama`, `vllm`, `lmstudio`, `litellm`, `azure` and `ibm`. Models with those prefixes use agno's own class and environment variables. To reach such a server through the API, add it under another name at its `/v1` URL, for example `vllm-lab`.
- A provider cannot be renamed.
- Knowledge search and learned knowledge embed with the instance's embedding model (`IXORA_EMBEDDING_MODEL`, default `openai:text-embedding-3-small`). When it is on `openai`, `google`, `openrouter` or an OpenAI-compatible provider, add that provider. `ixora status` shows the embedding model. See [Embedding model](knowledge.md#embedding-model).

### Custom API providers

A custom API provider is one of agno's own model providers that authenticates with one API key. Its name is agno's prefix, so its models are `<name>:<model-id>`, such as `deepseek:deepseek-chat`, and agno's class for the provider builds them.

```bash
ixora models providers add deepseek -i prod           # prompts: API key for deepseek (DEEPSEEK_API_KEY)
ixora models add deepseek:deepseek-chat -i prod
```

- The instance lists the ones its image supports: `providers add` in a terminal, then **Custom API provider**, shows each with the variable agno reads its key from. They include `deepseek`, `xai`, `together`, `fireworks`, `openrouter`, `perplexity` and `nvidia`. Providers that need more than a key (AWS, Azure, Vertex AI), local servers (Ollama, vLLM, LM Studio) and gateways (LiteLLM, Portkey) are not custom providers: add them as an OpenAI-compatible server.
- The key variable is `<NAME>_API_KEY` (`DEEPSEEK_API_KEY`, `XAI_API_KEY`), or agno's own name where it differs (`V0_API_KEY` for `vercel`, `MIMO_API_KEY` for `xiaomi`).
- The instance tests the key against the provider's model list and stores it. A provider that does not list its models is stored with a warning that the key was not checked.
- Set in the instance environment instead, the key variable makes the provider an [environment provider](#environment-providers).

### URLs

An OpenAI-compatible provider's URL:

- is `http` or `https`, with a host and no user info, query string or fragment. One trailing `/` is dropped;
- must resolve. Link-local addresses are refused (`169.254.0.0/16`, `fe80::/10`, and AWS's `fd00:ec2::254`), even when a hostname resolves to one;
- may be loopback or private, such as `http://10.0.0.5:8000/v1`.

A refusal is `400 provider_url_refused`, with the reason.

### Environment providers

An operator can set a provider in the instance environment instead: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_BASE_URL` for `anthropic`; `OPENAI_API_KEY` or `OPENAI_BASE_URL` for `openai`; `GOOGLE_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_GENAI_USE_VERTEXAI` or `GOOGLE_GEMINI_BASE_URL` for `google`; a custom API provider's key variable, such as `DEEPSEEK_API_KEY` for `deepseek`; and each named endpoint in `IXORA_ENDPOINTS`. On a local instance these go in the `.env` next to its `compose.yaml` and apply when the API container is recreated (`docker compose up -d api`, or `podman compose up -d api`).

- The environment wins. `providers list` shows such a provider with `SOURCE` `environment`.
- `add`, `update` and `check` of its name are refused (`409 provider_from_environment`): change the variable and restart the instance.
- A provider stored before the operator set the variable is listed as `api (shadowed)` and is not used. `remove` deletes it.
- These variables cannot be instance secrets: [`ixora secrets set`](secrets.md) refuses them.

### `providers list`

```text
$ ixora models providers list -i prod
  NAME        KIND                SOURCE        BASE URL                          KEY    VERSION   CHECKED
 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  anthropic   anthropic           environment   -                                 set    -         -
  openai      openai              api           -                                 set    2         2026-09-24T19:00:00Z
  vllm-lab    openai-compatible   api           https://vllm.lab.example.com/v1   none   1         -
```

- The environment providers come first, then the stored ones by name.
- `KEY` is `set` or `none`; the key itself is never shown. `VERSION` goes up on every `update`. `CHECKED` is the last `check`.
- `-o json` prints `{data: [ModelProvider]}`.

### `providers add [name]`

The instance tests the key against the provider, then stores it. Nothing is stored when the test fails.

```bash
ixora models providers add -i prod                                      # choose from a list
ixora models providers add openai -i prod                               # masked prompt
printf '%s' "$KEY" | ixora models providers add anthropic --api-key-stdin -i prod
printf '%s' "$KEY" | ixora models providers add deepseek --api-key-stdin -i prod
ixora models providers add vllm-lab --base-url https://vllm.lab.example.com/v1 --no-api-key -i prod
ixora models providers add vllm-lab --base-url https://vllm.lab.example.com/v1 --discover -i prod
```

| Flag | Purpose |
|---|---|
| `--base-url <url>` | The OpenAI-compatible server's URL, including `/v1`. Required for an OpenAI-compatible server; built-in and custom API providers refuse it. |
| `--api-key-stdin` | Read the key from stdin. One trailing newline is dropped. |
| `--no-api-key` | An OpenAI-compatible server without auth. Built-in and custom API providers refuse it. |
| `--discover` | Add every model the server serves to the catalog. OpenAI-compatible only. |

- With no name, a terminal lists `anthropic`, `openai`, `google`, `Custom API provider (deepseek, xai, together, …)` and `OpenAI-compatible server`. A provider the instance already has is shown disabled, with the reason. A built-in then asks for its key. **Custom API provider** lists the instance's custom providers, each with its key variable, then asks for the key: `API key for deepseek (DEEPSEEK_API_KEY)`. A server asks for its name, its base URL, and an optional key. Without a terminal, or with `-o json` or `-o compact`, the name is required.
- Any other name without `--base-url`: the CLI asks the instance whether it is a custom API provider. If not, it is an OpenAI-compatible server, and a terminal with table output asks for the URL. Without one, or with `-o json` or `-o compact`, give `--base-url`.
- Without `--api-key-stdin` or `--no-api-key`, a terminal prompts for the key, masked. For an OpenAI-compatible server the prompt is optional: Enter sends no key. Without a terminal, the CLI stops before it stores anything.
- No flag takes the key on the command line, where it would end up in shell history.
- The test for a built-in provider lists its models with the key. For a custom API provider or an OpenAI-compatible server it reads `GET <base_url>/models`; one that answers `404` or `405` is stored with a warning that the key was not checked.

```text
✓ Added provider openai on prod (key accepted)
✓ Added provider deepseek on prod (key accepted)
✓ Added provider vllm-lab on prod: 12 models served
```

After an OpenAI-compatible server lists its models:

- with `--discover`, the CLI adds each to the catalog;
- on a terminal, a checkbox lists them, none checked, and the CLI adds the ones you choose;
- otherwise, it prints `Add models with: ixora models add vllm-lab:<id>` and the first 20 IDs.

It then prints `✓ Added <k> of <n> models to the catalog`, and `✗ <model>: <reason>` for each model the catalog refused. Any refusal exits `1`.

`-o json` prints the `ProviderResult`. With `--discover` it adds `catalog_added` (the models added) and `catalog_failed` (`[{model, error}]`). JSON output never prompts for a selection.

### `providers update [name]`

Changes a stored provider's key or URL. Agents use the change on their next model call; a run in progress finishes its current model call on the old key.

```bash
ixora models providers update -i prod                                   # choose the provider, then what to change
ixora models providers update openai --new-api-key -i prod                  # masked prompt
printf '%s' "$KEY" | ixora models providers update openai --api-key-stdin -i prod
ixora models providers update vllm-lab --base-url https://vllm2.lab.example.com/v1 -i prod
```

| Flag | Purpose |
|---|---|
| `--base-url <url>` | A new URL for an OpenAI-compatible server. |
| `--new-api-key` | Prompt for a new key, masked. |
| `--api-key-stdin` | Read the new key from stdin. |

- With no name, a terminal lists the stored providers (`SOURCE` `api`); with none, the CLI says to add one with `ixora models providers add`. With no flag, it then asks what to change: a new key, or, for an OpenAI-compatible server, a new URL. A built-in or custom API provider goes straight to the key prompt. With a name, give at least one flag.
- The key is bound to the URL. With `--base-url` and no key flag, the CLI reads the provider first; if it has a key, a terminal prompts for it again, and without a terminal the CLI asks for `--api-key-stdin`. A new URL chosen in the terminal follows the same rule. The instance refuses a new URL without the key (`400 provider_key_required`).
- The instance tests the new key or URL before it stores anything.

```text
✓ Updated provider openai on prod (credential version 2). Agents use it on their next model call.
```

`-o json` prints the `ProviderResult`.

### `providers check [name]`

Tests a stored provider's key and URL again, and records when. With no name, a terminal lists the stored providers, as for `update`.

```text
✓ Provider openai on prod: key accepted
✓ Provider vllm-lab on prod: 12 models served
```

A built-in or custom API provider's line says `key accepted` unless a warning says the key was not checked.

An OpenAI-compatible server's served IDs follow, the first 20. `-o json` prints the `ProviderResult`.

### `providers remove [name]`

Removes a stored provider and its key. With no name, a terminal lists the stored providers, as for `update`, then asks to confirm (default no); a no prints `Nothing changed.` and exits `0`. A provider given by name is removed without a prompt.

```text
✓ Removed provider vllm-lab on prod
```

- It is refused (`409 provider_in_use`) while a catalog model, an instance default, the learning or web-context model, or a per-agent model set in the image names the provider. The CLI prints the reason, then `ixora models remove <model>` for each model added through the API. Models from the instance environment change there, with a restart.
- A run on a model whose provider was removed fails with `Model provider '<name>' is not configured on this instance. An admin adds it with: ixora models providers add <name>`.
- `-o json` prints `{"removed": "<name>"}`.

---

## Using a model id

Commands that take a model want `provider:model-id`: the provider name, a colon, then the id. For example `anthropic:claude-opus-4-6`, or `vllm-lab:meta-llama/Llama-3.1-8B` for an OpenAI-compatible provider.

| Where | What it does |
|---|---|
| `ixora agents run <agent_id> '<message>' --model <provider:model-id>` | One run with this model. |
| `ixora agents set-model <agent_id> <provider:model-id>` | The agent's default model. Persists. Owner or admin. |
| `model:` in an agent manifest | A preference, used when the catalog has it. |
| `ixora teams set-model <team_id> <provider:model-id>` | A team's (or member's) model until the instance restarts. |
| `ixora models default <provider:model-id>` | The instance's default model, for every agent, member and leader with no model of its own. Applies on the next request. |

`run --model` and `set-model` refuse a model outside the catalog (`400 model_not_in_catalog`); `models default` adds it first. The `set-model` picker lists the catalog. See [`agents.md`](agents.md#set-model-agent_id-model----clear) for how an agent's model is resolved.

---

## JSON shapes

`CatalogModel` (`models list`, and `models add` with `action`):

```json
{"model": "vllm-lab:meta-llama/Llama-3.1-8B", "provider": "vllm-lab", "id": "meta-llama/Llama-3.1-8B",
 "source": "api", "provider_source": "api", "added_by": "admin", "added_at": "2026-09-24T18:02:11Z",
 "default": true}
```

`provider_source` is `api`, `environment`, `agno` or `null`. `added_by` and `added_at` are null for `environment` entries. `default` is true on the instance's default model only (`models list`).

`ModelProvider` (`providers list`):

```json
{"id": "7c1e0f7a-…", "name": "vllm-lab", "kind": "openai-compatible", "source": "api", "active": true,
 "base_url": "https://vllm.lab.example.com/v1", "has_key": true, "credential_version": 2,
 "added_by": "admin", "created_at": "2026-09-24T18:02:11Z", "updated_at": "2026-09-24T18:40:00Z",
 "last_checked_at": null}
```

- `kind` is `anthropic`, `openai`, `google`, `custom` or `openai-compatible`; `source` is `api` or `environment`.
- `active` is false only for a stored provider an environment provider shadows.
- An environment provider has `id`, `credential_version`, `added_by` and the timestamps null.

`ProviderResult` (`providers add`, `update` and `check`) is a `ModelProvider` plus:

- `served_models`: the model IDs an OpenAI-compatible server lists, sorted; null for a built-in or custom API provider, or when the server does not list them;
- `warning`: a string or null.

`SupportedProvider` (`GET /model-providers/supported`, the custom API providers the instance can add; admin only):

```json
{"name": "deepseek", "kind": "custom", "key_variable": "DEEPSEEK_API_KEY", "checks_key": true,
 "base_url": "https://api.deepseek.com"}
```

---

## Errors

Refusals print the instance's message and exit `1`.

| Error id | Status | Meaning |
|---|---|---|
| `model_unavailable` | 400 | `add`, `default`: the model does not build. Its prefix names no provider on the instance, or the image lacks the provider's package |
| `model_not_found` | 404 | `remove`: the model was not added with `models add` |
| `model_from_environment` | 409 | `remove`: the model comes from the instance environment. The message names the variable |
| `model_in_use` | 409 | `remove`: agents have the model as their `set-model` override, or it is the default set with `models default`. The message names them |
| `invalid_provider` | 422 | A bad name; `--base-url` on a built-in or custom API provider; no URL for an OpenAI-compatible one; no key for a built-in or custom one |
| `provider_not_found` | 404 | `update`, `check` or `remove` of a name that is not stored |
| `provider_name_reserved` | 409 | See [Names](#names) |
| `provider_name_taken` | 409 | `add` of a name already stored. Use `update` |
| `provider_from_environment` | 409 | The instance environment sets this provider. Change it there and restart |
| `provider_in_use` | 409 | `remove` while models name the provider |
| `provider_url_refused` | 400 | The URL breaks the [URL rules](#urls). The message gives the reason |
| `provider_key_required` | 400 | `update --base-url` of a provider with a key, without the key |
| `provider_auth_failed` | 400 | The provider refused the key (HTTP 401 or 403). The message names the provider's error code when it gives one |
| `provider_unreachable` | 400 | The test could not reach the provider, or it answered another error. The message names the status or the connection error |
| `credential_unreadable` | 409 | `check`: the stored key no longer decrypts. Set it again with `update --new-api-key` |
| `vault_unavailable` | 503 | The instance has no usable vault key file |

---

## See also

- [`../getting-started.md`](../getting-started.md#3-choose-a-model): store a provider and set the default on a new instance
- [`secrets.md`](secrets.md): instance secrets; provider settings are refused there
- [`agents.md`](agents.md): `run --model` and `set-model`
- [`teams.md`](teams.md): `teams set-model`
