# Output formats

Pick a format with `-o <format>` or `--json`. Without either, the CLI prints a table when stdout is a terminal and JSON when it is not, so piped output is JSON by default.

| Format | Select with | Output |
|---|---|---|
| `table` | default in a terminal, or `-o table` | Columns fitted to the terminal width |
| `wide` | `-o wide` | The same table with every column and every full value |
| `json` | default when piped, or `-o json` / `--json` | Pretty-printed JSON on stdout |
| `compact` | `-o compact` | A JSON summary of a run (run commands only) |

- `--json` wins over `-o` when both are given.
- `-o` with any other value is ignored: the terminal check decides.
- JSON is never colored. Messages (`Error:`, `Warning:`, `Success:`, spinners) go to stderr, so stdout stays parseable.

```bash
ixora agents list                    # table in a terminal, JSON when piped
ixora agents list -o json            # always JSON
ixora agents list -o table           # a table even when piped
ixora connections list -o wide       # every column, nothing cut
ixora agents list --json id,name     # JSON with two fields per row
```

---

## Tables

```text
$ ixora agents list
  ID                     RUNS AS                           MODEL                         APPROVALS   STATE
 ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  ibmi-agent             acmedev                           anthropic:claude-sonnet-4-6   confirm     ready
  ibmi-knowledge-agent   -                                 anthropic:claude-sonnet-4-6   confirm     ready
  postgres-sales         shop: shop_ro, shop_rw: shop_rw   anthropic:claude-sonnet-4-6   confirm     ready · override
  sqlite-inventory       inventory                         anthropic:claude-sonnet-4-6   confirm     ready
prod · devuser · member
```

- Bold headers over one rule; no borders.
- Columns fit the terminal width, or `COLUMNS` when set. A long cell is cut with `…`; identifier columns (ids, names, hosts) are cut in the middle.
- When the columns do not fit, the least important ones are hidden. A dim line on stderr names them: `2 columns hidden (SPECIAL, AGENTS): -o wide`.
- Cells are shortened: timestamps show as relative times (`3h ago`), lists as the first item and a count (`*ALLOBJ +7`), multi-line text as its first line, and some long ids as their first 8 characters. `-o wide` shows the full values, with timestamps in UTC.
- An empty list prints `No items found.` on stderr.
- With `-o table` and piped stdout, columns keep their natural width.
- The last line (`prod · devuser · member`) is the identity line: instance, user and role, on stderr, in a terminal only. See [Who am I signed in as](runtime/access.md#who-am-i-signed-in-as).

---

## JSON

The shape depends on the command:

- **List commands** wrap the rows in an envelope: `{"data": [...], "meta": {...}}`. The rows are the API's full records, usually with more fields than the table shows. A few commands emit the table's rows instead: `evals list`, `approvals list`, `schedules list` and `runs`, `registries list`, `knowledge search`. `ixora instances` prints a plain array.
- **Detail commands** (`get`) print the record itself, with no envelope.
- **Commands that change something** print a result object, for example `{"session_id": "…", "action": "deleted"}`. In a terminal they print `Success: …` on stderr instead.

### Keep only some fields

`--json <fields>` keeps the listed fields and drops the envelope: a list prints a flat array, a detail command a flat object.

```text
$ ixora agents list --json id,name
[
  {
    "id": "ibmi-agent",
    "name": "IBM i Agent"
  },
  {
    "id": "ibmi-security-agent",
    "name": "IBM i Security Agent"
  },
  …
]
```

A field that matches no row prints `Warning: Field "<name>" did not match any rows.` on stderr. Run with `-o json` to see the real field names; traces, for example, use `trace_id`, not `id`.

### Pagination

List commands take `--page` and `--limit` (defaults `1` and `20`; both must be positive integers). The envelope's `meta` carries the totals. A `--json <fields>` projection has no `meta`.

```bash
$ ixora traces list --page 2 --limit 50 -o json | jq -c '.meta'
{"page":2,"limit":50,"total_pages":3,"total_count":134,"search_time_ms":2.64}
```

Some commands add fields to `meta`, such as `search_time_ms` here.

---

## Compact

`-o compact` prints one JSON summary of a run. It applies to `run`, `continue`, `resume` and `runs` under `agents`, `teams` and `workflows`. Every other command treats `compact` as `json`.

```json
{
  "status": "COMPLETED",
  "run_id": "…",
  "session_id": "…",
  "agent_id": "ibmi-agent",
  "content": "…",
  "pending_tool": null,
  "metrics": {
    "input_tokens": 1830,
    "output_tokens": 212,
    "total_tokens": 2042,
    "duration": 4.1
  }
}
```

`pending_tool` holds the paused tool call when the run is waiting for confirmation (exit code `4`): one object, or an array when several calls wait.

---

## Streaming

`--stream` on `agents run`, `teams run` and `workflows run` reads the run's event stream (SSE, server-sent events).

- Table output prints the response as it arrives. In a terminal, a run that pauses asks you to approve or reject inline.
- `-o json` prints one JSON array of every event after the run ends.
- `-o compact` prints the summary above after the run ends.

If the connection drops, reconnect with `agents resume`. See [Resume a dropped stream](troubleshooting.md#the-stream-dropped-mid-run).

---

## Interactive views

These need a terminal on stdin and stdout:

- [`ixora chat`](runtime/chat.md): a chat screen for agents, teams and workflows. It ignores `-o` and `--json` and honors `--no-color`. Without a terminal it exits `1`.
- `ixora sessions browse` and `ixora traces browse`: browse sessions and their runs, or traces and their spans. Without a terminal, or with JSON output, they exit `1` with `browse needs a terminal; use 'ixora sessions list -o json'`.

---

## Scripting examples

Each agent's model and whether you can run it:

```bash
ixora agents list --json id | jq -r '.[].id' | while read -r id; do
  ixora agents get "$id" -o json | jq -r '"\(.id)\t\(.runtime.runnable)\t\(.runtime.model.id)"'
done
```

Traces that did not finish `OK`:

```bash
ixora traces list --json trace_id,status,duration \
  | jq -r '.[] | select(.status != "OK") | "\(.trace_id)\t\(.status)\t\(.duration)"' \
  | column -t
```

Run an agent, then open its trace. A run id is not a trace id, so look the trace up by run:

```bash
RUN_ID=$(ixora agents run ibmi-agent 'List the libraries on this system' -o json | jq -r '.run_id')
TRACE_ID=$(ixora traces list --run-id "$RUN_ID" --json trace_id | jq -r '.[0].trace_id')
ixora traces get "$TRACE_ID"
```
