# `ixora learnings`

Learnings are what agents record as they work: facts about users, systems, and sessions, reusable insights, and decisions. `ixora learnings` lists and inspects them, and lets you seed or correct them by hand.

```bash
ixora learnings list [--type <learning_type>] [--namespace <ns>] [--user-id <id>]
ixora learnings get [learning_id]
ixora learnings create --namespace shared (--content <json> | --content-file <path> | --title <text> --learning <text>)
ixora learnings update <learning_id> [--content <json> | --content-file <path>] [--metadata <json>]
ixora learnings delete <learning_id> [--dry-run]
ixora learnings users [--type <learning_type>]
ixora learnings delete-user <user_id> [--type <learning_type>] [--dry-run]
ixora learnings knowledge [--agent <id> | --namespace <ns>] [--limit <n>] [--page <n>]
ixora learnings promote <id> [--replace]
```

Every subcommand except `knowledge` and `promote` takes `--db-id <id>` to pick a database when the instance has more than one. Without it, the instance uses its first database.

## What a learning is

Each record has:

- `learning_type`: the store it belongs to (table below).
- `namespace`: which agents read it (below).
- Optional identity fields: `user_id`, `agent_id`, `team_id`, `session_id`, `entity_id`, `entity_type`.
- `content`: a JSON object. `metadata`: an optional JSON object.

| Type | Holds |
|---|---|
| `user_profile` | Stable facts about one user, such as role and preferences. One record per user |
| `user_memory` | Memories about one user. One record per user |
| `session_context` | Working context for one session. One record per session |
| `entity_memory` | Facts about a named entity: a system, a library, a table. One record per entity |
| `learned_knowledge` | Insights that apply across users: `{title, learning, context, tags}` |
| `decision_log` | Decisions an agent made, and why |

The first four types are identity-keyed. Their record ID comes from the identity (for example `user_profile_devuser` or `session_context_<session_id>`), and a second record for the same user, session, or entity is refused with `409`. Change the existing record with `update`.

The namespace matters for `entity_memory` and `learned_knowledge`, and the other types ignore it. The namespace `shared` is the instance base. Each agent can also have a namespace of its own, `agent:<id>`, in which every `_` of the agent id is written as `.` (agent `order_holds` has the namespace `agent:order.holds`). The `learning` key of an agent's manifest decides where the agent saves and what it reads:

| `learning` | Saves to | Reads |
|---|---|---|
| `true` | its own namespace | its own namespace and `shared` |
| `shared` | `shared` | `shared` |
| `isolated` | its own namespace | its own namespace |
| `false` (default) | nothing | nothing |

