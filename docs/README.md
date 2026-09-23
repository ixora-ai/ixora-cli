# ixora CLI Documentation

`ixora` is the CLI for managing the **ixora** AI agent platform on IBM i — and for talking to the AgentOS server that ships with it.

The CLI exposes two distinct command trees:

| Tree | Lives at | Purpose |
|---|---|---|
| **Stack** | `ixora stack <cmd>` | Manage the local ixora deployment — install, start/stop containers, configure instances, switch models |
| **Runtime** | `ixora <cmd>` (top-level groups) | Talk to a running AgentOS — list/run agents, browse traces, query the knowledge base, manage schedules |
| **Workspace** | `ixora workspace <cmd>` | Create and manage infrastructure workspaces — declare Docker resources in TypeScript and bring them up/down (experimental — enable with `ixora features enable workspace`) |
| **Skills** | `ixora skills <cmd>` | Install/list/update the Ixora skills bundle (use-ixora, build-ibmi-agent) for your coding agent |
| **Features** | `ixora features <cmd>` | Enable or disable experimental command groups (workflows, evals, approvals, schedules, workspace) |

---

## Start here

- [Getting Started](getting-started.md) — install the CLI, run `ixora stack install`, talk to your first agent
- [Configuration](configuration.md) — `~/.ixora/.env`, `ixora-systems.yaml`, where state lives
- [Global Options](global-options.md) — every top-level flag (`--instance`, `--json`, `--output`, …)
- [Output Formats](output-formats.md) — `--output table|wide|json|compact`, `--json id,name`, scripting tips
- [Troubleshooting](troubleshooting.md) — common installation and connection errors
- [Skills](skills.md) — `ixora skills install|list|update`
- [Features](features.md) — `ixora features list|enable|disable`; the `IXORA_FEATURE_<NAME>` env override

---

## Stack commands — `ixora stack ...`

Local-machine operations: provisioning, lifecycle, configuration.

- [Stack overview](stack/README.md)
- [Install](stack/install.md) — first-time setup walkthrough
- [Lifecycle](stack/lifecycle.md) — `start`, `stop`, `restart`, `status`, `logs`, `upgrade`, `uninstall`, `version`
- [Systems](stack/systems.md) — manage multiple IBM i targets (`ixora instances` list/add/remove/default — all kinds; `stack add|remove|list|start|stop|restart` — stack instances)
- [Profiles & deployment shapes](stack/profiles.md) — `--profile full|headless`, pack selection, DB isolation
- [Configuration commands](stack/config.md) — `stack config`, `stack packs`
- [Model registry](stack/models.md) — `stack models list|add|set|show`

---

## Workspace commands — `ixora workspace ...`

Author and manage infrastructure workspaces that declare Docker resources in code.

> **Experimental (gated).** The `workspace` group is hidden from `ixora --help` by default. Enable it with `ixora features enable workspace` (or set `IXORA_FEATURE_WORKSPACE=1`); see `ixora features list`.

- [Workspace overview](workspace.md) — `create`, `up`, `down`, `patch`, `restart`, `config`, `delete`; defining workspaces, resource types, filtering

---

## Runtime commands — `ixora <group> ...`

Direct calls into the AgentOS API on the targeted instance.

- [Runtime overview](runtime/README.md) — instance targeting (`--instance`, `--url`), default instance, externals
- [`chat`](runtime/chat.md) — interactive chat TUI (REPL) for agents, teams, and workflows, with inline confirmations (TTY only)
- [`agents`](runtime/agents.md) — list, get, run (streaming or one-shot), continue paused runs, resume SSE, cancel; apply/diff a manifest, bind profile slots, versions/rollback, set-model
- [`teams`](runtime/teams.md) — list, get, run, continue, resume, cancel, set-model
- [`workflows`](runtime/workflows.md) — list, get, run, continue, resume, cancel — experimental; enable with `ixora features enable workflows`
- [`connections`](runtime/connections.md) — add, list, get, check, update, remove stored IBM i sign-ons (the connections agents run under); default: your default connection
- [`explore`](runtime/explore.md) — read the IBM i as one of your connections, read-only: schemas, tables, columns, related objects, DDL, a statement, SQL services, or a manifest's SQL tool
- [Access](runtime/access.md) — `login`, `logout`, `whoami`, `ui`; `users` (invite, role, disable, enable, reset); `service-accounts` (scopes, create, list, revoke, rotate)
- [`secrets`](runtime/secrets.md) — set, list, remove instance secrets such as provider API keys
- [`sessions`](runtime/sessions.md) — list, get, create, update, delete, runs
- [`traces`](runtime/traces.md) — list, get, stats, search
- [`memories`](runtime/memories.md) — list, get, create, update, delete, topics, stats, optimize
- [`learnings`](runtime/learnings.md) — list, get, create, update, delete, users, delete-user (agno 3.0 learning stores)
- [`knowledge`](runtime/knowledge.md) — upload, list, get, search, status, delete, config
- [`evals`](runtime/evals.md) — list, get, run, delete — experimental; enable with `ixora features enable evals`
- [`approvals`](runtime/approvals.md) — list, get, resolve — experimental; enable with `ixora features enable approvals`
- [`schedules`](runtime/schedules.md) — list, get, create, update, delete, pause, resume, runs, get-run, trigger — experimental; enable with `ixora features enable schedules`
- [`metrics`](runtime/metrics.md) — get, refresh, refresh-status
- [`databases`](runtime/databases.md) — migrate (`--all` or one `<db_id>`)
- [`registries`](runtime/registries.md) — list
- [`components`](runtime/components.md) — list, get, create, update, delete (archive), restore, config
- [`models`](runtime/models.md) — list available models in AgentOS (agents, team members, configured catalog)
- [`status`](runtime/status.md) — AgentOS resource overview
- [`health`](runtime/health.md) — ping `/health`, report uptime and latency
- [`docs`](runtime/docs.md) — inspect the raw HTTP API (`/openapi.json`)

---

## Conventions used in these docs

- `<required>` — argument or option you must provide.
- `[optional]` — argument or option that may be omitted.
- Code blocks show full commands, prefixed with `$` for the input line when output is shown.
- Output samples are shortened with `…` where they would otherwise wrap.

When `ixora` is referenced in flowing text it always means the installed binary (e.g. `npm install -g @ibm/ixora`).
