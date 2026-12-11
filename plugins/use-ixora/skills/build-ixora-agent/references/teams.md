# Teams of agents

A team is a leader model that works with several applied agents, its members. The leader decides which member answers, and each member runs its own tools on its own sources, so a team can answer a question that spans a Postgres database and an IBM i. The team manifest names members by agent id; it holds no sources, tools or connections.

Build and apply each member first (SKILL.md), then write the team.

## The manifest: `team.yaml`

```yaml
apiVersion: ixora/v3
kind: Team
id: order-desk
name: Order Desk
description: Answers questions about orders and the support tickets about them.
instructions: |
  Send questions about orders, customers and revenue to the sales member.
  Send questions about support tickets to the support member.
  When a question needs both, ask each member for its part and combine the answers.
mode: route              # coordinate (default), route, or broadcast
model: anthropic:claude-sonnet-4-6   # the leader's model; a preference, as on an agent
members:                 # 1 to 32 applied ixora/v3 agent ids
  - sales-analyst
  - support-desk
```

- `mode: coordinate` lets the leader delegate parts of a question and combine the answers. `route` sends each question to one member. `broadcast` sends it to every member.
- `instructions` may also be `{ file: instructions.md }`, relative to the manifest.
- `members` lists agents applied with `ixora agents apply`. A code-defined agent, an agent you may not see, and an `ixora/v2` agent are refused.
- Unknown keys are refused. A team id may not be an agent id.

## Diff and apply

```bash
ixora teams diff ./order-desk --json
ixora teams apply ./order-desk --json
```

Apply reports `action` as `created`, `updated`, `repinned` (only a member's version moved) or `unchanged`, and `members[]` with each member's `pinned_version`, `current_version` and `state`. Applying a team needs `agents:<id>:run` for each member (`403 member_run_denied` otherwise), and only the team's owner or an admin applies to it again. `ixora teams create <id> --member <agent-id> --member <agent-id> --mode route --instructions '<text>'` creates a team without a file, but changes need a manifest.

Each apply pins every member at its current version, and the team runs those versions until it is applied again. `ixora teams get <id> --json` shows `member_pins[]`:

| State | Meaning | Fix |
|---|---|---|
| `current` | The team runs the member's current version. | None. |
| `stale` | The team pins an older version, which still runs. | Apply the team again to pick up the member's change. |
| `blocked` | The member's current version has other sources or tools, so team runs are refused with `409 sources_changed`. | Apply the team again. |
| `gone` | The member is archived. | Restore it, or remove it from `members` and apply. |
| `hidden` | You may not see the member. | Ask its owner or an admin. |

After you change and apply a member, diff and apply the team too.

## Verify

```bash
ixora teams run <team-id> '<a question that needs one member>' --session-id <new-id> -o compact
ixora sessions runs <new-id> --json | jq -r '.data[].tools[]?.tool_name'   # which tools ran
```

A team run needs `agents:<id>:run` for every member. It takes no `--connection`: each member runs on the connections it was applied with. When a member's tool pauses for approval, the team run pauses (exit `4`); show the call to the user and continue only on their yes with `ixora teams continue <team-id> <run_id> --session-id <session_id> --confirm`, or `--reject '<note>'` on their no (the pause prints both commands with the ids filled in). Ask a question that needs two members to see the leader combine them.

`ixora teams delete <team-id>` archives the team and leaves its members unchanged. An agent that a live team includes cannot be deleted until the team is.
