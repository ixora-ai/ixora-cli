# Introspection — the `ibmi` CLI, and which system it hits

> Custom SQL tools must be built against the **real** schema — Db2 for i column/table names differ per system and version, so never guess. Introspect with the `ibmi` CLI (see the `ibmi` skill for its full surface). A **toolset-only** agent needs none of this.

## Point `ibmi` at the connection's system

An agent's tools run on the connection bound to their profile slot, signed on as that connection's user profile. The `ibmi` CLI has its own system registry (`ibmi system --help`), independent of Ixora, so first make sure it targets the same IBM i:

```bash
ixora connections get <connection>     # host, port, user, system name of the connection you will bind
ibmi system --help                     # list / add / select the systems ibmi knows
ibmi --system <name> tables <SCHEMA>   # --system picks one for a single command
```

Use the connection's user profile in `ibmi` when you can: what that profile may read is what the agent may read. SQL that validates against another system can fail at run time against the real one.

## The introspection surface

The common commands while designing tools (`ibmi --help` is authoritative):

```bash
ibmi tables <SCHEMA>                 # start here when the user named the schema
ibmi columns <SCHEMA> <TABLE>
ibmi describe <SCHEMA>.<OBJECT>      # generated DDL
ibmi schemas                         # only to discover an unknown schema
ibmi validate "<candidate SQL>"      # syntax + referenced objects, no execution
ibmi sql "<SELECT …>"                # ad-hoc query (it's `sql`, not `query`)
```

Append `--raw` for JSON (that's `ibmi`'s flag, distinct from `ixora`'s `--json`).

## Where the agent's definition lives

`ixora agents apply` sends the manifest and the files it references (`instructions: {file}`, `tools.ibmi_files`) to the instance, which compiles them and stores a new version. Nothing is written into the stack's filesystem. Your manifest folder in the repo stays the **source of truth**; `ixora agents versions <agent-id>` shows which commit each version came from.

## Validation layers (the verify run is the only real proof)

1. `ibmi validate "<statement>"` — syntax + referenced-object existence, **no execution**.
2. `ixora agents diff ./<agent-id>` — the instance validates the manifest and every tool (unknown keys, a `profile:` that names no declared slot, bad parameter shapes) and, for bound slots, parses each statement through the connection and reports objects missing from `requires` or left unqualified.
3. **The verify run** (`ixora agents run`, then the run's trace via `ixora traces list --run-id` → `ixora traces get <trace_id> --json`) — the only thing that binds parameters and executes, so parameter-marker / type errors (Db2 `SQL0418`) surface only here. Never call an agent "done" before a clean verify run.

## See also
- [`tool-yaml.md`](tool-yaml.md) · [`manifest.md`](manifest.md) · `ibmi` skill (the CLI's full surface) · `use-ixora` skill → `docs/runtime/connections.md`
