---
name: use-ixora
description: >
  Operate the Ixora platform via the `ixora` CLI: install/start/stop the local
  stack, manage one or more IBM i instances (stack or external), configure the
  model provider, run agents/teams/workflows, debug via traces and sessions,
  query the knowledge base and memories, schedule recurring runs, and inspect
  the raw AgentOS HTTP API. Use this skill whenever the user mentions ixora,
  Ixora, AgentOS, the ixora stack, an agent/team/workflow run, a trace, a
  session, a memory, the knowledge base, or anything else routed through an
  ixora instance — even in passing.
allowed-tools: Bash(ixora:*), Bash(which:*), Bash(command:*), Bash(docker:*), Bash(podman:*), Bash(curl:*), Bash(cat:*), Bash(ls:*), Bash(grep:*), Bash(tail:*), Bash(jq:*)
---

# use-ixora

The `ixora` CLI exposes **two command trees** with different targeting:

| Tree | Lives at | Talks to | Honors `--instance` / `--url`? |
|---|---|---|---|
| **Stack** | `ixora stack <cmd>` | local docker/podman compose deployment under `~/.ixora/` | no — always local |
| **Runtime** | `ixora <group> <cmd>` (top-level: `agents`, `teams`, `workflows`, `connections`, `explore`, `whoami`, `login`, `logout`, `ui`, `users`, `service-accounts`, `secrets`, `traces`, `sessions`, `memories`, `learnings`, `knowledge`, `schedules`, `evals`, `approvals`, `metrics`, `components`, `models`, `databases`, `registries`, `status`, `health`, `docs`) | a running AgentOS resolved from `~/.ixora/ixora-systems.yaml` | yes |

Runtime verbs are **plural** (`ixora agents list`, not `ixora agent list`). CRUD verbs are `create`/`update`/`delete` (never `add`/`edit`/`remove`).

## Ground-truth docs

The CLI's `docs/` tree is bundled into this skill as [`docs/`](docs/). It is the **authoritative flag reference** — every command, every flag, every output column. Use it whenever the exact flag set matters, instead of guessing or running `--help` in a loop.

| You need | Read |
|---|---|
| Install walkthrough | [`docs/getting-started.md`](docs/getting-started.md), [`docs/stack/install.md`](docs/stack/install.md) |
| Where state lives | [`docs/configuration.md`](docs/configuration.md) |
| Every top-level flag (`--instance`, `--url`, `--json`, `-o`, `--profile`, …) | [`docs/global-options.md`](docs/global-options.md) |
| Output formats and scripting patterns | [`docs/output-formats.md`](docs/output-formats.md) |
| Error → fix recipes | [`docs/troubleshooting.md`](docs/troubleshooting.md) |
| One specific command | [`docs/stack/*.md`](docs/stack/) and [`docs/runtime/*.md`](docs/runtime/) |

The `references/` files in this skill cover **workflows, gotchas, and patterns the docs don't transcribe** — load them when the routing table below says to.

## Preflight

Before any non-trivial action, verify the environment:

```bash
command -v ixora                                  # CLI installed?
ixora --cli-version                               # CLI version
ixora stack status                                # is a stack actually running?
ixora instances                                     # what instances are registered (all kinds)?
```

If the CLI is missing, install with `npm install -g @ibm/ixora` (Node ≥ 22 required). If `stack status` shows no services running, the runtime commands have no AgentOS to talk to — run `ixora stack install` (first time) or `ixora stack start` (existing install). See [`docs/stack/install.md`](docs/stack/install.md) and [`docs/troubleshooting.md`](docs/troubleshooting.md).

## Instance resolution (the part `--help` won't tell you)

Every `ixora <runtime>` invocation needs a target. The order:

| Inputs | Outcome |
|---|---|
| `--url <url>` supplied | Skip resolution entirely; hit that URL. |
| `--instance <id>` supplied | Always wins over the default. |
| 1 instance available | Implicit pick — no flag needed. |
| 2+ available, default set | Use the default (`ixora instances default <id>`). |
| 2+ available, no default | **Error** — `--instance <id>` (or `IXORA_DEFAULT_INSTANCE`) required. |

"Available" = stack instances with running containers, **all external instances** (always considered available — no docker check), **plus workspace instances whose workspace is running**. `ixora instances` shows the set across all kinds; the default is marked `*`.

