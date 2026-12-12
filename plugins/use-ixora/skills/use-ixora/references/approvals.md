# `ixora approvals`

> **Experimental, off by default.** Enable the group with
> `ixora features enable approvals` (or set `IXORA_FEATURE_APPROVALS=1`). See
> `ixora features list`.

List and resolve **approval records**: requests for human sign-off that
AgentOS stores when a tool declared with an approval requirement pauses a run.

Ixora's database tools (IBM i and Toolbox) do not create approval records. They pause the run for
confirmation instead, which you resolve with
[`agents continue`](https://ixora-docs.mintlify.app/cli/runtime/agents.md) or inline
with `--stream`. On an instance that runs only Ixora's agents, this list is usually
empty.

```bash
ixora approvals list [--status <status>] [--agent-id <id>]
ixora approvals get [id]
ixora approvals resolve <id> --status approved|rejected [--resolution-data '<json>']
```

## Who can do what

- **Members** list and get their own approval records only.
- **Admins** list and get every record. Only an admin can resolve one: for a
  member, `resolve` answers not found.

---

## `list`

```bash
ixora approvals list
ixora approvals list --status pending
ixora approvals list --agent-id <agent_id> -o json
```

| Flag | Default | Purpose |
|---|---|---|
| `--status <status>` | — | Filter by status: `pending`, `approved`, `rejected`, `expired`, or `cancelled`. |
| `--agent-id <id>` | — | Filter by agent id. |
| `--limit <n>` | `20` | Results per page. |
| `--page <n>` | `1` | Page number. |

Columns: `ID`, `STATUS`, `TYPE` (the approval type), `SOURCE` (the source
kind and the agent, team, or workflow id), `TOOL`, `CREATED_AT`. `-o json`
prints the same fields: `id`, `status`, `approval_type`, `source`,
`tool_name`, `created_at`. For the full record, use `get <id> -o json`.

---

## `get <id>`

```bash
ixora approvals get <id>
ixora approvals get <id> -o json
```

Fields: `ID`, `Status`, `Type`, `Source`, `Run ID`, `Tool`, `Tool Args`,
`Context`, `Created`. `-o json` prints the full record: `run_id`,
`session_id`, `agent_id`, `tool_name`, `tool_args`, `requirements`, `context`,
and the resolution fields.

---

## `resolve <id>`

Approve or reject a pending approval. Admin only.

```bash
ixora approvals resolve <id> --status approved
ixora approvals resolve <id> --status rejected \
  --resolution-data '{"reason":"insufficient justification"}'
```

| Flag | Required | Purpose |
|---|---|---|
| `--status <status>` | yes | `approved` or `rejected`. |
| `--resolved-by <user>` | no | Who resolved it. The server records the signed-in caller instead when it knows one. |
| `--resolution-data <json>` | no | JSON attached to the resolution. |
| `--dry-run` | no | Check the approval exists and print the payload as JSON. Nothing changes. |

- Prints `ID`, `Status`, `Resolved By`, `Resolved At`.
- Invalid JSON in `--resolution-data` exits `1` before any request is sent.
- Only a `pending` approval can be resolved. Any other status exits `1` with
  `Approval is already '<status>' and cannot be resolved` (`409`).

---

## Approvals and paused runs

| Mechanism | Created when | Resolve with |
|---|---|---|
| Paused run (Ixora's database tools) | A run calls a tool that needs confirmation (on IBM i `validate_and_run_sql`, `run_cl` or `run_write_tool`; a `confirm: true` named tool; a prebuilt or toolkit tool listed under `confirm`), and the agent's approval mode is `confirm` ([`agents set-approval`](https://ixora-docs.mintlify.app/cli/runtime/agents.md)) | `ixora agents continue <run_id> --confirm` or `--reject [note]`, or inline with `--stream` |
| Approval record | A tool declared with an approval requirement pauses a run | `ixora approvals resolve <id> --status approved` |

---

## See also

- [ixora agents](https://ixora-docs.mintlify.app/cli/runtime/agents.md): paused runs and how to continue them
- [ixora features](https://ixora-docs.mintlify.app/cli/features.md): enable and disable gated command groups
