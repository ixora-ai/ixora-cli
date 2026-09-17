# `ixora learnings`

Learnings are what the platform's learning system stores as agents work — and what an operator can seed by hand. Each record has a `learning_type` (which store it belongs to), a `namespace` (which agents can see it), optional identity fields (`user_id`, `agent_id`, `team_id`, `session_id`, `entity_id`/`entity_type`), a free-form JSON `content` object, and optional `metadata`.

The six store types:

| Type | Holds |
|---|---|
| `user_profile` | Stable facts about one user (role, preferences) — one record per user |
| `user_memory` | Episodic memories about one user — one record per user |
| `session_context` | Working context for one session — one record per session |
| `entity_memory` | Facts about a named entity (a system, a library, a person) — one record per entity |
| `learned_knowledge` | Reusable insights that apply across users: `{title, learning, context, tags}` |
| `decision_log` | A record of decisions an agent made and why |

The first four are **identity-keyed**: creating a second record for the same user/session/entity is a `409` — change the existing one with `update` instead.

**Namespace rule.** Agents only read learnings in the namespace they were given. On a local stack that is `ibmi`; under per-system connections it is the connection's scope key. `global` is not read by Ixora agents — a learning created there is invisible to them.

```bash
ixora learnings list [--type <learning_type>] [--namespace <ns>] [--user-id ...]
ixora learnings get <learning_id>
ixora learnings create --namespace <ns> (--content <json> | --content-file <path> | --title ... --learning ...)
ixora learnings update <learning_id> [--content <json>] [--metadata <json>]
ixora learnings delete <learning_id>
ixora learnings users
ixora learnings delete-user <user_id> [--type <learning_type>]
```

All subcommands accept `--db-id <id>` to scope to a specific database.

---

## `list`

```bash
ixora learnings list
ixora learnings list --type learned_knowledge --namespace ibmi
ixora learnings list --user-id alice --sort-by created_at --sort-order asc
ixora learnings list --json learning_id,learning_type,content
```

| Flag | Purpose |
|---|---|
| `--type <learning_type>` | One of the six store types |
| `--namespace <ns>` | Filter by namespace |
| `--user-id <id>` | Filter by user |
| `--agent-id <id>` | Filter by agent |
| `--team-id <id>` | Filter by team |
| `--session-id <id>` | Filter by session |
| `--entity-id <id>` | Filter by entity |
| `--entity-type <type>` | Filter by entity type |
| `--limit <n>` | Default `20` |
| `--page <n>` | Default `1` |
| `--sort-by <field>` | `created_at` or `updated_at` (the default) |
| `--sort-order asc\|desc` | Sort direction |
| `--db-id <id>` | Database ID |

Output columns: `ID`, `TYPE`, `NAMESPACE`, `USER`, `AGENT`, `SUMMARY`, `UPDATED`. `SUMMARY` is `content.title`, else `content.summary`, else the first string in `content`, cut to 60 characters. `-o json` emits the full `{data, meta}` payload with `content` intact.

---

## `get <learning_id>`

```bash
ixora learnings get lrn_abc
ixora learnings get lrn_abc -o json
```

Table mode prints the identity fields (type, namespace, user/agent/team/session/entity IDs, created/updated) followed by the `content` and `metadata` objects as JSON blocks.

---

## `create`

```bash
# learned_knowledge shorthand (the default type)
ixora learnings create --namespace ibmi \
  --title 'Qualify catalog views' \
  --learning 'Always schema-qualify QSYS2 catalog views in generated SQL.' \
  --context 'SQL0206 on unqualified catalog names' \
  --tags sql,sql0206

# any type, explicit content
ixora learnings create --type entity_memory --namespace ibmi \
  --entity-id PRODLIB --entity-type library \
  --content '{"facts": ["PRODLIB is the production schema; never write to it"]}'

ixora learnings create --type user_profile --namespace ibmi --user-id alice --content-file alice.json
```

