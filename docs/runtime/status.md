# `ixora status`

Show where you stand on the targeted instance: the server, who you are on it, the default approval mode, the knowledge bases' embedding model, each agent and the connections its sources run on, and what needs your attention.

```bash
ixora status
ixora status -o json
```

No subcommands and no flags of its own. Anyone signed in can run it. It shows your own view: another user sees the agents and connections they may see, and their own fixes. To check only that the API is up, use [`ixora health`](health.md). For everything on the instance (users, providers, the model catalog, counts), use [`ixora instances info`](../instances.md#ixora-instances-info-id). For the containers of a local instance, run `docker compose ps` (or `podman compose ps`) in its folder.

---

## Output

```text
$ ixora status

prod  https://ixora.example.com
Server   1.0.0 · ok · 120 ms
You      devuser (member)
Approval instance default confirm (nothing set; an agent's own setting wins)
Embedder ollama:nomic-embed-text (768 dimensions) · knowledge bases

AGENTS (5)
  ID                     RUNS AS                           MODEL                         APPROVALS   STATE
 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  ibmi-agent             acmedev                           anthropic:claude-sonnet-4-6   confirm     ready
  ibmi-knowledge-agent   -                                 anthropic:claude-sonnet-4-6   confirm     ready
  postgres-sales         shop: shop_ro, shop_rw: shop_rw   anthropic:claude-sonnet-4-6   confirm     ready · override · 1 schedule
  mysql-support          support_ro                        anthropic:claude-sonnet-4-6   bypass      ready
  order-holds            no connection                     anthropic:claude-sonnet-4-6   confirm     not runnable

Teams    ibmi-team, superagent

NEEDS ATTENTION (1)
  ! order-holds  not runnable: its manifest needs an apply, or a source's connection is gone or its owner disabled
    → ixora agents apply <manifest> --connection <source>=<name>
Not used by any agent: old_shop
Everything on the instance: ixora instances info prod
```

| Part | Shows |
|---|---|
| `Server` | The server version (`GET /info`), its health, and the round trip of `GET /health` |
| `You` | Your name and role, or a service account and its owner |
| `Approval` | The instance's default approval mode (`GET /approval-mode`): `nothing set` (so `confirm`) or `set by an admin`. Left out when your role may not read it (`config:read`) |
| `Embedder` | The embedding model of the built-in knowledge bases (`GET /models/embedder`, the instance's `IXORA_EMBEDDING_MODEL`) and its dimensions. Left out when your role may not read it (`config:read`) or the instance does not report it |
| `RUNS AS` | The stored connection the agent's source runs on, the same for every caller and schedule, of any type (`ibmi`, `postgres`, `mysql`, …). An agent with several sources shows `<source>: <connection>` for each. `no connection` marks a source whose connection was removed, and `-` an agent with no sources |
| `MODEL` | The model the agent resolves to: its override, its manifest preference, or the instance default |
| `APPROVALS` | The agent's approval mode: `confirm` (confirmation-required tools pause the run) or `bypass` (they run without asking). [`agents get`](agents.md#get-agent_id) says whether the agent's setting or the instance default chose it. Set it with [`agents set-approval`](agents.md#set-approval-agent_id-mode----clear----default) (`--default` for the instance default) |
| `STATE` | `ready` when it can run, `not runnable` when it cannot (below), `· override` when you may run it on other connections with [`agents run --connection`](agents.md#run-agent_id-message), and how many schedules it has |
| `NEEDS ATTENTION` | What to fix, each with the command that fixes it (below). `✓ Nothing needs attention.` when there is nothing |

`NEEDS ATTENTION` lists:

- **An agent that cannot run.** A manifest agent needs another apply, or a source's connection was removed or its owner disabled: the fix is `ixora agents apply <manifest> --connection <source>=<name>`, which the agent's owner or an admin runs. A code-defined agent with IBM i tools runs on the connection of `ibmi-agent`, so while no admin has applied `ibmi-agent` the fix names `ixora agents apply examples/ibmi-agents/ibmi-agent --connection system=<connection>`. An agent built in Studio that uses IBM i tools without a `sources:` block must be written as an `ixora/v3` manifest and applied. Agents with the same problem share one line.
- **A model whose provider has no key.** Shown only to callers who can read the providers.

The table fits the terminal; `-o wide` shows every column in full. [`ixora agents get <id>`](agents.md#get-agent_id) has the detail for one agent: its version, each source with its connection, scope, access and state, and its schedules.

`-o json` prints the same summary:

```bash
ixora status -o json | jq -r '.agents[] | select(.runnable == false) | .id'
ixora status -o json | jq '.attention'
```

| Field | Holds |
|---|---|
| `instance` | `id` and `url` |
| `server` | `status`, `latency_ms`, `version` |
| `you` | `name`, `kind`, `role`; null when the instance would not say |
| `approval_default` | `mode`, `source` (`api` or `builtin`); null when your role may not read it |
| `embedder` | `model` (`provider:model`), `dimensions`; null when your role may not read it or the instance does not report it |
| `agents[]` | `id`, `name`, `runs_as`, `model`, `approval` (`confirm` or `bypass`; `-` for an agent the instance has no runtime view of), `state`, `runnable` (null for an agent the instance has no runtime view of) |
| `teams`, `workflows` | IDs; null when you may not list them |
| `attention[]` | `subject`, `problem`, `fix` |
| `unused_connections` | The connections you added that no agent's source uses (agent-owned connections aside). Table output prints them after `Not used by any agent:` |

Exit codes: `0` when the API answers `ok`, `1` for another health status or a refused request, `2` when the instance does not answer.

---

## When to use it

- When you switch to an instance: see what you can run there, and on which connections.
- After you add a connection, apply an agent, or change a model: confirm it took.
- When an agent will not run: the fix is in `NEEDS ATTENTION`.

---

## See also

- [`agents.md`](agents.md): `agents list` shows the same columns, `agents get` the detail
- [`connections.md`](connections.md): your connections and the instance's
- [`health.md`](health.md): up or down, uptime, latency