Full rules: [`docs/global-options.md`](docs/global-options.md) (see "AgentOS targeting flags") and [`docs/runtime/README.md`](docs/runtime/README.md) (see "Targeting an instance").

## The two "profile" concepts (deconflict before reading further)

`ixora` uses the word "profile" for two different things. The distinction matters:

| Concept | Controls | Set by | Values |
|---|---|---|---|
| **Stack profile** | Which *containers* run | `--profile` flag, `IXORA_PROFILE` in `.env` | `full` / `headless` |
| **Pack selection** | Which *packs* (bundles of agents / teams / workflows / knowledge) an instance loads inside its API container | `--packs` at install; `ixora stack packs select <id>` | all packs, or a subset of pack ids |

When the user says "drop the UI," they mean **stack profile** (which containers run) — that maps to the `headless` profile (its older names `mcp`/`api`/`cli` still work). When they say "pick which agents/packs are enabled" / "trim the components," they mean **pack selection** (which packs load). (Older versions had a third "agent profile" with named values like `security`; it was removed — component selection is now pack selection.)

See [`references/profiles.md`](references/profiles.md) and [`docs/stack/profiles.md`](docs/stack/profiles.md) for the full breakdown.

## Common quick operations

These are frequent enough to run without loading a reference:

```bash
# Stack
ixora stack status                                # services + profile + image
ixora stack start                                 # honor persisted profile
ixora stack restart                               # after config changes
ixora stack logs api-default                      # tail one service
ixora instances                                     # show instances, all kinds (default marked *)
ixora stack config show                           # active config table
ixora stack config set <KEY> <VALUE>              # then ixora stack restart

# Runtime (targets the resolved instance; add --instance <id> to override)
ixora status                                      # AgentOS overview (agents, KBs, dbs)
ixora health                                      # uptime + latency; exits 1 if unhealthy
ixora agents list                                 # registered agents
ixora connections list                            # your stored IBM i sign-ons
ixora connections default [<name>]                # your default: runs unbound slots of built-in agents and agents you applied
ixora explore -c <conn> tables <SCHEMA>           # read the IBM i as one of your connections (read-only)
ixora agents bind <id> <connection>               # pin a profile slot for every user and for schedules
ixora agents run <id> '<message>' --stream        # one-shot or streamed
ixora agents run <id> '<message>' --background     # fire-and-forget; returns run_id
ixora agents runs <run_id> --watch                 # poll a background run to completion
ixora traces list --limit 5                       # newest traces
ixora traces list --status error                  # only failures
ixora sessions runs <session_id>                  # all runs in a session
ixora knowledge search "<query>"                  # vector search
ixora docs list --tag <Tag>                       # discover raw API endpoints
```

For exact flags on any of these, read the matching page in `docs/runtime/` or `docs/stack/`.

## References — load when relevant

`references/` covers workflows and gotchas that the docs don't. Each reference also links into `docs/` for the canonical flag surface. Load only the references the task needs; one is usually enough.

| Surface / intent | Read |
|---|---|
| Install, start/stop, restart, logs, upgrade, uninstall | [`references/stack-lifecycle.md`](references/stack-lifecycle.md) |
| Multi-instance: add/remove/start/stop, stack vs external, env var naming | [`references/systems.md`](references/systems.md) |
| Disambiguate stack profile vs pack selection, switch between them | [`references/profiles.md`](references/profiles.md) |
| Agents / teams / workflows: `run`, `continue` (HITL), `resume` (SSE), `cancel`, `--confirm` cache | [`references/agents-teams-workflows.md`](references/agents-teams-workflows.md) |
| Debug a failed run: traces, sessions, span trees, sessions-vs-traces decision table | [`references/traces-sessions.md`](references/traces-sessions.md) |
| Upload, search, multi-KB rules, the `--from-url` vs `--url` trap | [`references/knowledge.md`](references/knowledge.md) |
| Long-lived user memories: CRUD, topics, stats, optimize | [`references/memories.md`](references/memories.md) |
| Learnings (agno learning stores): list/curate, seed a `learned_knowledge` record to teach agents from a mistake, the namespace rule | [`references/learnings.md`](references/learnings.md) |
| Cron-triggered AgentOS calls: create, pause/resume, trigger, run history | [`references/schedules.md`](references/schedules.md) |
| Eval runs: `accuracy`, `agent_as_judge`, `reliability`, `performance` | [`references/evals.md`](references/evals.md) |
| Raw HTTP API discovery — use `ixora docs` before writing curl | [`references/docs.md`](references/docs.md) |
| Status, health, metrics, approvals, components, models, registries | [`references/observability.md`](references/observability.md) |

