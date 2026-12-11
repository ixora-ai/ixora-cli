# `ixora filesystems`

An agent applied from a manifest can keep files across runs: the Company files that every agent and person on the instance shares, and a store of its own. The `filesystem` key of the manifest turns them on ([agents.md](agents.md#file-systems-in-a-manifest)). `ixora filesystems` reads those files and manages the stores that several agents share.

```bash
ixora filesystems list [--agent <id>] [--query <text>]
ixora filesystems files [filesystem] [--agent <id>] [--search <text>] [--sort type|size|updated_at] [--desc]
ixora filesystems entries [filesystem] [directory] [--agent <id>]
ixora filesystems read [filesystem] <path> [--agent <id>] [--offset <n>]
ixora filesystems search [filesystem] <text> [--agent <id>] [--dir <directory>]
ixora filesystems stores [name]
ixora filesystems private <name>
ixora filesystems public <name>
```

The list commands take `--limit` (at most 100) and `--page`.

## Name a filesystem

`list` shows every filesystem you can read, with the ID the other commands take: `company` for the Company files, and the store's namespace for an agent's store, such as `shared/acmedev-perf` or `agent/perf-watch`.

```text
$ ixora filesystems list
  ID                           KIND      AGENTS                    FILES   BYTES
 ────────────────────────────────────────────────────────────────────────────────
  agent/notes-keeper/devuser   store     notes-keeper              1       21
  company                      company                             0       0
  shared/acmedev-perf          store     perf-report, perf-watch   1       39
```

A user store's ID ends with your user name.

Instead of an ID, `--agent <id>` reads that agent's store. With `--agent`, the one argument is the path, directory or text: `ixora filesystems read --agent perf-watch findings.md`.

## Read files

- `files` lists files at any depth, across every filesystem you can read or in one. `--search` keeps the files whose contents hold the text and shows the matching line.
- `entries` lists the files and folders directly under one directory, the top one by default.
- `read` prints a file. Without `--offset` it reads the whole file; with `--offset` it reads one part and says where the next one starts.
- `search` finds text in the files of one filesystem, under `--dir` if you give one.

The commands only read. Agents write the files through their tools while they run.

## Who sees what

Every member can run these commands (the `agents:read` scope). The instance then shows each caller only what they may read:

- An agent's store appears to whoever may read the agent. Making a shared store private does not hide its files.
- A store kept per user (`scope: user`) shows you only your own files. This holds for admins too.
- The Company files need the `wiki:read` scope, and the Task folders `tasks:read` as well. The member role holds both.

## Shared stores

A store with `scope: shared` in a manifest is a named store that every agent naming it reads and writes. The first agent applied with the name makes its owner the store's owner.

```text
$ ixora filesystems stores
  NAME           OWNER     PRIVATE   AGENTS                           UPDATED
 ──────────────────────────────────────────────────────────────────────────────────────────
  acmedev-perf   devuser   no        perf-report (read), perf-watch   2026-12-05T01:22:46Z
```

A store is public until its owner or an admin makes it private. A private store attaches only to its owner's agents: `agents diff` and `agents apply` refuse another owner's agent (`403 file_store_private`), and another owner's agent that was applied before loses the store from its next run.

```bash
ixora filesystems private acmedev-perf
ixora filesystems public acmedev-perf
```

`private` and `public` need `components:write`, which the member role holds, and the store's owner or an admin. Anyone else gets `403 not_file_store_owner`.

## JSON

Piped, or with `-o json`, each command prints the instance's response. `read` prints the file's metadata with the whole `content`. `ixora agents get <id> --json` shows an agent's setting under `runtime.filesystem`, with the agents attached to its shared store.
