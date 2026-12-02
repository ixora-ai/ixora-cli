# `ixora knowledge`

Create knowledge bases, upload documents to them, search them, and check their processing status. A knowledge base is a document store that agents search at run time.

```bash
ixora knowledge bases
ixora knowledge create '<name>' [--embedder <provider:model>] [--description <text>]
ixora knowledge get [id]
ixora knowledge update [id] [--name <name>] [--description <text>]
ixora knowledge set-embedder [id] [provider:model] [--yes]
ixora knowledge remove [id] [--yes]
ixora knowledge upload [file_path] | --from-url <url>
ixora knowledge list
ixora knowledge search '<query>'
ixora knowledge status <content_id>
ixora knowledge delete <content_id>
ixora knowledge delete-all
ixora knowledge config
```

The content subcommands (`upload`, `list`, `get <content_id>`, `search`, `status`, `delete`, `delete-all`, `config`) take two targeting flags:

| Flag | Purpose |
|---|---|
| `--knowledge-id <id>` | Knowledge base: its `ID` or `NAME` from [`bases`](#bases), or its `Knowledge ID` from [`get`](#get-id) |
| `--db-id <id>` | Database ID of the base's contents table (`agentos-db:<table>`), an alternative to `--knowledge-id` |

An instance has at least three knowledge bases, so name one with either flag. Without it, the server refuses the request:

```text
Error: Invalid request: db_id or knowledge_id query parameter is required when using multiple knowledge bases. Available IDs: [...]
```

The examples on this page target the User Documents base through `$KB`:

```bash
KB=user-knowledge
```

## Embedding model

An embedding model has the form `provider:model`: for example `openai:text-embedding-3-small` (the default), `ollama:nomic-embed-text` or `cohere:embed-english-v3.0`. The provider can also be an OpenAI-compatible provider stored on the instance with [`ixora models providers add`](models.md).

A knowledge base you [`create`](#create-name) keeps its own embedding model. Change it with [`set-embedder`](#set-embedder-id-providermodel), which embeds the stored content again, with no upload.

The three built-in knowledge bases embed with the instance's embedding model, `IXORA_EMBEDDING_MODEL`. [`ixora status`](status.md) shows it. It is set in the instance's `.env` (the `compose.yaml` folder) and read at startup. `set-embedder` refuses a built-in knowledge base.

To switch the built-in knowledge bases to another embedding model:

1. Delete each knowledge base's content: `ixora knowledge delete-all --knowledge-id $KB`.
2. Change `IXORA_EMBEDDING_MODEL` and restart the instance.
3. Upload the content again.

A knowledge base whose content another model embedded finds nothing useful. The instance logs `Knowledge base '<name>' was built with <model> ... re-ingest it` at startup for each one. If you switched before you deleted the content, delete it, restart once more, and upload again.

## Who can do what

The shipped `member` role holds `knowledge:read`, `knowledge:write` (upload), and `knowledge:delete`. Roles are editable, so these are the defaults. `ixora roles show member` lists what your instance's role holds.

| Caller | Allowed |
|---|---|
| Admin | Every subcommand, on all content |
| Member | Every subcommand, on shared content (read only) and their own content |
| Service account, or a user with another role | What the role's scopes allow: `knowledge:read`, `knowledge:write` (upload), `knowledge:delete` (`delete`, `delete-all`) |

A subcommand whose scope the caller lacks gets a 403.

In the built-in knowledge bases, content an admin uploads is shared: every caller sees it, and only an admin deletes it. Content uploaded by any other caller belongs to that caller; they and admins see it, nobody else does.

Knowledge bases you create are shared. Every caller with `knowledge:read` sees each one, lists its content and searches it, whoever uploaded the content. Every caller with `knowledge:write` uploads to it, renames it and runs `set-embedder` on it. Every caller with `knowledge:delete` removes it. `get <content_id>`, `delete` and `delete-all` still act only on the caller's own content, or on all content for an admin.

---

## `bases`

List the knowledge bases on the instance: the three built-in ones and the ones people created.

```bash
ixora knowledge bases
```

```text
  ID                   NAME                       EMBEDDER                   CREATED BY   DOCUMENTS
 ───────────────────────────────────────────────────────────────────────────────────────────────────
  ibmi-knowledge       IBM i Learned Knowledge    ollama:nomic-embed-text    (built-in)   0
  security-knowledge   IBM i Security Knowledge   ollama:nomic-embed-text    (built-in)   0
  user-knowledge       User Documents             ollama:nomic-embed-text    (built-in)   1
  field-notes          Field Notes                gpu-box:nomic-embed-text   devuser      1
```

- **IBM i Security Knowledge**: curated security reference (attack vectors, severity rules) that the security agent searches.
- **User Documents**: empty at install. Upload your own documents here.
- **IBM i Learned Knowledge**: insights agents save as they work. See [`learnings.md`](learnings.md).

`ID` or `NAME` is the value for `--knowledge-id` and for the `knowledge` key in an [agent manifest](agents.md). `DOCUMENTS` counts every caller's content. An embedding model marked `(unavailable)` could not be loaded at startup, for example because its provider was removed: fix the provider and restart, or run `set-embedder`.

`bases` takes no targeting flags. `-o json` prints the list envelope, `{"data": [...]}`, with each knowledge base's full record, including `knowledge_id`, `dimensions` and `table_name`. `--json <fields>` projects them.

---

## `create <name>`

Create a knowledge base. The instance embeds one test string with the embedding model first, which checks the model's provider and key and finds its dimensions.

```bash
ixora knowledge create 'Field Notes' --embedder gpu-box:nomic-embed-text --description 'Notes from site visits'
```

| Flag | Purpose |
|---|---|
| `--embedder <provider:model>` | Embedding model. Defaults to the instance's `IXORA_EMBEDDING_MODEL`. |
| `--description <text>` | What it holds |

The knowledge base is usable at once, with no restart. Its `ID` comes from the name (`Field Notes` becomes `field-notes`) and never changes. A name can be 64 characters, a description 500.

The command refuses a name that another knowledge base uses, ignoring case (`409 knowledge_base_name_taken`), and an embedding model that does not answer (`400 embedder_unreachable`). An instance holds 50 created knowledge bases, and one person creates 10 (`409 knowledge_base_limit`).

---

## `get [id]`

Show a knowledge base: its embedding model, its document count and the agents that use it.

```bash
ixora knowledge get field-notes
```

```text
ID:            field-notes
Name:          Field Notes
Description:   Notes from site visits
Embedder:      gpu-box:nomic-embed-text
Dimensions:    768
Documents:     1
Created by:    devuser
Knowledge ID:  b31b2ccd-102a-e7d7-6d94-02ffd86288b3
Agents:        dock-helper
```

When no knowledge base has that ID, `get` shows the content with that ID instead. See [`get <content_id>`](#get-content-id).

---

## `update [id]`

Change a knowledge base's name or description. Its `ID` stays, so agents that name it by `ID` keep working.

```bash
ixora knowledge update field-notes --name 'Site Notes' --description 'Notes from site visits, 2026'
```

Pass `--name`, `--description`, or both. A built-in knowledge base cannot be changed (`409 knowledge_base_builtin`).

---

## `set-embedder [id] [provider:model]`

Embed every document of a knowledge base again with another embedding model. Nobody uploads anything again: the instance embeds the stored chunks.

```bash
ixora knowledge set-embedder field-notes openai:text-embedding-3-small
```

The command asks for confirmation, naming the document count and the agents that use the knowledge base. Pass `--yes` to skip it. Off a terminal, `--yes` is required.

When every chunk is embedded, search uses the new model. If any chunk fails, nothing changes. The command refuses a built-in knowledge base, and a second change while one runs (`409 knowledge_base_busy`). A large knowledge base takes a while: the instance embeds every chunk before it answers.

---

## `remove [id]`

Remove a knowledge base, with all its content.

```bash
ixora knowledge remove field-notes
```

The command asks for confirmation, naming the document count and the agents that use it. Pass `--yes` to skip it. Off a terminal, `--yes` is required. It cannot be undone.

An agent that names the knowledge base fails on its next run. The command lists those agents: remove the `knowledge` key from their manifests, or point it at another knowledge base. A built-in knowledge base cannot be removed.

---

## `upload`

Upload one local file or one URL. Pass exactly one source.

```bash
ixora knowledge upload ./db2-tuning.pdf --knowledge-id "$KB"
ixora knowledge upload ./notes.md --name 'Indexing notes' --description 'Internal tips' --knowledge-id "$KB"
ixora knowledge upload --from-url https://example.com/spec.pdf --knowledge-id "$KB"
```

| Flag | Purpose |
|---|---|
| `--from-url <url>` | Upload from a URL instead of a file. Not `--url`, which is the global endpoint override. |
| `--name <name>` | Display name. Defaults to the file name or URL. |
| `--description <desc>` | Description |
| `--knowledge-id <id>` / `--db-id <id>` | Target base |

For a member, a `--from-url` URL must use `https` and resolve only to public addresses, or the upload is refused with `400 knowledge_url_refused`. The instance reads that one page or file and follows no links: no crawl, and no redirect to another host or port. Processing fails on a port other than 443, a compressed response, a file over 32 MiB, a web page over 4 MiB, or a read longer than 30 seconds. Admins are not limited.

An upload request may hold 32 MiB. A larger file is refused with `413 request_too_large` before the instance reads it.

Processing runs in the background. The command prints the content record (`ID`, `Name`, `Status`, `Type`) with status `processing`, then a hint on stderr:

```text
Check status: ixora knowledge status <content_id> --knowledge-id <id>
```

The CLI checks the file exists before it sends anything (`Error: File not found: <path>`, exit 1). [`config`](#config) shows which file types the base can read.

---

## `list`

List the content in a base.

```bash
ixora knowledge list --knowledge-id "$KB"
ixora knowledge list --knowledge-id "$KB" --sort-by created_at --sort-order desc
ixora knowledge list --knowledge-id "$KB" --json id,name,status
```

| Flag | Default | Purpose |
|---|---|---|
| `--limit <n>` | `20` | Page size |
| `--page <n>` | `1` | Page number |
| `--sort-by <field>` | — | Sort field, such as `created_at` |
| `--sort-order <order>` | — | `asc` or `desc` |

Columns: `ID`, `NAME`, `STATUS`, `TYPE`.

---

## `get <content_id>`

Show one content record. With `--knowledge-id` or `--db-id`, the argument is always a content ID.

```bash
ixora knowledge get <content_id> --knowledge-id "$KB"
ixora knowledge get <content_id> --knowledge-id "$KB" -o json
```

Fields: `ID`, `Name`, `Status`, `Type`. `-o json` adds the description, size, metadata, status message, and timestamps. The record holds no document text. To read the indexed text, use `search -o json`.

An unknown content ID exits 1 and names the `knowledge list` command that shows the valid IDs.

---

## `search <query>`

Search a base.

```bash
ixora knowledge search 'Db2 for i indexing' --knowledge-id "$KB"
ixora knowledge search 'indexing' --knowledge-id "$KB" --search-type hybrid --max-results 10
```

| Flag | Default | Purpose |
|---|---|---|
| `--search-type <type>` | `vector` | `vector`, `keyword`, or `hybrid` |
| `--max-results <n>` | — | Maximum results the server returns |
| `--limit <n>` | `20` | Page size |
| `--page <n>` | `1` | Page number |

Columns: `ID`, `CONTENT`, `NAME`, `SCORE` (the reranking score, when the server reports one). The table cuts `CONTENT` to 80 characters. `-o json` carries the full chunk text.

---

## `status <content_id>`

Check the processing status of an upload.

```bash
ixora knowledge status <content_id> --knowledge-id "$KB"
```

Fields: `Content ID`, `Status`, `Error` (the server's `status_message`). `Status` is one of:

| Status | Meaning |
|---|---|
| `processing` | Still being read and embedded |
| `completed` | Searchable |
| `partial` | Some chunks failed. The content is searchable but incomplete. |
| `failed` | Nothing was indexed. `Error` says why. |

The command exits 1 when the status is `failed` or the content ID does not exist. An unknown ID prints ``Knowledge content '<id>' not found. Run `ixora knowledge list …` to see available IDs.`` `-o json` prints the server's `{id, status, status_message}`.

---

## `delete <content_id>`

Delete one piece of content.

```bash
ixora knowledge delete <content_id> --knowledge-id "$KB"
```

---

## `delete-all`

Delete every piece of content in a base. A caller who is not an admin deletes only their own content. It asks for no confirmation and cannot be undone.

```bash
ixora knowledge delete-all --knowledge-id "$KB"
```

---

## `config`

Show the readers (file-type parsers), chunkers, and vector databases a base uses. Check it when an upload fails: the file type needs a reader.

```bash
ixora knowledge config --knowledge-id "$KB" -o json
```

Fields: `Readers`, `Chunkers`, `Vector DBs`. The table prints each as one JSON string; `-o json` is easier to read.

---

## Upload a directory and wait for each file

```bash
KB=user-knowledge
for f in ./docs/*.md; do
  id=$(ixora knowledge upload "$f" --knowledge-id "$KB" -o json | jq -r '.id')
  while [ "$(ixora knowledge status "$id" --knowledge-id "$KB" -o json | jq -r '.status')" = processing ]; do
    sleep 2
  done
  echo "$f: $(ixora knowledge status "$id" --knowledge-id "$KB" -o json | jq -r '.status')"
done
```

---

## See also

- [`learnings.md`](learnings.md): the records behind IBM i Learned Knowledge
- [`memories.md`](memories.md): short facts about a user, not documents
- [`agents.md`](agents.md): give an agent a knowledge base with the manifest's `knowledge` key
- [`status.md`](status.md): the `KNOWLEDGE` section lists the same bases
- [`access.md`](access.md): roles and service-account scopes
