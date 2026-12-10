# `ixora status`

Show where you stand on the targeted instance: the server, who you are on it, the default approval mode, the knowledge bases' embedding model, each agent and the IBM i user it runs as for you, and what needs your attention.

```bash
ixora status
ixora status -o json
```

No subcommands and no flags of its own. Anyone signed in can run it. It shows your own view: another user sees their own connections and fixes. To check only that the API is up, use [`ixora health`](health.md). For everything on the instance (users, providers, the model catalog, counts), use [`ixora instances info`](../instances.md#ixora-instances-info-id). For the containers of a local instance, run `docker compose ps` (or `podman compose ps`) in its folder.

---

## Output

```text
$ ixora status

prod  https://ixora.example.com
Server   1.0.0 · ok · 120 ms
You      devuser (member) · default connection devuser@acmedev
Approval instance default confirm (nothing set; an agent's own setting wins)
Embedder ollama:nomic-embed-text (768 dimensions) · knowledge bases

AGENTS (4)
  ID                     RUNS AS                          MODEL                         APPROVALS   STATE
 ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  ibmi-agent             devuser@acmedev (your default)   anthropic:claude-sonnet-4-6   bypass      ready
  ibmi-knowledge-agent   no IBM i                         anthropic:claude-sonnet-4-6   confirm     ready
  system-status          svc@acmedev                      anthropic:claude-sonnet-4-6   confirm     ready · 1 schedule
  order-holds            release: no connection           anthropic:claude-sonnet-4-6   confirm     not runnable

Teams    ibmi-team

NEEDS ATTENTION (1)
  ! order-holds  not runnable: no connection for release
    → ixora agents bind order-holds release=<connection>
Not used by any agent: old@acmedev (not bound, not your default)
Everything on the instance: ixora instances info prod
```

| Part | Shows |
|---|---|
| `Server` | The server version (`GET /info`), its health, and the round trip of `GET /health` |
| `You` | Your name and role, or a service account and its owner, and your default connection |
| `Approval` | The instance's default approval mode (`GET /approval-mode`): `nothing set` (so `confirm`) or `set by an admin`. Left out when your role may not read it (`config:read`) |
| `Embedder` | The embedding model of the built-in knowledge bases (`GET /models/embedder`, the instance's `IXORA_EMBEDDING_MODEL`) and its dimensions. Left out when your role may not read it (`config:read`) or the instance does not report it |
| `RUNS AS` | The connection the agent runs on for you: a bound connection, `(your default)`, `no connection`, or `no IBM i` for an agent without a profile slot. An agent with several slots names each one |
| `MODEL` | The model the agent resolves to: its override, its manifest preference, or the instance default |
| `APPROVALS` | The agent's approval mode: `confirm` (confirmation-required tools pause the run) or `bypass` (they run without asking). [`agents get`](agents.md#get-agent_id) says whether the agent's setting or the instance default chose it. Set it with [`agents set-approval`](agents.md#set-approval-agent_id-mode----clear----default) (`--default` for the instance default) |
| `STATE` | `ready` when you can run it, `not runnable` when a slot has no connection for you, `· override` when you may run it on other connections with [`agents run --connection`](agents.md#run-agent_id-message), and how many schedules it has |
| `NEEDS ATTENTION` | What to fix, each with the command that fixes it (below). `✓ Nothing needs attention.` when there is nothing |

`NEEDS ATTENTION` lists:

- **An agent you cannot run.** A profile slot has no binding and you have no default connection. The agent's owner or an admin gets the `agents bind` line. Anyone else gets `connections default` or `connections add`. Agents with the same problem share one line.
- **Schedules that cannot run.** Schedules never use a default connection, so every slot needs a binding.
- **A model whose provider has no key.** Shown only to callers who can read the providers.

The table fits the terminal; `-o wide` shows every column in full. [`ixora agents get <id>`](agents.md#get-agent_id) has the detail for one agent: its version, each slot's special authorities, and its schedules.

`-o json` prints the same summary:

```bash
ixora status -o json | jq -r '.agents[] | select(.runnable == false) | .id'
ixora status -o json | jq '.attention'
```

| Field | Holds |
|---|---|
| `instance` | `id` and `url` |
| `server` | `status`, `latency_ms`, `version` |
| `you` | `name`, `kind`, `role`, `default_connection`; null when the instance would not say |
| `approval_default` | `mode`, `source` (`api` or `builtin`); null when your role may not read it |
| `embedder` | `model` (`provider:model`), `dimensions`; null when your role may not read it or the instance does not report it |
| `agents[]` | `id`, `name`, `runs_as`, `model`, `approval` (`confirm` or `bypass`; `-` for an agent the instance has no runtime view of), `state`, `runnable` (null for an agent the instance has no runtime view of) |
| `teams`, `workflows` | IDs; null when you may not list them |
| `attention[]` | `subject`, `problem`, `fix` |
| `unused_connections` | Your connections no agent is bound to that are not your default |

Exit codes: `0` when the API answers `ok`, `1` for another health status or a refused request, `2` when the instance does not answer.

---

## When to use it

- When you switch to an instance: see what you can run there, and as whom.
- After you add a connection, bind an agent, or change a model: confirm it took.
- When an agent will not run: the fix is in `NEEDS ATTENTION`.

---

## See also

- [`agents.md`](agents.md): `agents list` shows the same columns, `agents get` the detail
- [`connections.md`](connections.md): your connections and your default
- [`health.md`](health.md): up or down, uptime, latency
