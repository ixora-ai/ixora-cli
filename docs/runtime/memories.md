# `ixora memories`

Memories are short facts about a user that last across sessions, stored in agno's user memory store. Ixora's built-in agents do not write here: they keep what they learn about a person in the learnings `user_memory` store (see [`learnings.md`](learnings.md)). This store fills only when you add memories with `create`, or when a custom agent's manifest turns on agno memory with `options.enable_agentic_memory` or `options.update_memory_on_run`.

```bash
ixora memories list [--user-id <id>] [--search <text>] [--topics <csv>]
ixora memories get <memory_id>
ixora memories create --memory <text> [--topics <csv>] [--user-id <id>]
ixora memories update <memory_id> --memory <text> [--topics <csv>]
ixora memories delete <memory_id> [--dry-run]
ixora memories delete-all --ids <csv>
ixora memories topics
ixora memories stats
ixora memories optimize --user-id <id> [--model <provider:model_id>] [--apply]
```

Every subcommand takes `--db-id <id>` to pick a database when the instance has more than one. Without it, the instance uses its first database.

## Who sees which memories

- A member sees and changes only their own memories. The instance ignores a member's `--user-id` and uses the member's own.
- An admin sees every user's memories. `--user-id <name>` filters by user, and `create` needs it.
- A service account works as `sa:<name>` and sees only its own memories.
- With `IXORA_AUTH=none` (local development), every caller is the admin `local`.

See [`access.md`](access.md) for roles and service accounts.

---

## `list`

```bash
ixora memories list
ixora memories list --user-id devuser
ixora memories list --search 'indexing'
ixora memories list --topics db2,performance
ixora memories list --json memory_id,memory
```

| Flag | Default | Purpose |
|---|---|---|
| `--user-id <id>` | — | Filter by user (admins only; see above) |
| `--team-id <id>` | — | Filter by team ID |
| `--agent-id <id>` | — | Filter by agent ID |
| `--search <text>` | — | Search within memory text |
| `--topics <csv>` | — | Filter by topics |
| `--limit <n>` | `20` | Results per page |
| `--page <n>` | `1` | Page number |
| `--sort-by <field>` | `updated_at` (server) | Sort field |
| `--sort-order <order>` | `desc` (server) | `asc` or `desc` |

Columns: `ID`, `MEMORY`, `TOPICS`, `USER_ID`.

---

## `get <memory_id>`

```bash
ixora memories get 03b35952-a725-4c7e-b1f5-9564444ca47b
```

The table shows `Memory ID`, `Memory`, `Topics`, `Agent ID`, `Team ID`, `User ID`, and `Updated At`. `-o json` returns the full record.

---

## `create`

```bash
ixora memories create --user-id devuser \
  --memory 'Prefers SQL results as Markdown tables.' --topics formatting,preferences
```

| Flag | Required | Purpose |
|---|---|---|
| `--memory <text>` | yes | The memory |
| `--topics <csv>` | no | Comma-separated topics |
| `--user-id <id>` | admins: yes | Owner. The instance answers `User ID is required` without it. A member's memory is always their own |

Prints the new memory's ID, text, topics, and user ID, then `Memory created.`

---

## `update <memory_id>`

```bash
ixora memories update 03b35952-a725-4c7e-b1f5-9564444ca47b \
  --memory 'Prefers compact JSON output.' --topics formatting,preferences
```

| Flag | Purpose |
|---|---|
| `--memory <text>` | New text. The instance requires it |
| `--topics <csv>` | New topics |

`update` replaces the whole memory: topics you leave out are cleared.

`update` works for a member on their own memories. An admin, and any caller on an instance with `IXORA_AUTH=none`, gets `User ID is required`, because `update` has no `--user-id` flag. Delete the memory and create it again instead.

---

## `delete <memory_id>` and `delete-all`

```bash
ixora memories delete 03b35952-a725-4c7e-b1f5-9564444ca47b
ixora memories delete 03b35952-a725-4c7e-b1f5-9564444ca47b --dry-run
ixora memories delete-all --ids 03b35952-a725-4c7e-b1f5-9564444ca47b,7a1d2c3e-0f4b-4c5d-9e8f-1a2b3c4d5e6f
```

- `delete --dry-run` checks that the memory exists and prints the plan as JSON without deleting.
- `delete-all` takes `--ids <csv>` (required) and `--user-id <id>` (delete only memories this user owns). It has no `--dry-run`.

---

## `topics`

Lists the topics used across memories.

```bash
ixora memories topics
ixora memories topics --user-id devuser
```

Column: `TOPIC`. JSON output is a plain array of strings.

---

## `stats`

Memory counts per user.

```bash
ixora memories stats
ixora memories stats --user-id devuser
```

Flags: `--user-id <id>`, `--limit <n>`, `--page <n>`. The output is always the instance's JSON, even in a terminal: `{"data": [...], "meta": {...}}`, with `user_id`, `total_memories`, and `last_memory_updated_at` for each user.

---

## `optimize`

Merges all of a user's memories into one summary memory, to cut the tokens they add to a prompt.

```bash
ixora memories optimize --user-id devuser --model anthropic:claude-sonnet-4-6 --apply
```

| Flag | Required | Purpose |
|---|---|---|
| `--user-id <id>` | yes | The user. For a member, always the member's own |
| `--model <model>` | no | Model in `provider:model_id` form. List IDs with `ixora models list` |
| `--apply` | no | Save the result |
| `--db-id <id>` | no | Database ID |

> **Warning.** The instance saves the result even without `--apply`: it applies by default, and the CLI sends nothing when the flag is absent. The CLI still prints `Memory optimization previewed.` There is no working preview.

Without `--model`, the instance uses agno's default optimizer model, an OpenAI model. Pass `--model` on an instance without OpenAI credentials.

The result is JSON: the new `memories`, plus `memories_before`, `memories_after`, `tokens_before`, `tokens_after`, `tokens_saved`, and `reduction_percentage`. A user with no memories gets `No memories found for user <id>`.

---

## See also

- [`learnings.md`](learnings.md): the learning stores built-in agents write
- [`sessions.md`](sessions.md): conversation state within a session
- [`knowledge.md`](knowledge.md): documents agents search
