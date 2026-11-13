# `ixora features`

Some command groups are experimental and off by default. An off group is hidden from `ixora --help` and refuses to run. `ixora features` turns groups on and off for your user on this machine.

```bash
ixora features                         # same as `features list`
ixora features list
ixora features enable <name>...
ixora features disable <name>...
```

`features` works without a running instance.

## Gated command groups

The feature name is the command name.

| Feature | Unlocks |
|---|---|
| `workflows` | `ixora workflows`: list, get, run, runs, continue, resume, and cancel workflow runs |
| `evals` | `ixora evals`: list, get, run, and delete eval runs |
| `approvals` | `ixora approvals`: list, get, and resolve approval requests; show or set the default approval mode (`mode`) |
| `schedules` | `ixora schedules`: cron schedules for agent, team, and workflow runs. A scheduled run uses the agent's bindings, never a default connection. |
| `workspace` | `ixora workspace`: create and run AgentOS codebases from starter templates |

Running a group that is off prints:

```text
Error: The 'schedules' command is disabled.
  Enable it with: ixora features enable schedules
  See all gated features: ixora features list
```

It exits with status `1`.

---

## `features list`

Shows each feature, whether it is on, and where that setting came from: `env`, `config`, or `default` (off).

```text
$ ixora features list
  FEATURE     ENABLED   SOURCE
 ───────────────────────────────
  workflows   false     default
  evals       true      config
  approvals   false     default
  schedules   false     default
  workspace   true      config
```

Piped output, or `--json`, prints `{"data": [{"feature", "enabled", "source"}]}` with `enabled` as a boolean.

## `features enable` and `features disable`

Both take one or more names. The change applies to the next command; nothing restarts.

```bash
ixora features enable workflows
ixora features enable evals approvals
ixora features disable workspace
```

`enable` warns when an `IXORA_FEATURE_<NAME>` variable in your shell keeps the feature off. An unknown name fails and lists the valid ones.

---

## How the setting is resolved

The first match wins:

1. **Environment**: `IXORA_FEATURE_<NAME>` set to a non-empty value. `1`, `true`, `yes`, and `on` (any case) mean on; any other value means off.
2. **Config file**: `features.<name>` in `~/.ixora/config.yaml`, written by `features enable` and `disable`.
3. **Default**: off.

The environment variable affects only the commands that see it, which suits CI:

```bash
IXORA_FEATURE_EVALS=1 ixora evals list
```

`~/.ixora/config.yaml` is the CLI's own configuration. It is separate from `~/.ixora/.env`, which configures the stack.

```yaml
# Ixora CLI configuration (client-side; managed by `ixora features`)
features:
  workflows: true
  schedules: true
```

A missing or malformed file counts as no setting, so the default (off) applies unless the environment variable is set. A malformed file also prints a warning.

---

## See also

- [`README.md`](README.md): the command surface
- [`configuration.md`](configuration.md): the files under `~/.ixora`
