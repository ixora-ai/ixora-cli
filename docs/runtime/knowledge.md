# `ixora knowledge`

Upload documents to a knowledge base, search them, and check their processing status. A knowledge base is a document store that agents search at run time.

```bash
ixora knowledge bases
ixora knowledge upload [file_path] | --from-url <url>
ixora knowledge list
ixora knowledge get [content_id]
ixora knowledge search '<query>'
ixora knowledge status <content_id>
ixora knowledge delete <content_id>
ixora knowledge delete-all
ixora knowledge config
```

Every subcommand except `bases` takes two targeting flags:

| Flag | Purpose |
|---|---|
| `--knowledge-id <id>` | Knowledge base ID, from [`bases`](#bases) |
| `--db-id <id>` | Database ID of the base's contents table (`agentos-db:<table>`), an alternative to `--knowledge-id` |

An instance has three knowledge bases, so name one with either flag. Without it, the server refuses the request:

```text
Error: Invalid request: db_id or knowledge_id query parameter is required when using multiple knowledge bases. Available IDs: [...]
```

The examples on this page target the User Documents base through `$KB`:

```bash
KB=$(ixora knowledge bases -o json | jq -r '.data[] | select(.name=="User Documents") | .id')
```

## Embedding model

Every knowledge base embeds with the instance's embedding model, `IXORA_EMBEDDING_MODEL`, in `provider:model` form: for example `openai:text-embedding-3-small` (the default), `ollama:nomic-embed-text` or `cohere:embed-english-v3.0`. [`ixora status`](status.md) shows it. It is set in the instance's `.env` (the `compose.yaml` folder) and read at startup.

To switch to another embedding model:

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

Content an admin uploads is shared: every caller sees it, and only an admin deletes it. Content uploaded by any other caller belongs to that caller; they and admins see it, nobody else does.

---

## `bases`

List the knowledge bases on the instance. The list comes from `GET /config`.

```bash
ixora knowledge bases -o wide
```

```text
  ID                                     NAME                       DB                                           TABLE
 ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  5f1bd8f7-b3c8-33e6-ad49-f2264842d3d5   IBM i Security Knowledge   agentos-db:security_knowledge_contents       security_knowledge_contents
  caf2e29e-823a-cac4-f69c-9fd86a75970d   User Documents             agentos-db:user_knowledge_contents           user_knowledge_contents
  f7eb2451-3532-ba25-2b29-b43f60235c80   IBM i Learned Knowledge    agentos-db:ibmi_learned_knowledge_contents   ibmi_learned_knowledge_contents
```

- **IBM i Security Knowledge**: curated security reference (attack vectors, severity rules) that the security agent searches.
- **User Documents**: empty at install. Upload your own documents here.
- **IBM i Learned Knowledge**: insights agents save as they work. See [`learnings.md`](learnings.md).

Use `-o wide` or `-o json` to copy an ID: on a narrow terminal the default table shortens IDs. `ID` is the value for `--knowledge-id`. `NAME` is the value for the `knowledge` key in an [agent manifest](agents.md).

`bases` takes no targeting flags. `-o json` prints the list envelope, `{"data": [...]}`, with the `knowledge_instances` records; `--json <fields>` projects them.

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
Check status: ixora knowledge status <content_id>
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

Show one content record.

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
KB=$(ixora knowledge bases -o json | jq -r '.data[] | select(.name=="User Documents") | .id')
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
