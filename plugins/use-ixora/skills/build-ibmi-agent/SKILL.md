---
name: build-ibmi-agent
description: >
  Build, create, update, and harden a custom IBM i agent on a running Ixora
  stack with `ixora agents create` — the coding-agent counterpart of Ixora's
  in-app agent-builder. You describe the agent in a small `.agent.yaml`
  manifest (curated toolsets, optional custom Db2 for i SQL tools, model,
  instructions), create it via the CLI — DB-backed, served immediately, no
  restart — then verify it on the live stack. Introspection runs the `ibmi`
  binary inside the stack's own container, so the schema you design against is
  the one the agent queries. Use when the user wants to build / create /
  scaffold / register / add a new Ixora agent, make a custom IBM i (Db2 for i)
  SQL agent, build an agent for the ixora stack, or update / improve / harden
  one they already created. NOT the workbench `ibmi-agent-builder` skill (that
  scaffolds a standalone local app); this targets a running stack via
  `ixora agents`.
allowed-tools: Bash(ixora:*), Bash(uv:*), Bash(python3:*), Bash(docker:*), Bash(podman:*), Bash(command:*), Bash(cat:*), Bash(ls:*), Bash(grep:*), Bash(jq:*), Bash(find:*)
---

# build-ibmi-agent

Build a custom IBM i agent the way Ixora's in-app agent-builder does, but driven by you. You write a **friendly `.agent.yaml` manifest** — toolsets, model, instructions, and (optionally) custom SQL tools — and create it with `ixora agents create`. The agent is a DB-backed component: runnable immediately, **no restart**. The manifest is the source of truth — keep it in git; Ixora just holds a copy.

> Grounded in the Ixora wiki: **Building Agents with the CLI** and the **ixora agents** command reference. When a flag or shape is unclear, run `ixora agents create --help` / `ixora agents --help` rather than guessing.

## Two CLIs + one helper — keep them straight

| Tool | Role | You call it |
|---|---|---|
| **`ixora`** | the platform CLI — create / run / inspect the agent on the stack | `ixora agents …`, `ixora status`, `ixora traces …` |
| **`ibmi`** | the IBM i CLI — introspect Db2 for i schema + validate SQL while designing **custom** tools | reached through `$AB ibmi …` (below) |
| **`$AB`** | bundled `scripts/container_ibmi.py` — a thin wrapper that runs the **container's** `ibmi` | `uv run "$AB" ibmi --system <id> -- …` |

`$AB`'s `ibmi` subcommand execs the `ibmi` binary **inside the stack's `api-<id>` container**, which uses the creds Ixora deploys with — so what you introspect is what the agent queries at run time. **Never the host `ibmi`**: its `~/.ibmi` registry is independent of Ixora and may point at a different box. (Container `ibmi` is **managed**-systems only; for external systems introspect via that AgentOS's own agents, or build toolset-only.) You only need `$AB` when adding custom SQL tools — a **toolset-only** agent needs no introspection.

## Preflight

`$AB` is `scripts/container_ibmi.py` inside **this skill's own directory** — the folder you loaded this SKILL.md from. Set `AB` to `<that dir>/scripts/container_ibmi.py`; re-assign it per command (shell state doesn't persist between calls).

```bash
ixora status                          # a running stack with a system to talk to (lists agents, dbs, knowledge)
ixora agents toolsets list            # the curated IBM i toolset catalog — names go in the manifest's `toolsets:`
ixora agents create --help            # the create surface; `ixora agents --help` lists every verb
AB="<this skill's dir>/scripts/container_ibmi.py"   # only needed for custom SQL tools
command -v uv || command -v python3   # uv preferred (no deps to install — the script is stdlib-only)
uv run "$AB" resolve --system <id>    # confirm which managed system/container the `ibmi` passthrough will hit
```

`--system <id>` targets one of several configured systems (`ixora agentos list` / `ixora stack system list` to discover ids); omit it when only one system is configured. Everything below targets the resolved system.

## Build an agent

Confirm the manifest with the user **before** creating (it mutates the running stack).

1. **Clarify** what the agent does and which IBM i data it needs.
2. **Choose toolsets.** `ixora agents toolsets list` (catalog) / `ixora agents toolsets get <name>` (peek inside one). Most agents need only toolsets — skip steps 3–4. A typo'd name is rejected with the valid list.
3. **(Optional) Design custom SQL tools** — only when no curated toolset covers the query. **Introspect the real schema through `$AB ibmi`** — don't guess names. **When the user already named the schema/library, start at `tables <SCHEMA>`** (skip `schemas` — it enumerates the whole system and is row-capped). **Unsure which subcommand exists? Run `-- --help` first** (e.g. ad-hoc SQL is `sql "<SELECT>"`, not `query`):
   ```bash
   uv run "$AB" ibmi --system <id> -- --help                 # the container ibmi's surface
   uv run "$AB" ibmi --system <id> -- tables <SCHEMA>        # start here when the user named the schema
   uv run "$AB" ibmi --system <id> -- columns <SCHEMA> <TABLE>
   uv run "$AB" ibmi --system <id> -- validate "<the tool's exact statement>"   # syntax + objects, no execution
   ```
   Then author **read-only, parameterized** tools (`:param`, `security: { readOnly: true }`). The shape is strict — SQL field is **`statement`** (not `sql`), every tool needs **`source: default`** + a `description`, `parameters` is a list. Full shape + gotchas: [`references/tool-yaml.md`](references/tool-yaml.md).
