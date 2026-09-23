# Getting Started

This page takes you from zero to a running ixora stack and your first agent run. For the deep walkthrough of every install prompt, see [`stack/install.md`](stack/install.md).

---

## Prerequisites

| Requirement | Verify with |
|---|---|
| Node.js >= 22 | `node --version` |
| Docker Desktop or Podman | `docker compose version` or `podman compose version` |
| Container runtime running | `docker info` (must not error) |
| IBM i with Mapepire service on port 8076 | reachable from your workstation |
| Model provider API key | Anthropic, OpenAI, Google — or Ollama (no key) |

---

## 1. Install the CLI

Global install:

```bash
npm install -g @ibm/ixora
ixora --cli-version
```

Or one-shot via `npx`:

```bash
npx @ibm/ixora stack install
```

---

## 2. Run the interactive installer

```bash
ixora stack install
```

The installer collects:

1. Container runtime (auto-detected — `docker compose`, `podman compose`, or legacy `docker-compose`).
2. Model provider (Anthropic recommended) and API key.
3. A human-readable instance display name.
4. An image version tag.
5. A **pack selection** — an interactive picker over the packs the image declares (bundles of agents/teams/workflows/knowledge, pre-checked all-on). Keep all for everything, or uncheck to trim the footprint.

Everything is written to `~/.ixora/`:

```
~/.ixora/
  .env                  # settings, API keys, the instance's bootstrap sign-in key (mode 0600)
  ixora-systems.yaml    # configured instances (stack + external)
  secrets/<id>.vault.key  # the instance's vault key — back it up
  docker-compose.yml    # auto-generated; do not edit
  user_tools/           # custom tool definitions (mounted into the API container)
```

When the health check passes, you see:

```
 ixora is running!

  Stack:   full
  UI:      http://localhost:13000
  API:     http://localhost:18000
  MCP:     http://localhost:18000/mcp
```

The installer never asks for IBM i credentials. Store a sign-on on the instance
instead; the password is encrypted there with the instance's vault key:

```bash
ixora connections add --host myibmi.example.com --user MYUSER
```

See [`runtime/connections.md`](runtime/connections.md).

---

## 3. Day-to-day stack lifecycle

```bash
ixora stack status        # what's running, on which profile
ixora stack stop          # stop everything
ixora stack start         # start everything (uses the persisted --profile)
ixora stack logs api-default
ixora stack restart api-default
ixora stack upgrade       # pull latest images and restart
```

See [`stack/lifecycle.md`](stack/lifecycle.md) for details.

---

## 4. Talk to a running AgentOS

Once an instance is up, the runtime commands target it implicitly. Your first
connection (`ixora connections add`) becomes your default, and an agent's IBM i
tools run on it when you run a built-in agent or one you applied — no binding
needed. Bind a profile slot (`ixora agents bind`) when other users or a
schedule run the agent; see [connections](runtime/connections.md).

```bash
ixora status              # AgentOS overview: agents, teams, knowledge, databases
ixora agents list
ixora agents run sql-agent 'Show the 10 largest tables in QSYS2'
ixora traces list
ixora knowledge search "DB2 for i indexing"
```

Use `--stream` to follow long-running agents in real time:

```bash
ixora agents run sql-agent 'audit job log volumes' --stream
```

---

## 5. Multiple instances — stack and external

ixora can manage more than one IBM i system, and also register **external** AgentOS endpoints (any AgentOS-compatible URL) that it does not lifecycle-manage.

```bash
# Add another stack instance (interactive — prompts for an id and display name)
ixora stack add

# Register an external AgentOS endpoint (then offers to sign in)
ixora instances add --id personal --agentos-url https://ixora.example.com

ixora instances list                # shows KIND, URL and USER (who you are signed in as); default marked with *
```

Target a specific instance per-call, or set a persistent default:

```bash
ixora --instance prod agents list           # one-off override
ixora instances default prod                # persistent default
ixora agents list                         # now uses prod
ixora --instance dev agents list            # flag still wins
ixora instances default --clear             # require --instance again
```

See [`stack/systems.md`](stack/systems.md) and [`runtime/README.md`](runtime/README.md) for the full rules.

---

## 6. Use with Claude Code

This repo doubles as a [Claude Code plugin marketplace](https://docs.anthropic.com/en/docs/claude-code/plugins) exposing the `use-ixora` skill, which teaches Claude how to drive the CLI for you.

The skills ship inside the `@ibm/ixora` package, so the CLI installs them from your
local install (via the [`skills`](https://github.com/vercel-labs/skills) installer) —
**no GitHub or repo access required**:

```bash
ixora skills install          # add --global to install to your user directory
ixora skills install --agent claude-code cursor   # target specific coding agents
ixora skills update           # re-sync installed skills from your @ibm/ixora (--yes updates all)
```

Or via the Claude Code marketplace (requires access to the private `ibmi-agi/ixora-cli` repo):

```bash
claude plugin marketplace add ibmi-agi/ixora-cli
claude plugin install use-ixora@ixora-cli
```

Claude activates the skill automatically (e.g. "install ixora", "run an agent on prod") or you can call it explicitly as `/ixora-cli:use-ixora`.

---

## Where to go next

- Detailed install walkthrough → [`stack/install.md`](stack/install.md)
- Choose a stack shape → [`stack/profiles.md`](stack/profiles.md)
- Every global flag → [`global-options.md`](global-options.md)
- Run your first agent → [`runtime/agents.md`](runtime/agents.md)
