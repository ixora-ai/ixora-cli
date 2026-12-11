# CLAUDE.md

Ixora is an experimental open source agent runtime for IBM i, built on **Agno AgentOS**. This repo is `@ibm/ixora` (the `ixora` binary), the TypeScript CLI that drives an Ixora instance. The runtime is in the `ixora` repo, and the public docs are in `mintlify-docs`.

Node ≥22, ESM, TypeScript; build with tsup, tests with vitest. This file owns CLI conventions. Workspace orientation and the conventions that span repos live in the workspace-root `CLAUDE.md`.

## Principles

1. **The CLI is the control plane.** An operator and a user manage an instance through `ixora` commands: users, roles, connections, models, agents, runs. A new platform capability gets a command. Nothing depends on os.agno.com.
2. **The CLI is a client.** It talks to a running AgentOS over HTTP, through `@ibm/agentos-sdk`. It never starts, stops or installs an instance. The operator runs the release's `compose.yaml` with Docker or Podman (`docs/local-instance.md`).
3. **State lives in the instance.** Under `~/.ixora` the CLI keeps what a client needs: the instance list, its credentials and caches. Do not add local state that the instance should hold.
4. **People and coding agents use the same commands.** Output is a table in a terminal and JSON in a pipe. `--help` at every level is the source of truth for the command surface.
5. **Experimental.** Be ambitious and propose the better design. Break and delete: no compatibility shims and no deprecated aliases. Choose the smallest design that works.

## Run / dev / verify

```bash
npm run dev -- <command>       # tsx, no build
npm run build                  # tsup → dist/index.js (the `ixora` bin)
npm run lint                   # tsc --noEmit
npx vitest run --dir tests     # NOT bare `npm test`: stray test copies under gitignored .claude/worktrees/ otherwise get picked up
npm install && npm run build && npm link   # global `ixora` for dev
```

## Architecture invariants

- Several top-level command groups (instances, the runtime groups, skills, features), each with its own doc page under `docs/`. Discover the surface with `--help` — don't restate commands or flags here, they drift.
- Every instance is a URL plus a credential, labeled local or remote from its host; runtime commands resolve one (`--instance`/`--url`). The resolution logic lives in `src/lib/agentos-resolver.ts` — read it, don't work from a summary.
- No container management in the CLI: don't add commands that wrap `docker`/`podman`. Reuse the existing dependency stack — no parallel runners, alternate bundlers, or new test frameworks.
- Output contract: table in a TTY, JSON when piped or via `-o json` (full `{data, meta}` payload; `--json fields` projects a flat array). JSON is never colorized; honor `NO_COLOR`.

## Errors

Route every user-facing error through the existing helpers — `error`/`die` in `src/lib/ui.ts` (local commands such as `instances`), `writeError` in `src/lib/agentos-output.ts` and `handleError` in `src/lib/agentos-errors.ts` (runtime commands): `Error:` prefix on stderr, never Commander's lowercase `error:`. Validate input client-side and never report success on a no-op or errored operation. Exit 1 for user/input errors, 2 for genuine system faults. Don't leak backend internals (Python reprs, raw compose commands) — reformat at the CLI layer.

## Testing and docs stay in sync

- **Verify against a live stack.** Build the binary and exercise the changed command against a running AgentOS (a local instance from the release compose file, or a configured remote one) before claiming it works — green vitest/tsc is not end-to-end verification. Agents/teams/workflows are tested through `ixora agents run` / `teams run` / `workflows run` (the `use-ixora` skill documents this).
- **Docs move in the same PR as the command surface.** Any added, renamed, or removed command, subcommand, flag, or argument updates that command group's doc page under `docs/`, the docs index tables, and the top-level README command table. There is no automated gate — this is reviewer discipline. A command that isn't in the docs doesn't exist.

## The skills bundle (public)

The skills bundle under `plugins/use-ixora/` (`use-ixora`, `build-ixora-agent`) ships in the public npm package; users install it into their coding agents with `ixora skills install`. The `use-ixora` skill's `docs/` is a symlink to this repo's `docs/` tree (swapped for a real copy at `prepack`) — so the docs-lockstep rule above isn't just for human readers: stale docs ship as stale agent knowledge in the next release. Keep skill prose agent-agnostic — no `.claude` paths, no "Claude Code" — and discovery-oriented (`--help` over flag enumeration). Skills must never read a `.env` file: a local instance's settings live in the `.env` beside its `compose.yaml`, which the user edits; instance secrets go through `ixora secrets set`; the CLI's credentials go through `ixora login` or `ixora instances add`. Releases run through the `release-ixora-cli` skill; `package.json` is the single version source of truth.