4. **Write the manifest** (`<agent-id>.agent.yaml`) — keep it in the repo. Lead the instructions with *prefer the named SQL tools; fall back to `validate_and_run_sql` only when none fit*. Manifest keys, `options` (history / memory / session), `knowledge`, `stage`: [`references/manifest.md`](references/manifest.md).
5. **Show the manifest, get explicit confirmation, then create:**
   ```bash
   ixora agents create -f <agent-id>.agent.yaml    # custom tools in a separate file: add --ibmi-tools <file>
   # -> Success: Created agent '<agent-id>' (stage=published, version=1)
   ```
   `--dry-run` prints the resolved spec without touching the server. Use `ixora agents apply -f <file>` instead for an idempotent create-or-update.

### Verify
```bash
ixora agents list                                          # served agents (a draft won't show — see manifest.md)
RID=$(ixora agents run <agent-id> "<a real question>" --bypass-confirmations --json | jq -r .run_id)
ixora traces get "$RID"                                     # span tree = ground truth: did the right tools fire?
```
An agent answering through its **own named tools** runs without pausing (those use `run_tool`, no confirmation); `--bypass-confirmations` only matters if it falls back to raw `validate_and_run_sql` / `run_cl`, which gate (a paused run exits 4). The verify run is the **real proof** — `ibmi validate` and the server's create-time check cover SQL syntax + schema, but parameter-type errors (e.g. Db2 `SQL0418` from a bare `:param` in a select-list) surface only at run time.

**Then hand the user 2–3 copy-paste commands** to try the agent, each exercising a different tool:
```bash
ixora agents run <agent-id> "<question exercising one tool>" --bypass-confirmations
ixora agents run <agent-id> "<a broader question spanning tools>" --bypass-confirmations
```

## Update / improve

The `.agent.yaml` manifest is the editable source of truth — change it and re-apply, or sparse-edit a single field:
- **Re-apply the manifest:** `ixora agents apply -f <agent-id>.agent.yaml` (reports `created` / `updated` / `unchanged`; idempotent, so safe to re-run).
- **Sparse-edit one field:** `ixora agents update <agent-id> --instructions "…"` (or `--model …` / `--toolsets a,b` / `--knowledge "…"`). Requires ≥1 field; everything else is preserved. New version, no restart.
- **Stage a change without serving it:** add `--stage draft`, then `--stage published` to promote.
- **Harden it:** the probe → judge → fix loop in [`references/hardening.md`](references/hardening.md) — load it when the user wants the agent tested or improved.

`ixora agents delete <agent-id>` frees the id and removes the server-side `user_tools/<id>/` copy.

## Command surface

`ixora agents <verb>`: definition verbs `create` · `apply` (upsert; `-f <dir> -R` applies every `*.agent.yaml`) · `update` (sparse) · `delete`; run verbs `run` · `runs` · `continue` · `pending` · `resume` · `cancel`; plus `list` · `get` · `toolsets list|get`. Run `ixora agents <verb> --help` for exact flags. `create` / `apply` / `update` all POST one endpoint (`/agents:apply`, `mode` = the verb); `delete` calls `DELETE /agents/{id}`.

`$AB` (`scripts/container_ibmi.py`) has just two subcommands: `resolve` (confirm the target) and `ibmi` (the container passthrough). `uv run "$AB" --help` for both. It is **only** for introspection — all agent definition is `ixora agents`.

## Gotchas

- **`model` is always `provider:id`** (e.g. `anthropic:claude-sonnet-4-6`) — never a bare name. Unknown manifest keys are **rejected**, not dropped (a typo like `instructionz` errors with the valid-keys list).
- **`tools` and `dependencies` are server-managed** — never put them in `options`; they're the fixed IBM i toolkit + the per-agent tool scope, and are stripped + warned if overridden (`Ignored protected override key(s): …`). The manifest's top-level `db:` (which registry database backs the agent) **is** yours to set; it defaults to the primary one.
- **A draft agent won't appear in `ixora agents list`** (served agents only), though it shows in `ixora components list`. Re-apply with `--stage published` to serve it.
- **Introspect with the container `ibmi`, never the host one.** `$AB ibmi` uses the stack's deploy creds so the schema matches run time; the host `ibmi`'s `~/.ibmi` registry may point elsewhere and let SQL pass `validate` yet fail at run time. [`references/introspection.md`](references/introspection.md).
