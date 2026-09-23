# Model Registry

Manage the models your stack can run.

```bash
ixora stack models              # list (default)
ixora stack models add [model]
ixora stack models set [model | endpoint | provider] [--team-member | --team-leader]
ixora stack models show
ixora stack models discover [endpoint]
ixora stack models migrate
ixora stack models endpoint add|list|show|remove
```

> Not to be confused with `ixora models list`, which queries the **AgentOS
> server** for the models it reports. See [`../runtime/models.md`](../runtime/models.md).

Driven by env keys in `~/.ixora/.env`: `IXORA_AGENT_MODEL` (the base model —
inherited by every agent, team member, and team leader), `IXORA_TEAM_MODEL`
and `IXORA_LEADER_MODEL` (optional overrides for team members / team leaders
— unset means inherit the base), `IXORA_MODELS` (the comma-separated
catalog), and `IXORA_ENDPOINTS` (named OpenAI-compatible endpoints). Catalog
entries are registered with AgentOS at startup, so they appear in
`GET /models` and are pickable everywhere.

---

## Named endpoints (vLLM, LiteLLM, LocalAI, …)

An OpenAI-compatible endpoint is a **named pseudo-provider**: you name it
(`local`, `litellm`, …) and its models get IDs like
`local:meta-llama/Llama-3.1-8B-Instruct`. Because each endpoint has its own
prefix, `openai:` always means real OpenAI — endpoints and api.openai.com
coexist in one catalog, and you can configure as many endpoints as you like.

```bash
$ ixora stack models endpoint add
? Endpoint name (becomes the model prefix, e.g. "local"): local
? Base URL: http://host.docker.internal:8000/v1
? API key (leave blank if the endpoint has no auth):
  Probing http://localhost:8000/v1/models … ok (2 models served)
? Add served models to the catalog:
  ◉ meta-llama/Llama-3.1-8B-Instruct
  ◯ mistralai/Mistral-7B-Instruct-v0.3
Saved endpoint "local" (1 model added)
```

Non-interactive:

```bash
ixora stack models endpoint add local --base-url http://host.docker.internal:8000/v1 \
  --api-key "$KEY" --discover        # --discover catalogs everything served
ixora stack models endpoint list     # JSON when piped
ixora stack models endpoint show local
ixora stack models endpoint remove local --prune   # or --keep-models
```

Notes:

- The base URL is the **container-side** address — from inside Docker on
  macOS/Windows use `host.docker.internal`. Probes from your shell translate
  it to `localhost` automatically.
- The bearer token is stored in a flat env key (`IXORA_EP_<NAME>_API_KEY`)
  referenced from the `IXORA_ENDPOINTS` JSON — rotate it with
  `ixora stack config set IXORA_EP_<NAME>_API_KEY <value>`.
- Endpoint names are lowercase (`[a-z][a-z0-9_-]{0,31}`) and may not shadow a
  bundled provider (`anthropic`, `openai`, `google`, `ollama`).
- `endpoint remove` is blocked while catalog entries or the active defaults
  reference the endpoint: pass `--prune` to remove the entries too, or
  `--keep-models` to leave them (they stop resolving and show a warning in
  `models list`).

### `models discover [endpoint]`

Read-only: list what an endpoint currently serves (implicit when only one
endpoint is configured; JSON when piped).

```bash
$ ixora stack models discover local
  local:meta-llama/Llama-3.1-8B-Instruct   (in catalog)
  local:mistralai/Mistral-7B-Instruct-v0.3
```

### `models migrate`

Upgrading from the legacy single-endpoint mode (`IXORA_OPENAI_BASE_URL` +
`IXORA_MODEL_PROVIDER=openai-compatible`)? The legacy config keeps working,
with a deprecation warning, until you migrate:

```bash
ixora stack models migrate                 # interactive confirmation
ixora stack models migrate --name local --yes   # non-interactive
```

This creates an endpoint (default name `compat`) from the legacy base URL,
moves `OPENAI_API_KEY` into the endpoint's flat key, and rewrites every
`openai:*` reference to `<name>:*` — behavior-preserving, because legacy mode
routed all `openai:*` traffic to the endpoint anyway. It requires an image
that understands `IXORA_ENDPOINTS` (≥ the first endpoint-aware release; run
`ixora stack upgrade` first). DB-backed agents created via the components API
store their model in Postgres and are not rewritten — the command prints the
`ixora agents set-model` calls to fix them.

---

## `models list`

Default subcommand. Lists the configured registry with routing: the active
base/team-member/team-leader models plus every `IXORA_MODELS` catalog entry.

```bash
$ ixora stack models list

  Configured Models

  * local:meta-llama/Llama-3.1-8B-Instruct  → local (http://host.docker.internal:8000/v1)  (base default)
    local:old-model                         → local   ⚠ likely not served
    anthropic:claude-haiku-4-5              → Anthropic   (team-member default)
    anthropic:claude-opus-4-6               → Anthropic   (team-leader default)
    openai:gpt-4o                           → OpenAI
```

Endpoint entries are probed (2s timeout): models the endpoint no longer
serves are flagged `⚠ likely not served`, unreachable endpoints
`⚠ endpoint unreachable`.

| Flag | Purpose |
|---|---|
| `--json` | Output as JSON (`[{model, provider, roles, endpoint_url?}]`; also the default when piped; skips probing) |

---

## `models add [model]`

