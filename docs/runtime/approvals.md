# `ixora approvals`

> **Experimental, off by default.** Enable the group with
> `ixora features enable approvals` (or set `IXORA_FEATURE_APPROVALS=1`). See
> `ixora features list`.

List and resolve **approval records**: requests for human sign-off that
AgentOS stores when a tool declared with an approval requirement pauses a run.
Show and set the instance's default **approval mode** with
[`mode`](#mode-mode----clear).

Ixora's IBM i tools do not create approval records. They pause the run for
confirmation instead, which you resolve with
[`agents continue`](agents.md#continue-agent_id-run_id-tool_results) or inline
with `--stream`. On a stack that runs only Ixora's agents, this list is usually
empty.

```bash
ixora approvals list [--status <status>] [--agent-id <id>]
ixora approvals get [id]
ixora approvals resolve <id> --status approved|rejected [--resolution-data '<json>']
ixora approvals mode [confirm|bypass] [--clear]
```

## Who can do what

- **Members** list and get their own approval records only.
- **Admins** list and get every record. Only an admin can resolve one: for a
  member, `resolve` answers not found.
- **Everyone** can show the default approval mode. Only an admin can set or
  clear it (`config:write`).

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

## `mode [mode] | --clear`

Show or set the instance's default approval mode. It applies to every agent
without its own setting
([`agents set-approval`](agents.md#set-approval-agent_id-mode----clear)),
built-in agents and manifest agents alike.

| Mode | Effect |
|---|---|
| `confirm` (default) | Each call to `validate_and_run_sql`, `run_cl`, `run_write_tool`, or a toolkit tool under `confirm` pauses the run until a person approves or rejects it. |
| `bypass` | Those calls run without asking. Write statements and CL commands run on the caller's IBM i profile. |

The IBM i toolkit's own checks and the profile's authority still apply under
`bypass`. The full list of what `bypass` does not change is in
[`agents set-approval`](agents.md#set-approval-agent_id-mode----clear).

```bash
ixora approvals mode               # show the default
ixora approvals mode bypass        # set it (admin)
ixora approvals mode --clear       # remove it: confirm applies again (admin)
```

```text
$ ixora approvals mode
Default approval mode on prod: confirm (nothing set)
```

- The setting is stored on the instance and read when a run starts or
  continues. No restart.
- An agent's own setting wins over the default.
- `nothing set` means no default is stored, so `confirm` applies. `set by an
  admin` means one is stored.
- Setting prints `Success: Default approval mode on prod is now bypass (was
  confirm). …`. Setting `bypass` adds a warning line on stderr.
- `-o json`: showing or clearing prints `{mode, source}` (`source` is `api`
  or `builtin`); setting prints `{mode, source, previous}`.
- An unknown mode, or a mode with `--clear`, exits `1` before any request. A
  member who sets or clears it gets `403` (exit `1`).
- [`ixora status`](status.md) shows the default and each agent's mode.

---

## Approvals and paused runs

| Mechanism | Created when | Resolve with |
|---|---|---|
| Paused run (Ixora's IBM i tools) | A run calls `validate_and_run_sql`, `run_cl`, or `run_write_tool`, and the agent's approval mode is `confirm` | `ixora agents continue <run_id> --confirm` or `--reject [note]`, or inline with `--stream` |
| Approval record | A tool declared with an approval requirement pauses a run | `ixora approvals resolve <id> --status approved` |

---

## See also

- [`agents.md`](agents.md#when-the-agent-pauses-for-approval): paused runs and how to continue them
- [`../features.md`](../features.md): enable and disable gated command groups
