# Features

Some command groups are **experimental** and hidden from `ixora --help` by default. `ixora features` turns them on and off per-user.

```bash
ixora features list
ixora features enable <name>
ixora features disable <name>
```

## Gated command groups

| Feature | Unlocks |
|---|---|
| `workflows` | `ixora workflows …` — list/run/continue/resume/cancel multi-step workflows |
| `evals` | `ixora evals …` — list/get/run/delete eval runs |
| `approvals` | `ixora approvals …` — out-of-band approval workflow |
| `schedules` | `ixora schedules …` — cron-based scheduled runs |
| `workspace` | `ixora workspace …` — declare and manage infrastructure workspaces |

Once enabled, a group behaves like any other command tree and shows up in `ixora --help`.

---

## `features list`

Show every gated feature, whether it is enabled, and where that setting came from (`env`, `config`, or the `default` of off).

```bash
ixora features list
```

## `features enable` / `features disable`

Both accept one or more feature names.

```bash
ixora features enable workflows
ixora features enable evals approvals
ixora features disable workspace
```

---

## How a feature's state is resolved

Precedence (first match wins):

1. **Env override** — `IXORA_FEATURE_<NAME>` set to a non-empty value (`1`/`true`/`yes`/`on` = on; anything else = off). E.g. `IXORA_FEATURE_WORKFLOWS=1`.
2. **Config file** — `features.<name>` in `~/.ixora/config.yaml` (written by `ixora features enable`/`disable`).
3. **Default** — off.

The env override is scoped to a single invocation, which is handy in CI:

```bash
IXORA_FEATURE_EVALS=1 ixora evals list
```

`~/.ixora/config.yaml` is the client-side CLI config (separate from `~/.ixora/.env`, which is stack deployment config):

```yaml
# Ixora CLI configuration (client-side; managed by `ixora features`)
features:
  workflows: true
  schedules: true
```

---

## See also

- [`../README.md`](../README.md) — the command surface at a glance
- [Configuration](configuration.md) — `~/.ixora/.env` and `ixora-systems.yaml`
