# `ixora status`

Show what the targeted instance serves: its databases, storage, models, built-in agents and teams, and knowledge bases. The data comes from `GET /config`.

```bash
ixora status
ixora status -o json
```

No subcommands and no flags of its own. Members can run it (`config:read`). To check only that the API is up, use [`ixora health`](health.md). For the containers of a local stack, use [`ixora stack status`](../stack/lifecycle.md#status).

---

## Output

```text
$ ixora status
OS ID:  94f6aaf9-809e-5615-b50d-1bca2fc02a0e

DATABASES (1)
  - agentos-db (primary)

STORAGE
Sessions:   agentos-db
Metrics:    agentos-db
Memory:     agentos-db
Knowledge:  agentos-db:security_knowledge_contents, agentos-db:user_knowledge_contents,
            agentos-db:ibmi_learned_knowledge_contents
Evals:      agentos-db
Traces:     agentos-db

MODELS (1)
  ID                  PROVIDER
 ───────────────────────────────
  claude-sonnet-4-6   Anthropic

AGENTS (4)
  ID                     NAME                    DB           DESCRIPTION
 ──────────────────────────────────────────────────────────────────────────────────────────────────
  ibmi-agent             IBM i Agent             agentos-db   Generalist IBM i agent. Talks to Db…
  ibmi-security-agent    IBM i Security Agent    agentos-db   Investigates IBM i security posture…
  ibmi-sysadmin-agent    IBM i Sys Admin Agent   agentos-db   Reference sys admin agent for IBM i…
  ibmi-knowledge-agent   IBM i Knowledge Agent   agentos-db   Answers questions about IBM i (AS/4…

TEAMS (1)
  ID          NAME         MODE         DB           DESCRIPTION
 ──────────────────────────────────────────────────────────────────────────────────────────────────
  ibmi-team   IBM i Team   coordinate   agentos-db   Coordinated IBM i team with four specialist …

KNOWLEDGE (3)
  ID                       NAME                     DB                       TABLE
 ──────────────────────────────────────────────────────────────────────────────────────────────────
  5f1bd8f7-b3…264842d3d5   IBM i Secur… Knowledge   agentos-db:…e_contents   security_knowledge_c…
  caf2e29e-82…d86a75970d   User Documents           agentos-db:…e_contents   user_knowledge_conte…
  f7eb2451-35…3f60235c80   IBM i Learn… Knowledge   agentos-db:…e_contents   ibmi_learned_knowled…
```

| Section | Shows |
|---|---|
| `OS ID` | The instance's AgentOS ID, followed by `Name` and `Description` when the instance sets them |
| `DATABASES` | Database IDs; `(primary)` marks the one AgentOS stores its own data in |
| `STORAGE` | Which database holds sessions, metrics, memory, knowledge, evals, and traces |
| `MODELS` | The models the built-in agents and team leaders use right now |
| `AGENTS`, `TEAMS`, `WORKFLOWS` | Components built into the image |
| `KNOWLEDGE` | Knowledge bases, the same list as [`ixora knowledge bases`](knowledge.md#bases) |
| `INTERFACES` | Extra HTTP interfaces the instance mounts |

A section with no entries is left out: an Ixora instance has no workflows or interfaces by default.

- **Agents you apply from a manifest do not appear here.** `status` lists what the image defines. [`ixora agents list`](agents.md) lists every agent, applied ones included.
- **`MODELS` is not a catalog.** It lists the models in use. [`ixora models list`](models.md) lists the ones you can pick.
- **Tables fit the terminal.** Long IDs and descriptions are shortened, and descriptions stop at 80 characters. `-o wide` shows every column, descriptions included, in full.

`-o json` prints the raw `/config` payload, unchanged. Use it in scripts:

```bash
ixora status -o json | jq -r '.agents[].id'
ixora status -o json | jq -r '.knowledge.knowledge_instances[] | "\(.id) \(.name)"'
```

---

## When to use it

- After an install or `ixora stack restart`: confirm the agents and teams you expect are loaded.
- When you need a database ID, for [`ixora databases migrate`](databases.md) or a `--db-id` flag.
- When the image's components look wrong: compare with `ixora stack packs list`, which shows the packs the image enables. See [`../stack/config.md#stack-packs`](../stack/config.md#stack-packs).

---

## See also

- [`health.md`](health.md): up or down, uptime, latency
- [`docs.md`](docs.md): every HTTP endpoint the instance serves
