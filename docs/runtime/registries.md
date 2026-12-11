# `ixora registries`

List the instance's **registry**: the building blocks the deployment registers
with AgentOS. Stored components (Studio agents, teams, workflows) resolve their
models, databases, knowledge, and tools against it.

The registry holds models, databases, vector databases, knowledge bases, the
learning machine, and tools, and the agents and teams that the deployment's
packs declare in code (the default deployment declares none). Agents applied
from a manifest are not in it: list those with [`ixora agents list`](agents.md#list)
or [`ixora components list`](components.md#list).

The registry route needs the `registry:read` scope. An admin has every scope,
and the shipped `member` role holds `registry:read`, so members can list the
registry too.

```bash
ixora registries list [--type <type>] [--name <text>]
```

---

## `list`

```bash
ixora registries list
ixora registries list --type model
ixora registries list --name knowledge -o json
```

| Flag | Default | Purpose |
|---|---|---|
| `--type <type>` | — | Filter by resource type: `agent`, `team`, `workflow`, `model`, `db`, `vector_db`, `knowledge`, `learning`, `tool`, `function`, `schema`, `memory_manager`, `session_summary_manager`. |
| `--name <text>` | — | Keep entries whose name contains this text (case-insensitive). |
| `--limit <n>` | `20` | Results per page, 1 to 100. |
| `--page <n>` | `1` | Page number. |

Columns: `ID`, `NAME`, `TYPE`, `DESCRIPTION`. Only agents and teams carry an `ID`;
other entries are identified by `NAME`.

```text
  ID   NAME                       TYPE        DESCRIPTION
 ─────────────────────────────────────────────────────────
       agentos-db                 db
       IBM i Learned Knowledge    knowledge
       IBM i Security Knowledge   knowledge
       User Documents             knowledge
       ixora                      learning
       claude-sonnet-4-6          model
       ibmi                       tool
       PgVector                   vector_db
```

An agent or team that a pack declares carries the instance suffix
`--<system-id>` when the instance sets `IXORA_SYSTEM_ID`.

---

## See also

- [`components.md`](components.md): stored agents, teams, and workflows, with their versions
- [`models.md`](models.md): the models the instance can run
- [`status.md`](status.md): a point-in-time overview of the instance
