# `ixora skills`

`ixora skills` installs the Ixora skills bundle into your coding agent, so the agent can drive the `ixora` CLI for you. The bundle ships inside the `@ibm/ixora` package; nothing is cloned or downloaded.

```bash
ixora skills install      # alias: add
ixora skills list
ixora skills update       # alias: upgrade
```

The bundle has two skills:

| Skill | What it does |
|---|---|
| `use-ixora` | Operate the platform: running a local instance with Docker or Podman, instances, sign-in, running agents, teams and workflows, and reading traces, sessions, knowledge and memories. It reads the CLI reference, guides and examples from the docs site (https://ixora-docs.mintlify.app), and falls back to `--help` for the installed CLI. |
| `build-ixora-agent` | Build a custom agent for a database (Postgres, MySQL, SQLite, IBM i, or another MCP Toolbox type): explore the database with `ixora explore` as one of your connections, write an `agent.yaml` manifest whose sources name stored connections, check it with `ixora agents diff`, apply it with `ixora agents apply`, and test it with a verify run. It also writes team manifests for `ixora teams apply`. It reads the manifest and tool formats, the JSON Schemas and the examples from the docs site. |

These are skills for your coding agent. Platform skills, the `SKILL.md` bundles your Ixora agents load at run time, are a different thing: see `ixora agents skills` in [`agents`](runtime/agents.md).

`install` and `update` run `npx skills`, so they need Node.js 22 or later on your `PATH`. Without `npx` they stop with `npx not found. Install Node.js ≥ 22 (it bundles npx) and try again.`

---

## `skills install`

Copy the bundled skills into your coding agent's skills directory, in the current project by default.

| Flag | Purpose |
|---|---|
| `-g, --global` | Install into your user directory instead of the current project. |
| `-y, --yes` | Skip the confirmation prompts. |
| `--agent <agents...>` | The coding agents to install into, such as `claude-code cursor`. Default: every agent detected. |

```bash
ixora skills install                       # detected agents, current project
ixora skills install --global              # your user directory, for every project
ixora skills install --agent claude-code   # one agent
```

---

## `skills list`

List the skills in the bundle. This is the bundle's contents, not what is installed.

```text
$ ixora skills list
  Skill              Description
 ──────────────────────────────────────────────────────────────────────
  use-ixora           Operate the Ixora platform via the ixora CLI
  build-ixora-agent   Build, apply, and test a custom agent for a database
```

---

## `skills update`

Copy the bundled skills over the installed ones. Run it after you upgrade the CLI to pick up skill changes.

- In a terminal it lists the installed Ixora skills, all selected. Clear any you want to leave alone, or press Esc to cancel.
- Without a terminal, or with `--yes`, it updates every installed Ixora skill.
- When no Ixora skills are installed in the target scope, it stops with an error that points you to `ixora skills install`.

| Flag | Purpose |
|---|---|
| `-g, --global` | Update the skills in your user directory instead of the current project. |
| `-y, --yes` | Update every installed Ixora skill without asking. |
| `--agent <agents...>` | The coding agents to update. Default: every agent detected. |

```bash
ixora skills update                     # choose which skills to update
ixora skills update --global --yes      # every skill in your user directory
```

---

## See also

- [Getting started](getting-started.md): first-time setup.
- [CLI documentation index](README.md): every command group.