Add a model to the registry. Interactive without an argument (provider picker
→ model ID → API key if that provider has none yet); non-interactive with a
`provider:model-id` argument.

```bash
ixora stack models add                              # interactive
ixora stack models add anthropic:claude-opus-4-6    # non-interactive
ixora stack models add local:qwen2.5-coder-32b      # model on endpoint "local"
```

The interactive picker includes an **OpenAI-compatible endpoint** entry: pick
a configured endpoint (its served models are offered) or add a new one inline.

The prefix must be a bundled provider (`anthropic`, `openai`, `google`,
`ollama`) or a configured endpoint — anything else (e.g. `groq:*`) is rejected
because the image can't run it; configure an endpoint or route via LiteLLM
instead, or pass `--force` if you know the image supports it.

If the provider's API key is missing and the session is non-interactive, the
add still succeeds with a hint to run
`ixora stack config set <PROVIDER>_API_KEY <value>`.

Restart to register the model with AgentOS (`GET /models` picks it up at
startup):

```bash
ixora stack restart
```

---

## `models set [model | endpoint | provider] [--team-member | --team-leader]`

Set the base model — inherited by every agent, team member, and team leader
— or an opt-in override for team members (`--team-member`) or team leaders
(`--team-leader`). Passing both is rejected; they configure different roles.

```bash
ixora stack models set                                        # interactive picker (choose base / team-member / team-leader)
ixora stack models set anthropic:claude-opus-4-6              # non-interactive, sets the base model
ixora stack models set openai:gpt-4o --team-member            # team-member override
ixora stack models set anthropic:claude-opus-4-6 --team-leader   # team-leader override
ixora stack models set local                                  # picker scoped to endpoint "local"
```

The picker offers every configured model (see `models list`). Both the
outgoing and the new model stay in the catalog, so switching back never loses
a picker entry. The same runnable-prefix check as `add` applies — hardest
here, because a bad default fails agent startup (`--force` bypasses).

**Legacy surface** — a bare provider name switches the provider defaults
wholesale: sets the base model + API key, and clears any `--team-member` /
`--team-leader` overrides so they re-inherit the new base:

```bash
ixora stack models set anthropic
ixora stack models set openai
ixora stack models set google
ixora stack models set ollama
ixora stack models set custom
```

Providers:

| Provider | Default model | What it asks |
|---|---|---|
| `anthropic` | `claude-sonnet-4-6` | `ANTHROPIC_API_KEY` |
| `openai` | `gpt-4o` | `OPENAI_API_KEY` |
| `google` | `gemini-2.5-pro` | `GOOGLE_API_KEY` |
| `ollama` | `llama3.1` | URL + model name; no key |
| `custom` | you choose | env var name for the key |

Team members and team leaders inherit this model until you set an override
with `models set --team-member` / `--team-leader`.

`ixora stack models set openai-compatible` is deprecated — it redirects to
`models endpoint add` (endpoints are named now).

For Ollama, the picker also verifies connectivity to the URL before writing
the change.

When a single managed local stack is running, the change **applies live** —
no restart needed:

```bash
$ ixora stack models set anthropic:claude-opus-4-6
Set base model to anthropic:claude-opus-4-6
Applied live to 4 agents, 1 team leader, 4 team members — no restart needed.
```

If the stack is stopped, external, or ambiguous (2+ instances), it falls back
to the usual restart prompt/hint instead:

```
Restart to apply: ixora stack restart
```

---

## `models show`

Provider-centric summary: active provider, the base model and its
team-member / team-leader inheritance, API key status, plus configured
endpoints.

```bash
$ ixora stack models show

  Provider:       Anthropic
  Base model:     anthropic:claude-sonnet-4-6   (all agents, members & leaders)
  Team members:   ↳ inherits base
  Team leaders:   ↳ inherits base
  API key var:    ANTHROPIC_API_KEY (set)

  ── Endpoints ──
  local           http://host.docker.internal:8000/v1  key: IXORA_EP_LOCAL_API_KEY
```

---

## Manual override

You can set the keys directly without the picker:

```bash
ixora stack config set IXORA_AGENT_MODEL 'openai:gpt-4o'
ixora stack config set IXORA_TEAM_MODEL 'openai:gpt-4o-mini'
ixora stack config set IXORA_LEADER_MODEL 'openai:gpt-4o'
ixora stack config set IXORA_MODELS 'openai:gpt-4o,anthropic:claude-opus-4-6'
ixora stack config set OPENAI_API_KEY 'sk-...'
ixora stack restart
```

`models list` / `models show` read from these env vars, so the change is
immediately reflected. `IXORA_ENDPOINTS` is JSON — prefer
`ixora stack models endpoint add`, which also handles the flat API-key vars.

---

## Per-agent / per-team models

The registry sets stack-wide defaults. To give one agent its own model, or to
switch a team member live (for model A/B testing), use the runtime commands:

```bash
ixora agents set-model ibmi-agent anthropic:claude-opus-4-6
ixora teams set-model ibmi-team local:qwen2.5-coder-32b --member ibmi-agent
```

See [`../runtime/agents.md`](../runtime/agents.md) and
[`../runtime/teams.md`](../runtime/teams.md). An agent's override persists
across applies and restarts (`--clear` removes it); a team switch lasts until
the stack restarts. The registry defaults persist.

---

## See also

- [`../configuration.md`](../configuration.md) — `~/.ixora/.env` reference
- [`../runtime/models.md`](../runtime/models.md) — list models exposed by the AgentOS server