The built-in agents and the team use `shared`. A record in any other namespace, including `global`, reaches no agent. `create` requires `--namespace` for every type; use `shared` for a fact every agent should find. To move what one agent learned into the base, use [`promote`](#promote-id).

## Who can do what

The shipped `member` role holds `learnings:read`, `learnings:write`, and `learnings:delete`. Roles are editable, so these are the defaults. `ixora roles show member` lists what your instance's role holds, and each subcommand needs its scope.

- **Your own learnings.** A member lists, reads, creates, updates, and deletes the learnings they own. Another user's learning answers `404`, and `--user-id` for another user is refused with `403`.
- **Learnings with no owner** (`user_id` empty). A member lists and reads them. Only an admin updates or deletes one: a member gets `403`. A member cannot create one, because every learning a member creates is owned by the member.
- **The instance base and agent namespaces.** Only an admin creates, updates or deletes a learning in `shared` or in an `agent:<id>` namespace: a member gets `403 admin_required`, even for a learning the member owns. A member reads an agent's namespace only for an agent they may run whose `learning` is `true`; for any other agent namespace they get `404`.
- **Admins** see and change every learning, and can create one for any user or with no owner.
- With `IXORA_AUTH=none` (local development), every caller is the admin `local`.

See [`access.md`](access.md) for roles.

---

## `list`

```bash
ixora learnings list
ixora learnings list --type entity_memory --namespace shared
ixora learnings list --user-id devuser --sort-by created_at --sort-order asc
ixora learnings list --json learning_id,learning_type,content
```

| Flag | Default | Purpose |
|---|---|---|
| `--type <learning_type>` | — | One of the six types |
| `--namespace <ns>` | — | Filter by namespace |
| `--user-id <id>` | — | Filter by user |
| `--agent-id <id>` | — | Filter by agent ID |
| `--team-id <id>` | — | Filter by team ID |
| `--session-id <id>` | — | Filter by session ID |
| `--entity-id <id>` | — | Filter by entity ID |
| `--entity-type <type>` | — | Filter by entity type |
| `--limit <n>` | `20` | Results per page |
| `--page <n>` | `1` | Page number |
| `--sort-by <field>` | `updated_at` (server) | `created_at` or `updated_at` |
| `--sort-order <order>` | `desc` (server) | `asc` or `desc` |

Columns: `ID`, `TYPE`, `NAMESPACE`, `USER`, `AGENT`, `SUMMARY`, `UPDATED`. `SUMMARY` is `content.title`, else `content.summary`, else the first string value in `content`, cut to 60 characters. The instance stores `content` as JSONB, so its keys come back shortest first, not in the order you wrote them. `-o json` returns the full records, `content` included.

---

## `get <learning_id>`

```bash
ixora learnings get fbf946b4-efc1-4209-811d-2a92628d4856
ixora learnings get fbf946b4-efc1-4209-811d-2a92628d4856 -o json
```

The table shows the type, namespace, identity fields, and created and updated times, followed by `content` and `metadata` as JSON blocks. `-o json` returns the raw record.

---

## `create`

```bash
ixora learnings create --namespace shared --type entity_memory \
  --entity-type table --entity-id qsys2_active_job_info \
  --content-file active_job_info.json
```

| Flag | Required | Purpose |
|---|---|---|
| `--namespace <ns>` | yes | Namespace. Use `shared` for the instance base. Only an admin writes into `shared` or an `agent:<id>` namespace; a member gets `admin_required` |
| `--type <learning_type>` | no | Default `learned_knowledge` |
| `--content <json>` | one of three | Content as a JSON object |
| `--content-file <path>` | one of three | Read the content object from a file |
| `--title`, `--learning`, `--context`, `--tags <csv>` | one of three | `learned_knowledge` shorthand. Builds `{title, learning, context, tags}`. `--title` and `--learning` are both required, because agents skip a record missing either |
| `--user-id`, `--agent-id`, `--team-id`, `--session-id`, `--entity-id`, `--entity-type` | no | Identity fields |
| `--metadata <json>` | no | Metadata as a JSON object |

- Pass exactly one of `--content`, `--content-file`, or the shorthand flags. The shorthand works only with `--type learned_knowledge`.
- On success the CLI prints `Created learning <id> (<type>, namespace <ns>)`. With `-o json`, or when piped, it prints the created record.
- A member's record is always owned by the member: leave `--user-id` off or pass their own. An admin can pass another user's, or leave it off where the type does not need it to create a record with no owner.
- `409` means an identity-keyed type already has a record for that user, session, or entity. Find it with `ixora learnings list --type <type>` and change it with `update`.

### Seed a record agents can read

The instance does not check `content`. Agents parse it with their store's schema and skip a record that does not fit, so a record can show in `list` and still never reach an agent. Three rules:

1. **Use a table-backed type.** `entity_memory`, `user_profile`, `user_memory`, `session_context`, and `decision_log` are read from the learnings table that `create` writes. `learned_knowledge` is not: agents read it from the `ibmi_learned_knowledge` vector knowledge base, which only an agent's own `save_learning` tool fills. A `learned_knowledge` record created here never comes back from `search_learnings`, and the CLI warns after creating one (ixora-ai/ixora#282).
2. **Repeat the identity inside `content`.** `user_profile` and `user_memory` need `user_id`; `session_context` needs `session_id`; `entity_memory` needs `entity_id` and `entity_type`; `decision_log` needs `id` and `decision`.
3. **Match the shape agents write.** Copy one with `ixora learnings get <id> -o json`. For `entity_memory`, `entity_id` is the lowercase, underscored form of the name (`QSYS2.ACTIVE_JOB_INFO` becomes `qsys2_active_job_info`), and each fact is an object with an `id` and `content`.

To teach agents a fact about your system, seed `entity_memory`. `active_job_info.json` for the example above:

```json
{
  "entity_id": "qsys2_active_job_info",
  "entity_type": "table",
  "name": "QSYS2.ACTIVE_JOB_INFO",
  "facts": [
    { "id": "f1", "content": "ELAPSED_TIME is not available on this system; use ELAPSED_CPU_TIME" }
  ]
}
```

The record's ID is `entity_shared_table_qsys2_active_job_info`. Agents find it with their entity tools, such as `search_entities`.

---

## `update <learning_id>`

Replaces a learning's content or metadata. A member can update their own learnings. A learning with no owner needs an admin.

```bash
ixora learnings update user_profile_devuser --content-file devuser.json
ixora learnings update user_profile_devuser --metadata '{"reviewed": true}'
```

| Flag | Purpose |
|---|---|
| `--content <json>` | New content object |
| `--content-file <path>` | Read the new content from a file |
| `--metadata <json>` | New metadata object |

Pass at least one flag. Content and metadata are replaced, not merged: pass the whole object. Identity fields (type, namespace, user, agent, team, session, entity) cannot change; delete the record and create it again.

---

## `delete <learning_id>`

A member can delete their own learnings. A learning with no owner needs an admin.

```bash
ixora learnings delete fbf946b4-efc1-4209-811d-2a92628d4856
ixora learnings delete fbf946b4-efc1-4209-811d-2a92628d4856 --dry-run
```

`--dry-run` checks that the learning exists and prints the plan as JSON (`{"dry_run": true, "action": "learnings.delete", "target": "<id>"}`) without deleting.

---

## `users`

Lists the users that own learnings, with each user's latest update. There is no per-user count, because the user stores keep one record per user.

```bash
ixora learnings users
ixora learnings users --type user_memory
```

| Flag | Default | Purpose |
|---|---|---|
| `--type <learning_type>` | — | Only users with this type |
| `--user-id <id>` | — | Filter by user |
| `--limit <n>` | `20` | Results per page |
| `--page <n>` | `1` | Page number |
| `--sort-by <field>` | `last_learning_updated_at` (server) | `user_id` or `last_learning_updated_at` |
| `--sort-order <order>` | `desc` (server) | `asc` or `desc` |

Columns: `USER`, `LAST UPDATED`. A member sees only themselves.

---

## `delete-user <user_id>`

Deletes every learning a user owns, or only one type with `--type`. A member can delete only their own: another user's name is refused with `403`. Learnings with no owner are not touched.

```bash
ixora learnings delete-user devuser --dry-run
ixora learnings delete-user devuser --type user_memory
```

| Flag | Purpose |
|---|---|
| `--type <learning_type>` | Delete only this type |
| `--dry-run` | Check that the user has learnings and print the plan as JSON without deleting |

Without `--dry-run`, the instance reports success even when the user had no learnings.

---

## `knowledge`

Lists the learned knowledge of one namespace, newest first. Learned knowledge is kept in a vector knowledge base, so `list` never shows it, and this is where you find the content ID that `promote` takes.

```bash
ixora learnings knowledge
ixora learnings knowledge --agent order_holds
ixora learnings knowledge --namespace agent:order.holds --limit 50
```

| Flag | Default | Purpose |
|---|---|---|
| `--agent <id>` | — | The namespace of this agent's learnings: its own for `learning: true`, `shared` for `learning: shared` |
| `--namespace <ns>` | `shared` | A namespace by name |
| `--limit <n>` | `20` | Results per page |
| `--page <n>` | `1` | Page number |

Pass `--agent` or `--namespace`, not both. Columns: `CONTENT ID`, `NAMESPACE`, `TITLE`, `CREATED`. `-o json` returns each entry's `learning`, `context` and `tags` as well.

An admin lists any namespace. A member lists `shared`, and with `--agent` the namespace of an agent they may run whose `learning` is `true` or `shared`. Any other namespace answers `404 learning_not_found`, so the learnings of an `isolated` agent, and of an agent you may not run, are not listed here.

---

## `promote <id>`

Copies one learning into the instance base `shared`, where every agent that reads the base finds it. The original stays where it was. Admin only: a member gets `403 admin_required`.

```bash
ixora learnings promote entity_agent:order.holds_system_acmedev
ixora learnings promote entity_agent:order.holds_system_acmedev --replace
ixora learnings promote 3f1c2a9e-5b7d-4c11-9a0e-2d6f8b4e7a10
```

The ID is an `entity_memory` learning ID from `list`, or a learned knowledge content ID from `knowledge`. The CLI tries it as an entity learning first, then as learned knowledge. A learned knowledge copy keeps its stored embedding, so promoting it computes nothing.

| Flag | Purpose |
|---|---|
| `--replace` | Overwrite the base's own copy of the same entity. Without it, an entity the base already holds is refused with `409 learning_exists` |

On success the CLI prints `Promoted <id> to namespace shared as <new id>.` With `-o json` it prints the server's answer. Other refusals: `404 learning_not_found` when neither kind of learning has that ID, and `400 learning_already_shared` when the learning is already in `shared`. Promoting learned knowledge a second time returns the copy made the first time.

---

## See also

- [`memories.md`](memories.md): agno's separate user memory store
- [`sessions.md`](sessions.md): conversation state within a session
- [`knowledge.md`](knowledge.md): documents agents search
