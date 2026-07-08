# CLAUDE.md

`@ibm/ixora` (the `ixora` binary) is the TypeScript CLI users run to deploy and drive an Ixora **AgentOS** stack for IBM i. It manages the local stack (`ixora stack …`) and talks to a running AgentOS (`ixora agents | teams | workflows | traces | sessions | …`).

Stack: Node ≥22, ESM (`"type":"module"`), TypeScript ^5.7, Commander v14. Build with **tsup**, dev runner **tsx**, tests with **vitest**. Source in `src/` (`src/index.ts`); built artifacts in `dist/` (the `ixora` bin). The npm package ships `dist`, `plugins`, `.claude-plugin` only.

> This file owns **CLI conventions**. Workspace orientation and cross-repo notes live in the workspace-root `CLAUDE.md`; the platform lives in `../ixora`. Don't restate the same fact across files.

## Run / dev / verify

```bash
npm run dev -- <command>   # tsx, no build
npm run build              # tsup → dist/index.js (the `ixora` bin)
node dist/index.js <args>  # run / verify the compiled binary
npm run lint               # tsc --noEmit (no separate ESLint/Prettier step)
npm test                   # vitest run  (test:watch, test:coverage available)
npm install && npm run build && npm link   # global `ixora` for dev
```

Before a release all three must exit 0: `npx tsc --noEmit`, `npm test`, `npm run build` (never `--skip`/`--force`).

## CLI architecture (preserve this)

- One binary, **two command surfaces**: `ixora stack <cmd>` (manage the local stack) and `ixora <runtime> …` (talk to a running AgentOS: `agents`, `teams`, `workflows`, `traces`, `sessions`, `knowledge`, `memories`, `evals`, `approvals`, `schedules` — plural, top-level, ported from agno-cli).
- **Top-level `ixora --help` shows global options only**; stack-specific options (`--profile`, `--mode`, `--image-version`, `--no-pull`, `--purge`, `--runtime`) live under `ixora stack`.
- **`ixora stack` commands are unaffected by `--instance`** (they have their own targeting). Only runtime commands consume `--instance`/`--url`/`--key`/`--timeout`.
- AgentOS target resolution order: (1) `--url` → use directly; (2) `--instance <name>` from `ixora-systems.yaml`; (3) the configured default if running; (4) the one available instance; (5) else error asking for `--instance`/`IXORA_DEFAULT_INSTANCE`. External instances always count as available.
- **Reuse the existing docker-compose wrapper** — never introduce a parallel runner or new orchestration tooling; prefer compose profiles. New flags stay backwards compatible (default `--mode full` keeps every existing invocation working), and lifecycle flags are honored across all lifecycle commands, touching only the selected profile's containers.
- Output: `table` (default in a TTY), `json` (default when piped, or `-o json`/`--json [fields]`), `compact` (only `agents run`/`continue`). `-o, --output` is canonical; `--json id,name` projects fields on list commands. **JSON output is never colorized.** Honor `--no-color` and `NO_COLOR`. The CLI version flag is `--cli-version`/`-V` (the stack/image version is separate: `ixora stack version`).
- Use the dependency stack already present (commander, @inquirer/prompts, chalk, cli-table3, ora, execa, yaml); don't add alternate bundlers/test runners. Constrain enums with `addOption(new Option(...).choices([...]))`.

## Error & UX rules (recurring audit findings)

- **Every user-facing error: capitalized `Error:` prefix, written to stderr via the `writeError`/`die` helper** — never Commander's lowercase `error:`, `cmd.error()`, or messages on stdout. Centralize in `src/lib/agentos-errors.ts`.
- **Validate input client-side; never silently accept bad input.** Reject empty IDs/filters, NaN/negative `--limit`/`--page`, invalid enum/env-key values, non-file upload paths, bad ISO-8601 timestamps, and invalid JSON for `--payload`/`--filter`/`--state`.
- **Never report success on a no-op or errored op.** Pre-check existence so delete/update on a missing resource errors; detect `status:ERROR` in run responses and exit non-zero.
- Errors must be actionable: echo the offending value and point at the discovery command (`… not found. Run \`ixora <group> list\``). Exit **1** for user/input errors, **2** only for genuine system/stack faults.
- **Don't leak backend internals** — no Python list/class reprs, no raw `docker compose …`, no empty `- :` validation artifacts. Reformat at the CLI layer.

## Working conventions

- **Verify against the live local stack — not just the gate.** Build the binary (`npm run build`) and exercise the changed command against a real running AgentOS stack (`ixora stack start` / a configured instance) before claiming it works. A green `vitest`/`tsc` run is **not** end-to-end verification. The only exception is when the user explicitly asks for a sandbox.
- **The CLI is how agents/teams/workflows get tested** — drive them through `ixora agents run` / `teams run` / `workflows run` against a live stack (this is what the `use-ixora` skill documents), not ad-hoc `curl` or the raw AgentOS API.
- **Keep docs in lockstep with the command surface.** Any change to the command surface — a new/renamed/removed command, subcommand, flag, or argument — must update the docs in the **same PR**: the relevant `docs/stack/` or `docs/runtime/` page, the `docs/**/README.md` index/at-a-glance tables, and the top-level `README.md` command table. A command that isn't in the docs doesn't exist.
- **Commit atomically.** One logical change per commit — never bundle an unrelated refactor with a behavior change. Use conventional-commit prefixes (`feat`/`fix`/`docs`/`chore`/`refactor`). The version bump is its own commit; `package.json` is the single source of truth and the release is driven by the `release-ixora-cli` skill.

## Skills ship in the public package

The `use-ixora` plugin under `plugins/` ships in the **public** `@ibm/ixora` npm package. **Keep its prose agent-agnostic** — never reference `~/.claude`, `.claude`, or "Claude Code"; use full paths and let any coding agent resolve them. Keep `SKILL.md` lean and discovery-oriented (tell agents to run `<cmd> --help`). The skill must **never** read/cat/grep `.env` — env vars are added via `ixora config set`, never by hand.
