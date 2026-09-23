---
name: build-ibmi-agent
description: >
  Build, create, scaffold, register, or add a custom IBM i agent on a running
  Ixora instance. You describe the agent in an `agent.yaml` manifest (profile
  slots and the IBM i authority they need, curated toolsets, optional custom
  Db2 for i SQL tools, instructions), apply it with `ixora agents apply` —
  it runs on your default IBM i connection; `ixora agents bind` pins its
  profile slots for other users and schedules — versioned, served
  immediately, no restart. Use to make a custom IBM i
  (Db2 for i) SQL agent, or to update / improve / harden one. NOT the
  workbench `ibmi-agent-builder` skill (that scaffolds a standalone local
  app); this targets a running instance via `ixora agents`.
allowed-tools: Bash(ixora:*), Bash(ibmi:*), Bash(command:*), Bash(cat:*), Bash(ls:*), Bash(grep:*), Bash(jq:*), Bash(find:*)
---

# build-ibmi-agent

Build a custom IBM i agent on a running Ixora instance. You write an `agent.yaml` manifest and apply it with `ixora agents apply`; its profile slots run on your default connection, and `ixora agents bind` pins them to connections when other users or schedules run it. Each apply that changes the definition becomes a new version on the instance (labelled with the git tag or branch it came from) and is served immediately — no restart. Keep the manifest folder in git; it's the source of truth.

**Discovery loop:** when a flag or shape is unclear, run `<cmd> --help`, read it, then act. Don't guess. Start with `ixora agents --help` and `ixora agents apply --help`.

## The model

A manifest names no host, user profile, or password. It declares **profile slots** (`profiles:`), each with the IBM i authority its tools need (`requires:`), and each tool names the slot it runs under (`profile:`). A **connection** is an IBM i sign-on stored on the instance (`ixora connections add`); your first one becomes your **default connection** (`ixora connections default`). A slot runs on the connection **bound** to it (`ixora agents bind`, one of your own connections, for every user and schedule; bindings persist across applies), else — when you run an agent you applied — on your default. Working alone you need no binding. Bind for other users, for a slot that must run under a specific (service) profile, and before scheduling: scheduled runs never use a default. A slot with neither refuses to run. `requires` is guidance: apply, diff, and bind report what the slot's user profile (bound, or your default) lacks, with the GRTOBJAUT / GRANT to fix it, and never block.

## Two CLIs, kept straight

| Tool | Role |
|---|---|
| **`ixora`** | platform CLI — connections, apply / diff / bind, run, inspect |
| **`ibmi`** | IBM i CLI — introspect the Db2 for i schema while designing **custom** SQL tools |

A toolset-only agent needs no introspection. For custom tools, point `ibmi` at the system (and ideally the user profile) of the connection you will bind — `ixora connections get <name>` shows its host, user, and system name ([introspection.md](references/introspection.md)).

## Preflight

```bash
ixora instances list          # the instance you target (--instance <id> picks one of several)
ixora whoami                  # the user your token acts as, and your default connection
ixora connections list        # your IBM i sign-ons: system, user, special authorities, access
ixora agents toolsets list    # the curated IBM i toolset catalog (JSON)
```

No suitable connection? `ixora connections add --host <host> --user <USER>` — it shows the Mapepire certificate to trust, then prompts for the password (the first one becomes the default). Leave the password prompt to the user.

## Build

Confirm the plan with the user before applying — it changes the running instance.

**Most agents need only toolsets.** Pick the ones that cover the data (`ixora agents toolsets list`, then `ixora agents toolsets get <name>` to peek inside one), write the manifest, apply. Only design custom SQL tools when no curated toolset covers the query.

Start from `ixora agents init --name "<Name>"` (prints a starter manifest) and save it as `<agent-id>/agent.yaml`. Lead the instructions with *prefer the named SQL tools; fall back to `validate_and_run_sql` only when none fit.* Then choose the slots:

- **One slot** — no `profiles:` key: the agent has the implicit slot `default`, and tools need no `profile:`.
- **Several slots** (e.g. `inspect` to read, `release` to call a procedure that writes) — declare each under `profiles:` with its `requires`; give each tool `profile:`, and set `tools.profile` for the built-in IBM i tools and toolsets (without it, a multi-slot agent has neither).

Manifest keys, `requires`, `options`, `knowledge`: [manifest.md](references/manifest.md). Show the manifest, get explicit confirmation, then:

