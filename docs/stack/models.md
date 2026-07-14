# Model Registry

Manage the models your stack can run. Four commands:

```bash
ixora stack models              # list (default)
ixora stack models add [model]
ixora stack models set [model | provider] [--team]
ixora stack models show
```

> Not to be confused with `ixora models list`, which queries the **AgentOS
> server** for the models it reports. See [`../runtime/models.md`](../runtime/models.md).

Driven by three env keys in `~/.ixora/.env`: `IXORA_AGENT_MODEL` and
`IXORA_TEAM_MODEL` (the active defaults) plus `IXORA_MODELS` (the
comma-separated catalog). Catalog entries are registered with AgentOS at
startup, so they appear in `GET /models` and are pickable everywhere.

---

## `models list`

Default subcommand. Lists the configured registry: the active agent/team
models plus every `IXORA_MODELS` catalog entry.

```bash
$ ixora stack models list

  Configured Models

  * anthropic:claude-sonnet-4-6   anthropic    (agent default)
    anthropic:claude-haiku-4-5    anthropic    (team default)
    openai:gpt-4o                 openai
    anthropic:claude-opus-4-6     anthropic
```

| Flag | Purpose |
|---|---|
| `--json` | Output as JSON (`[{model, provider, roles}]`; also the default when piped) |

---

## `models add [model]`

Add a model to the registry. Interactive without an argument (provider picker
→ model ID → API key if that provider has none yet); non-interactive with a
`provider:model-id` argument.

```bash
ixora stack models add                              # interactive
ixora stack models add anthropic:claude-opus-4-6    # non-interactive
ixora stack models add groq:llama-3.3-70b-versatile # any Agno provider
```

If the provider's API key is missing and the session is non-interactive, the
add still succeeds with a hint to run
`ixora stack config set <PROVIDER>_API_KEY <value>`.

Restart to register the model with AgentOS (`GET /models` picks it up at
startup):

```bash
ixora stack restart
```

---

## `models set [model | provider] [--team]`

Set the active agent model (or team model with `--team`).

```bash
ixora stack models set                                # interactive picker
ixora stack models set anthropic:claude-opus-4-6      # non-interactive
ixora stack models set openai:gpt-4o --team           # team model
```

The picker offers every configured model (see `models list`). Both the
outgoing and the new model stay in the catalog, so switching back never loses
a picker entry.

**Legacy surface** — a bare provider name switches the provider defaults
wholesale (agent + team model + API key):

```bash
ixora stack models set anthropic
ixora stack models set openai
ixora stack models set google
ixora stack models set ollama
ixora stack models set openai-compatible
ixora stack models set custom
```

Providers:

| Provider | Default agent model | Default team model | What it asks |
|---|---|---|---|
| `anthropic` | `claude-sonnet-4-6` | `claude-haiku-4-5` | `ANTHROPIC_API_KEY` |
| `openai` | `gpt-4o` | `gpt-4o-mini` | `OPENAI_API_KEY` |
| `google` | `gemini-2.5-pro` | `gemini-2.5-flash` | `GOOGLE_API_KEY` |
| `ollama` | `llama3.1` | `llama3.1` | URL + model name; no key |
| `openai-compatible` | you choose | you choose | base URL + API key |
| `custom` | you choose | you choose | env var name for the key |

For Ollama, the picker also verifies connectivity to the URL before writing
the change.

After any change:

```bash
ixora stack restart                     # API picks up the new env vars
```

---

## `models show`

Provider-centric summary: active provider, agent/team models, API key status.

```bash
$ ixora stack models show

  Provider:       Anthropic
  Agent model:    anthropic:claude-sonnet-4-6
  Team model:     anthropic:claude-haiku-4-5
  API key var:    ANTHROPIC_API_KEY (set)
```

---

## Manual override

You can set the keys directly without the picker:

```bash
ixora stack config set IXORA_AGENT_MODEL 'openai:gpt-4o'
ixora stack config set IXORA_TEAM_MODEL 'openai:gpt-4o-mini'
ixora stack config set IXORA_MODELS 'openai:gpt-4o,anthropic:claude-opus-4-6'
ixora stack config set OPENAI_API_KEY 'sk-...'
ixora stack restart
```

`models list` / `models show` read from these env vars, so the change is
immediately reflected.

---

## Per-agent / per-team models

The registry sets stack-wide defaults. To switch a single live agent or team
member (for model A/B testing) use the runtime commands:

```bash
ixora agents set-model ibmi-agent anthropic:claude-opus-4-6
ixora teams set-model ibmi-team openai:gpt-4o --member ibmi-agent
```

See [`../runtime/agents.md`](../runtime/agents.md) and
[`../runtime/teams.md`](../runtime/teams.md). Runtime switches last until the
stack restarts; the registry defaults persist.

---

## See also

- [`../configuration.md`](../configuration.md) — `~/.ixora/.env` reference
- [`../runtime/models.md`](../runtime/models.md) — list models exposed by the AgentOS server