For anything else, `ixora <group> --help` and `ixora <group> <verb> --help` are exhaustive.

## Local deployment shape

- **Prereqs:** Node ≥ 22 and a running Docker (or Podman) daemon.
- **Default ports** for the first stack instance: API `18000`, DB `15432`, UI `13000`. Each additional stack instance shifts the API port by `+1` (instance index 1 → `18001`, index 2 → `18002`, …). DB and UI ports are shared.
- **Service names** (pass to `stack logs|restart|stop|start <service>`):
  - `agentos-db` — shared Postgres (per-system DBs live inside this single container)
  - `db-init` — one-shot DB provisioner; only present with 2+ per-system isolated DBs
  - `api-<system_id>` — AgentOS API per stack instance (e.g. `api-default`, `api-prod`); it reaches its IBM i in-process over Mapepire
  - `ui` — Carbon UI (only under `--profile full`)
- Run `ixora stack status` for the live list. The `SERVICE` column is canonical; the CLI also accepts compose container names (`ixora-api-default-1`) but prefer the SERVICE form in scripts.
- **Runtime override:** auto-detection tries `docker compose` then `podman compose` then legacy `docker-compose`. Force one with `--runtime docker` / `--runtime podman` on any `stack` command.

Full container architecture matrix: [`docs/configuration.md`](docs/configuration.md) (see "Container architecture").

## Where state lives

```
~/.ixora/
├── .env                         # provider keys, SYSTEM_<ID>_AGENTOS_KEY credentials, IXORA_* toggles (mode 0600)
├── cache/jwt/                   # short-lived access tokens the CLI exchanged for sign-in keys (mode 0600)
├── ixora-systems.yaml           # registered instances (id, name, kind, url)
├── secrets/<id>.vault.key       # a stack instance's vault key (encrypts stored IBM i passwords) — back it up
├── docker-compose.yml           # generated on every start; do not edit
├── profiles/<id>.yaml           # pack subset for instances that deploy fewer than all packs
└── user_tools/                  # custom tool definitions mounted into api-<id>
```

Edit `.env` via `ixora stack config set <key> <value>` or `ixora stack config edit`. Edit `ixora-systems.yaml` via `ixora instances` (add/remove/default) and `ixora stack add` (stack). Both files survive `uninstall`; `uninstall --purge` only wipes the Postgres volume.

See [`docs/configuration.md`](docs/configuration.md) for full file formats.

## Gotchas

