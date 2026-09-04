# CLAUDE.md

`@ibm/ixora` (the `ixora` binary) is the TypeScript CLI users run to deploy and drive an Ixora **AgentOS** stack for IBM i: `ixora stack …` manages the local stack, the runtime groups (`agents`, `teams`, `workflows`, `traces`, `sessions`, …) talk to a running AgentOS. Node ≥22, ESM, TypeScript; build with tsup, tests with vitest. This file owns CLI conventions; workspace orientation lives in the workspace-root `CLAUDE.md`, the platform in `../ixora`.

## Run / dev / verify

```bash
npm run dev -- <command>       # tsx, no build
npm run build                  # tsup → dist/index.js (the `ixora` bin)
npm run lint                   # tsc --noEmit
npx vitest run --dir tests     # NOT bare `npm test`: stray test copies under gitignored .claude/worktrees/ otherwise get picked up
npm install && npm run build && npm link   # global `ixora` for dev
```

## Architecture invariants

- Several top-level command groups (stack, the runtime groups, workspace, skills, features), each with its own doc page under `docs/`. Discover the surface with `--help` — don't restate commands or flags here, they drift.
- `ixora stack` has its own targeting; only runtime commands resolve an AgentOS instance (`--instance`/`--url`). The resolution logic lives in `src/lib/agentos-resolver.ts` — read it, don't work from a summary.
- Reuse what's already here: the docker-compose wrapper (prefer compose profiles; new flags stay backwards compatible) and the existing dependency stack — no parallel runners, alternate bundlers, or new test frameworks.
- Output contract: table in a TTY, JSON when piped or via `-o json` (full `{data, meta}` payload; `--json fields` projects a flat array). JSON is never colorized; honor `NO_COLOR`.

## Errors

Route every user-facing error through the existing helpers — `error`/`die` in `src/lib/ui.ts` (stack commands), `writeError` in `src/lib/agentos-output.ts` and `handleError` in `src/lib/agentos-errors.ts` (runtime commands): `Error:` prefix on stderr, never Commander's lowercase `error:`. Validate input client-side and never report success on a no-op or errored operation. Exit 1 for user/input errors, 2 for genuine system faults. Don't leak backend internals (Python reprs, raw compose commands) — reformat at the CLI layer.

## Testing and docs stay in sync

- **Verify against a live stack.** Build the binary and exercise the changed command against a running AgentOS (`ixora stack start` or a configured instance) before claiming it works — green vitest/tsc is not end-to-end verification. Agents/teams/workflows are tested through `ixora agents run` / `teams run` / `workflows run` (the `use-ixora` skill documents this).
- **Docs move in the same PR as the command surface.** Any added, renamed, or removed command, subcommand, flag, or argument updates that command group's doc page under `docs/`, the docs index tables, and the top-level README command table. There is no automated gate — this is reviewer discipline. A command that isn't in the docs doesn't exist.

## The skills bundle (public)

The skills bundle under `plugins/use-ixora/` (`use-ixora`, `build-ibmi-agent`) ships in the public npm package; users install it into their coding agents with `ixora skills install`. The `use-ixora` skill's `docs/` is a symlink to this repo's `docs/` tree (swapped for a real copy at `prepack`) — so the docs-lockstep rule above isn't just for human readers: stale docs ship as stale agent knowledge in the next release. Keep skill prose agent-agnostic — no `.claude` paths, no "Claude Code" — and discovery-oriented (`--help` over flag enumeration). Skills must never read `.env`; env vars go through `ixora config set`. Releases run through the `release-ixora-cli` skill; `package.json` is the single version source of truth.