| Flag | Required | Purpose |
|---|---|---|
| `--namespace <ns>` | yes | Namespace the agents read from: `ibmi` on a local stack, or the connection's scope key under per-system connections; `global` is not read by Ixora agents |
| `--type <learning_type>` | no | Store type; default `learned_knowledge` |
| `--content <json>` | one of | Content as a JSON object |
| `--content-file <path>` | one of | Read the content object from a file |
| `--title` / `--learning` / `--context` / `--tags <csv>` | one of | `learned_knowledge` shorthand — builds `{title, learning, context, tags}`; `--title` and `--learning` are both required (agents skip records missing either) |
| `--user-id`, `--agent-id`, `--team-id`, `--session-id`, `--entity-id`, `--entity-type` | no | Identity fields |
| `--metadata <json>` | no | Metadata as a JSON object |
| `--db-id <id>` | no | Database ID |

`--content`/`--content-file` and the shorthand flags are mutually exclusive; the shorthand only applies to `--type learned_knowledge`. On success: `Created learning <id> (<type>, namespace <ns>)`; with `-o json` the created record is printed.

A `409` means an identity-keyed type (`user_profile`, `user_memory`, `session_context`, `entity_memory`) already has a record for that user/session/entity — find it with `list --type ...` and change it with `update`.

### Seeding records by hand — what agents actually read

The stores differ in where they read from, and that decides whether a record you create here reaches an agent:

| Type | Read by agents from | Seed it with `ixora learnings create`? |
|---|---|---|
| `entity_memory`, `user_profile`, `user_memory`, `session_context`, `decision_log` | the learnings table (what this command writes) | yes |
| `learned_knowledge` | the platform's pgvector knowledge base (`ibmi_learned_knowledge`), filled by the agent's own `save_learning` | **not yet** — a record created here is listed by `list` but never returned by `search_learnings` (ibmi-agi/ixora#282 tracks a write-through route) |

So to teach agents a fact about *this system* today, use `entity_memory`:

```bash
ixora learnings create --namespace ibmi --type entity_memory \
  --entity-type table --entity-id QSYS2.ACTIVE_JOB_INFO \
  --content '{"facts": ["ELAPSED_TIME is not available on this system; use ELAPSED_CPU_TIME"]}'
```

The `learned_knowledge` shorthand (`--title/--learning/--context/--tags`) is kept for stacks whose store is table-backed and for when #282 lands; the CLI warns after creating one.

---

## `update <learning_id>`

```bash
ixora learnings update lrn_abc --content '{"title": "...", "learning": "...", "tags": ["sql"]}'
ixora learnings update lrn_abc --content-file lesson.json --metadata '{"reviewed": true}'
```

| Flag | Purpose |
|---|---|
| `--content <json>` | Replacement content object |
| `--content-file <path>` | Read the replacement content from a file |
| `--metadata <json>` | Replacement metadata object |
| `--db-id <id>` | Database ID |

At least one of `--content`/`--content-file`/`--metadata` is required. Content is replaced, not merged — pass the whole object. Identity fields (type, namespace, user/agent/…) cannot be changed; delete and re-create instead.

---

## `delete <learning_id>`

```bash
ixora learnings delete lrn_abc
ixora learnings delete lrn_abc --dry-run      # verifies it exists, prints the plan, deletes nothing
```

---

## `users`

Users that own learnings, with their most recent update. There is no per-user count: the user-scoped stores keep one record per user.

```bash
ixora learnings users
ixora learnings users --type user_memory
```

| Flag | Purpose |
|---|---|
| `--type <learning_type>` | Only users with this store type |
| `--user-id <id>` | Filter by user |
| `--limit <n>` | Default `20` |
| `--page <n>` | Default `1` |
| `--sort-by <field>` | Sort field |
| `--sort-order asc\|desc` | Sort direction |
| `--db-id <id>` | Database ID |

Output columns: `USER`, `LAST UPDATED`.

---

## `delete-user <user_id>`

Delete a user's learnings — every type by default, or one store with `--type`.

```bash
ixora learnings delete-user alice
ixora learnings delete-user alice --type user_memory
ixora learnings delete-user alice --dry-run
```

| Flag | Purpose |
|---|---|
| `--type <learning_type>` | Restrict to one store type |
| `--dry-run` | Verify the user has learnings and print the plan without deleting |
| `--db-id <id>` | Database ID |

---

## See also

- [`memories.md`](memories.md) — the pre-3.0 user-memory store (`ixora memories`)
- [`sessions.md`](sessions.md) — short-term conversation state
- [`knowledge.md`](knowledge.md) — long-form documents and search