- **`workflows`, `evals`, `approvals`, `schedules`, `workspace` are gated off by default.** They're hidden from `--help` and error out (non-zero) until enabled. Turn one on with `ixora features enable <name>` (persists), or set `IXORA_FEATURE_<NAME>=1` for a single invocation; inspect state with `ixora features list`. If one of these commands errors as "disabled," enable it before retrying.
- **`ixora stack start <external-id>` errors out.** Externals have no local lifecycle — they're URLs that runtime commands route to. Only stack instances respond to `stack start|stop|restart`.
- **Instance ID → env var name**: hyphens become underscores, all uppercased. `my-system` → `SYSTEM_MY_SYSTEM_AGENTOS_KEY` (the instance's credential: the sign-in key `ixora login` stored, or a service-account token). Sign in with `ixora login -i <id>` rather than writing it; write other keys via `ixora stack config set <key> <value>` (never hand-edit `.env`).
- **IBM i credentials live on the instance, not in `.env`.** `ixora connections add --host <host> --user <USER>` pins the Mapepire certificate, signs on, and stores the password in the instance's vault. Your first connection becomes your default (`ixora connections default`): an unbound profile slot runs on it when you run a built-in agent or one you applied. Other users' agents, Studio agents, and every schedule need a binding (`ixora agents bind`, your own connection, for every user); a run with a slot that has neither fails with the fix to run. Commands that change the instance name it (`… on <instance>`); a user of several instances sets a default on each (`--instance`). A 401 means the CLI's credential is missing, revoked, or expired: sign in again with `ixora login -i <id>`; `ixora whoami` shows who the CLI is signed in as and its scopes. A 403 names the scope the caller lacks. `ixora explore -c <connection> schemas|tables|columns|related|describe|validate|sql|services|tool` reads the IBM i through the instance as one of your own connections: read-only whatever its `access`, with the password left in the vault. Use it rather than a local sign-on to see what an agent on that connection sees.
- **Stack profile is sticky.** Once set by `stack start --profile <name>`, subsequent `stop|status|logs|restart|upgrade` calls without `--profile` keep the same shape. Pass `--profile` again to switch.
- **Per-system DB isolation is the default.** Each instance gets its own `ai_<id>` Postgres database inside the shared `agentos-db` container. Consolidate with `ixora stack config set IXORA_DB_ISOLATION shared && ixora stack restart`. Switching modes does not move existing data.
- **An instance deploys all packs unless it has a subset profile.** A subset lives in `~/.ixora/profiles/<id>.yaml` (a `packs:` list); no profile file means every pack (and future packs on upgrade). Change the selection with `ixora stack packs select <id>`, or view it with `ixora stack packs list <id>`.
- **Runtime commands ignore `--profile`.** That flag is install/start-time only. Don't pass it to `ixora agents`, `ixora traces`, etc.
- **`ixora --cli-version` (not `--version`)** reports the CLI version. `ixora stack version` reports CLI + image versions side-by-side.
- **Knowledge commands require `--knowledge-id <id>` when multiple KBs exist.** Find IDs via `ixora status -o json | jq '.knowledge.knowledge_instances[] | {id, name}'`. See [`references/knowledge.md`](references/knowledge.md).
- **`knowledge upload` from a URL uses `--from-url`, NOT `--url`.** The top-level `--url` flag overrides the AgentOS endpoint; using it for an upload silently redirects the entire request to that host.
- **`traces list` has no `--team-id` filter.** Use `--agent-id <member>` to filter by team member, `traces stats --team-id` for rollups, or `traces search --filter '{"team_id":"..."}'` for raw per-trace listing.
- **`traces stats` does NOT accept `--group-by`.** That flag lives on `traces search` only.
- **`sessions delete-all` and `memories delete-all` are batch-by-ID, not filter-based.** Both require `--ids id1,id2,...`; `sessions delete-all` additionally requires a matching `--types` array.
- **`ixora stack packs select <id>` only works on stack instances.** External instances are configured at their AgentOS source, not via ixora's pack picker.
- **`agents continue --confirm/--reject` reads a local 24h cache** at `~/.ixora/agentos-paused-runs/<run_id>.json`. If the cache expired or this machine never saw the pause, pass tool-results JSON explicitly. The cache is **merged on every re-pause** so consecutive `--confirm`s preserve `session_id` automatically. See [`references/agents-teams-workflows.md`](references/agents-teams-workflows.md).
- **`agents run --stream` exits 4 on `RunPaused`** (otherwise 0 = completed, 2 = stream error). Branch on `$?` instead of grepping the log.
- **`ixora agents pending`** lists local paused runs (run_id, agent, age, pending tools); `agents pending <run_id>` pretty-prints the pending tool calls plus the original prompt. Use it to discover what's queued before approving.
- **`agents continue` can be called with just `<run_id>`** — agent_id is read from the cache. The legacy `<agent_id> <run_id>` form still works.
- **`agents run --stream`** (in a TTY) drops you into an inline approve / reject / show-details / quit prompt on each pause by default and continues the same stream — no second invocation, no `--session-id` hunting. Outside a TTY the run is left paused; `--bypass-confirmations` opts out and auto-approves.
- **`ixora chat` is a human-only TUI — never invoke it.** It's a full-screen interactive chat REPL (agents/teams/workflows, inline confirmations) for a person at a terminal; it requires an interactive TTY on both stdin and stdout and exits 1 when piped. For scripted or automated runs always use `ixora agents run` (`--stream`, `--background`, `--bypass-confirmations`). You may *suggest* `ixora chat` to the user for hands-on conversations.
- **`agents init`/`apply`/`diff`/`bind`/`versions`/`rollback`/`delete`** manage the agent definition and its wiring (not its runs) through manifest v2 (`agent.yaml`, `apiVersion: ixora/v2`, schema at `GET /manifests/schema`): `init <dir>` creates a starter agent folder (`agent.yaml`, `instructions.md`, `tools/system.yaml`) named after the agent id; `apply <file|dir>` sends the manifest plus the files it references to the instance, which writes a new version only when the definition changed (`--expect-version N` guards against a concurrent apply); `diff` (or `apply --dry-run`) shows the classified changes without writing; `bind <id> [<slot>=]<connection>...` fills profile slots and persists across applies; `versions` / `rollback <id> <n>` list and switch versions; `delete` archives (the id stays reserved and its schedules are disabled; `ixora components restore <id>` brings the agent back, but the schedules stay disabled until `ixora schedules resume <id>`). A manifest-defined agent is read-only through `components`/the UI (409): change the manifest and re-apply. Unknown manifest keys are rejected (not dropped). **`agents skills push|list|get|delete`** manage the platform skills a manifest's `skills:` list references (a `{path}` entry is pushed automatically by `apply`). The `build-ibmi-agent` skill owns the authoring flow.
- **`agents toolsets list`** shows the curated IBM i toolsets a manifest's `tools.toolsets` can name; `agents toolsets get <name>` drills into one toolset's tools and parameters. Both always emit raw JSON.
- **People sign in; machines use service accounts.** `ixora login` signs a person in (password or one-time `ixc_` code) and stores a sign-in key; `ixora users` (admin) invites people and disables them. `ixora sa create <name> --scope <scope>` mints a scoped `agno_pat_` token for a product, CI job, or process; it runs as `sa:<name>`, so `sessions list` / `traces list --user-id sa:<name>` follow one product. `ixora sa scopes` lists what the caller can grant, including the per-agent form `agents:<agent-id>:run`. See [`docs/runtime/access.md`](docs/runtime/access.md).
- **`agents run --model <provider:id>`** runs once with another catalog model (`ixora models list`); the agent's default is unchanged.
- **`agents set-model <id> [model] | --clear`** sets an agent's default model (an **override**), kept across applies and restarts; only the agent's owner (who first applied it) or an admin may change it, and built-in agents are admin-only (`agents get` shows the model and the rule that picked it: override, manifest preference, or instance default). **`teams set-model <id> [model] [--member <agent_id>]`** switches a **live** team's model (applies to the next run, lasts until the stack restarts). Stack-wide defaults live in the stack registry: `ixora stack models` (list/add/set/show).
- **`agents run --background`** dispatches the run server-side and returns immediately with `{run_id, session_id, status}`. Track it with `agents runs` (list) / `agents runs <run_id> [--watch]` (poll). Background runs are cached at `~/.ixora/agentos-background-runs/<run_id>.json` (7-day TTL). `runs` poll/watch exit codes: `0` completed/running, `2` error, `1` cancelled, `4` paused. Works for `teams` and `workflows` too.
- **`--bypass-confirmations`** is a creation-time flag on `run` (not on `runs`) that auto-approves tool calls needing confirmation. Foreground: the CLI drives it inline. Background: start with `run --background --bypass-confirmations`, then `agents runs <run_id> --watch` honors the recorded intent and drives it — the CLI does not fork a watcher, background it with `nohup … &`.

## Debugging a failed run

The non-obvious path from "something broke" to "I see why":

```bash
ixora status                                          # AgentOS overview
ixora health                                          # uptime + latency; non-zero exit if unhealthy
ixora traces list --limit 5                           # newest traces
ixora traces list --status error --limit 20           # filter to failures across all components
ixora traces list --agent-id <member_id> --limit 20   # filter to one team member's traces
ixora traces get <trace_id>                           # span tree + attributes
ixora sessions runs <session_id>                      # every run in the session
ixora stack logs api-default                          # container-level last resort (service = api-<system_id>)
```

Full pattern (incl. span-tree interpretation): [`references/traces-sessions.md`](references/traces-sessions.md).

## Execution rules

1. Prefer `ixora` over raw `docker compose` / `curl`. The CLI is built for this.
2. Use `--json` (optionally with field projection: `--json id,name`) for reliable parsing.
3. Resolve the target instance before mutating it. Know which instance you're acting on.
4. For destructive actions (`uninstall --purge`, `knowledge delete-all`, `sessions delete`, `memories delete-all`), confirm intent and state impact before executing.
5. After mutations, verify with a read-back (`stack status`, `traces list --limit 1`, `knowledge status <id>`).
