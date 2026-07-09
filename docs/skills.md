# Skills

Install the **Ixora skills bundle** into your coding agent so it knows how to drive the `ixora` CLI. The bundle ships inside the `@ibm/ixora` package — no clone or network fetch required.

```bash
ixora skills install
ixora skills list
ixora skills update
```

The bundle contains two skills:

| Skill | What it does |
|---|---|
| `use-ixora` | Operate the platform: install/start/stop the stack, manage instances, run agents/teams/workflows, debug via traces and sessions, query knowledge and memories. |
| `build-ibmi-agent` | Build and harden IBM i agents: introspect Db2 for i, author tool YAML, assemble an agent manifest, apply it. |

---

## `skills install`

Copy the bundled skills into a coding agent's skills directory. Alias: `ixora skills add`.

```bash
ixora skills install                       # auto-detect installed agents, install into the current project
ixora skills install --global              # install into your user directory instead of the project
ixora skills install --yes                 # non-interactive (skip confirmation prompts)
ixora skills install --agent claude-code   # target specific agent(s); repeatable, e.g. --agent claude-code cursor
```

| Flag | Meaning |
|---|---|
| `-g, --global` | Install to your user directory instead of the current project. |
| `-y, --yes` | Skip confirmation prompts (non-interactive). |
| `--agent <agents...>` | Coding agents to install to (e.g. `claude-code cursor`). Default: auto-detect. |

---

## `skills list`

List the skills in the bundle.

```bash
ixora skills list
```

---

## `skills update`

Re-sync already-installed Ixora skills from the bundled `@ibm/ixora` package — run it after upgrading the CLI to pick up skill changes. Alias: `ixora skills upgrade`. A picker lets you choose which installed skills to re-sync; `--yes` updates them all.

```bash
ixora skills update                        # pick which installed skills to re-sync
ixora skills update --yes                  # re-sync every installed Ixora skill
ixora skills update --global               # update skills in your user directory
ixora skills update --agent claude-code    # limit to specific agent(s)
```

---

## See also

- [`../README.md`](../README.md) — the command surface at a glance
- [Getting started](getting-started.md) — first-time setup
