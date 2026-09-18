# Learnings — `ixora learnings`

> Canonical flag reference: [`../docs/runtime/learnings.md`](../docs/runtime/learnings.md). This page covers the namespace rule, the identity-keyed 409, and the "teach an agent from a mistake" flow.

**Learnings** = what the platform's learning system (agno `LearningMachine`) stores as agents work, and what an operator can seed by hand. Six stores: `user_profile`, `user_memory`, `session_context`, `entity_memory` (identity-keyed, one record per user/session/entity), `learned_knowledge` (reusable insights: `{title, learning, context, tags}`), `decision_log`. For the pre-3.0 user-memory store see [`memories.md`](memories.md).

Verbs: `list`, `get`, `create`, `update`, `delete`, `users`, `delete-user`. All accept `--db-id <id>`.

---

## Namespace rule (the trap)

Agents only read the namespace their learning machine was given: **`ibmi` on a local stack**, the connection's scope key under per-system connections. `global` (the API default) is never read by Ixora agents. `create` therefore **requires `--namespace`**; never omit it to "let the server default".

## Which records agents actually read (the second trap)

`entity_memory`, `user_profile`, `user_memory`, `session_context` and `decision_log` are read from the learnings table, so a record created here reaches agents. **`learned_knowledge` is not**: on Ixora that store lives in the pgvector KB `ibmi_learned_knowledge`, written only by the agent's own `save_learning`; a record created through this command is listed by `list` but never returned by `search_learnings` (ibmi-agi/ixora#282 tracks a write-through route, and the CLI warns after creating one).

To teach agents a fact about this system today, seed `entity_memory`:

```bash
ixora learnings create --namespace ibmi --type entity_memory \
  --entity-type table --entity-id QSYS2.ACTIVE_JOB_INFO \
  --content '{"facts": ["ELAPSED_TIME is not available on this system; use ELAPSED_CPU_TIME"]}'
```

`--type` defaults to `learned_knowledge`; its shorthand (`--title/--learning/--context/--tags`, both `--title` and `--learning` required) builds the content object.

## Identity-keyed 409

The first four stores keep one record per identity. A second `create` for the same user/session/entity is a `409`: find the record with `ixora learnings list --type <store> --user-id ...` and change it with `ixora learnings update <learning_id> --content '<json>'`.

## Curate

```bash
ixora learnings list --type learned_knowledge --namespace ibmi     # what agents on this system know
ixora learnings get <learning_id>                                  # content + metadata as JSON
ixora learnings delete <learning_id> [--dry-run]                   # remove a wrong learning
ixora learnings users                                              # who owns per-user records
ixora learnings delete-user <user_id> [--type <store>] [--dry-run] # wipe one user's records
```

`delete-user` is filter-based (unlike `memories delete-all`): it removes every record owned by that user, optionally narrowed to one store.