```bash
ixora agents diff ./<agent-id>          # what apply would change; writes nothing
ixora agents apply ./<agent-id>         # a new version when the definition changed
# -> Applied <agent-id> version 1 (main@3f9c2e1) on <instance>
#      runs as you  default → your default <connection>
#      for other users and schedules: ixora agents bind <agent-id> <connection>
```

With no default connection the report says `Not runnable` instead, and offers `ixora connections default <name>` next to the bind line. Bind when others or a schedule will run the agent, or when a slot needs a specific profile:

```bash
ixora agents bind <agent-id> <connection>                  # the only slot
ixora agents bind <agent-id> inspect=<conn> release=<conn> # several slots
```

Apply and bind list each authority the slot's user profile (bound, or your default) lacks, with the grant that fixes it — relay those to the user (someone with the authority runs them on the IBM i). Apply and diff also check each tool's SQL against its slot's `requires` and report undeclared or unqualified objects.

### Custom SQL tools (only when needed)

Introspect the **real** schema — Db2 for i names differ per system, so never guess. Run `ibmi --help` for the surface.

```bash
ibmi tables <SCHEMA>                               # start here when the schema is named
ibmi validate "<the tool's exact statement>"       # syntax + objects, no execution
```

Then author **read-only, parameterized** tools. The shape is strict — SQL field is `statement` (not `sql`), every tool needs a `description`, and on a multi-slot agent a `profile:`. Declare in the slot's `requires` every object the tools touch. Full shape, gotchas, and the introspection surface: [tool-yaml.md](references/tool-yaml.md), [introspection.md](references/introspection.md).

## Verify

Run the agent. The printed answer is the smoke test:

```bash
ixora agents run <agent-id> "<a focused question>" --session-id smoke-1 --bypass-confirmations
```

To see **what happened** — which tools fired, not just the answer — look at the session or the trace:

```bash
ixora sessions runs smoke-1                       # per-run messages: tool calls + results
ixora traces list --agent-id <agent-id>           # find the run's trace, then `ixora traces get <trace_id> --json`
```

Pin the session with `--session-id <name>` (that name *is* the session id you pass to `sessions runs`) so you know which one to inspect. The verify run is the real proof: schema checks catch SQL syntax, but parameter-type errors surface only at run time. A run's `run_id` is **not** a trace id — the mapping is in [introspection.md](references/introspection.md). Keep the question focused; a broad prompt can exceed the default request timeout (raise it with `--timeout`). Then give the user a couple of example runs to try, each exercising a different tool.

## Update / improve

The manifest is the editable source of truth. Edit it (or its tool files), then diff and apply again:

```bash
ixora agents diff ./<agent-id>     # changes classified as content, surface, or authority
ixora agents apply ./<agent-id>    # `unchanged` when the definition did not change
```

Bindings and a model override (`ixora agents set-model`) persist across applies. `--expect-version <n>` stops the apply if someone else applied first. `ixora agents versions <agent-id>` lists the history; `ixora agents rollback <agent-id> <n>` makes an earlier version current. An applied agent is read-only through `ixora components` and the UI — change the manifest instead. To test and improve an agent, use the probe -> judge -> fix loop in [hardening.md](references/hardening.md). `ixora agents delete <agent-id>` archives it — the id stays reserved; `ixora components restore <agent-id>` brings it back.

## Command surface

`ixora agents` has definition verbs (init, apply, diff, versions, rollback, delete), wiring verbs (bind, set-model), and run/inspect verbs (run, runs, continue, pending, resume, cancel, list, get, toolsets, skills). `ixora agents get <agent-id>` shows the version, the connection each slot runs on for you (`(your default)` when unbound), the resolved model, schedules, and `SCHEDULABLE`. `ixora connections` manages the sign-ons slots bind to. Run `ixora agents --help` for the full list and `ixora agents <verb> --help` for each verb's flags.

## Hard rules

- **`model` is a preference, always `provider:id`** (e.g. `anthropic:claude-sonnet-4-6`) — used only when the instance catalog has it; otherwise the instance default runs.
- **Unknown manifest keys are rejected**, not dropped (a typo errors with the valid-keys list). There is no `stage`, `db`, `sources:`, or tool `source:`.
- **A manifest never carries IBM i credentials.** Access comes only from the connections bound to its slots.
- **`tools`, `dependencies`, and `db` are server-managed** — `options` refuses them.
- **Writes need confirmation.** A tool with `security.readOnly: false` runs only through `run_write_tool`, which pauses for the user to approve, and only on a connection whose `access` allows it.
