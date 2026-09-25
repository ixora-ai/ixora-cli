# Getting started

Install the CLI, start a local stack, add an IBM i connection, and run an agent. Every install prompt is described in [`stack/install.md`](stack/install.md).

---

## Prerequisites

- **Node.js 22 or later.** Check: `node --version`.
- **Docker or Podman, with Compose, running.** Check: `docker info` (must not error) and `docker compose version`, or the `podman` equivalents.
- **A model provider API key.** Anthropic (recommended), OpenAI, Google, or a custom API provider such as DeepSeek or xAI. Ollama and OpenAI-compatible servers need none. Knowledge search and agent learning also need an `OPENAI_API_KEY` for embeddings.
- **An IBM i running the Mapepire server** (default port `8076`), reachable from this machine. Check: `nc -vz <host> 8076`. You also need a user profile and password for agents to run as.

---

## 1. Install the CLI

```bash
npm install -g @ibm/ixora
ixora --cli-version
```

To run without a global install: `npx @ibm/ixora stack install`.

---

## 2. Install the stack

```bash
ixora stack install
```

The installer detects Docker or Podman, then asks for:

1. The registry token, only if the images need one and this machine has not registered one ([`stack/register.md`](stack/register.md)).
2. A model provider and its API key.
3. A display name for the instance (default `default`).
4. An image version (default: the newest release in the CLI's major).
5. The packs to enable (default: all).

It writes `~/.ixora/`, pulls the images, starts the stack, and waits up to 30 seconds for the API to report healthy:

```text
==> ixora is running!
  Stack:   full
  UI:      http://localhost:13000   (run `ixora ui` to open it signed in)
  API:     http://localhost:18000
  MCP:     http://localhost:18000/mcp

==> ixora CLI usage:
  Manage with:     ixora stack ...
  Talk to AgentOS: ixora agents|teams|workflows|traces|sessions|knowledge ...

  Config dir:      /Users/<you>/.ixora

==> Next, add an IBM i connection:
  ixora connections add --host <host> --user <USER>
```

If the API is not healthy within 30 seconds, the installer exits with code `2` and the configuration stays in place. A slow first start often finishes on its own: check with `ixora stack status`, or read `ixora stack logs api-default`. See [`troubleshooting.md`](troubleshooting.md).

What it writes:

```text
~/.ixora/
  .env                        # settings, API keys, the instance's bootstrap sign-in key (mode 0600)
  ixora-systems.yaml          # configured instances
  docker-compose.yml, api.env # generated on every start; do not edit
  secrets/default.vault.key   # the instance's vault key; back it up
  profiles/default.yaml       # only when you enable a subset of packs
  user_tools/                 # custom tool definitions, mounted into the API container
```

The vault key encrypts the IBM i passwords the instance stores. Losing it means adding every connection again.

---

## 3. Check that you are signed in

The installer creates a sign-in key for the instance's `admin` user. Runtime commands exchange it for short-lived access tokens, so a local stack needs no login.

```bash
ixora whoami
```

It shows user `admin`, role `admin`, and no default connection yet. In a terminal, every runtime command also ends with a dim line naming the instance, user, and role, such as `default · admin · admin`. See [`runtime/access.md`](runtime/access.md).

---

## 4. Add an IBM i connection

A connection is an IBM i sign-on stored on the instance: host, user profile, password, JDBC options, and the pinned TLS certificate of the Mapepire server.

```bash
ixora connections add --host acmedev.example.com --user DEVUSER
```

```text
Certificate presented by acmedev.example.com:8076
  Subject      CN=acmedev.example.com
  Issuer       CN=acmedev.example.com (self-signed)
  Expires      2030-01-01T00:00:00Z
  Fingerprint  sha256:3f9c2e1d…
? Trust this certificate for acmedev.example.com? Yes
? Password for DEVUSER on acmedev.example.com: ********
Signed on to ACMEDEV (7.4) as DEVUSER
  Special authorities  *ALLOBJ *JOBCTL
  Group profile        (none)
Added connection devuser@acmedev on default
Default connection: devuser@acmedev
```

- Your first connection becomes your default. Built-in agents, and agents you apply, run on it for your own runs, with no binding.
- By default a connection allows only queries and procedure calls (`access=read call`).
- Other users who run an agent you applied, and schedules, need a binding: `ixora agents bind <agent_id> <connection>`. Only the agent's owner or an admin can bind; for built-in agents, only an admin.

See [`runtime/connections.md`](runtime/connections.md).

---

## 5. Run an agent

```bash
ixora agents list
```

Built-in agent ids end in `--` plus the instance id: `ibmi-agent--default` on the first stack.

```bash
ixora agents run ibmi-agent--default 'What OS version is this IBM i running?'
```

Before the agent runs SQL it wrote, a CL command, or a tool that changes data, the run pauses and exits with code `4`:

```text
[Run Paused -- Tool requires confirmation]

  Tool:  run_cl
  Args:  {"command":"DSPSYSVAL SYSVAL(QOSVRLS)"}
  ID:    toolu_01QFHsHk7wLiCBVcvevg5CDy

To confirm: ixora agents continue 5b3321d3-229f-4901-883a-0303e32c5445 --confirm --stream
To reject:  ixora agents continue 5b3321d3-229f-4901-883a-0303e32c5445 --reject --stream
```

Approve it, and repeat for each pause until the agent answers:

```bash
ixora agents continue 5b3321d3-229f-4901-883a-0303e32c5445 --confirm
```

Add `--stream` to approve or reject inline in a terminal. Then look at what the run did:

```bash
ixora traces list
ixora sessions list
```

Open the web UI signed in as you with `ixora ui`. See [`runtime/agents.md`](runtime/agents.md).

---

## 6. Day-to-day stack commands

```bash
ixora stack status                 # profile, version, and containers
ixora stack stop
ixora stack start                  # uses the saved --profile
ixora stack logs api-default
ixora stack restart api-default
ixora stack upgrade                # pull the newest images and restart
```

See [`stack/lifecycle.md`](stack/lifecycle.md).

---

## 7. More instances

```bash
ixora stack add                                                     # another local stack instance
ixora instances add --id prod --agentos-url https://ixora.example.com   # an AgentOS elsewhere; offers to sign in
ixora instances                                                     # every instance, with USER and a running indicator
```

With two or more instances available, pass `--instance <id>` or set a default with `ixora instances default <id>`. Stored connections and default connections are per instance: add connections on each one. See [`stack/systems.md`](stack/systems.md) and [`runtime/README.md`](runtime/README.md).

---

## 8. Skills for coding agents

The `@ibm/ixora` package includes the `use-ixora` and `build-ibmi-agent` skills. Install them into your coding agent:

```bash
ixora skills install                              # this project; --global for your user directory
ixora skills install --agent claude-code cursor   # specific coding agents
ixora skills update                               # re-sync from the installed @ibm/ixora; --yes updates all
```

See [`skills.md`](skills.md).

---

## Next

- Every install prompt: [`stack/install.md`](stack/install.md)
- Stack profiles (`full`, `headless`): [`stack/profiles.md`](stack/profiles.md)
- Sign-in, users, and service accounts: [`runtime/access.md`](runtime/access.md)
- Build your own agent: [`runtime/agents.md`](runtime/agents.md) and [`runtime/explore.md`](runtime/explore.md)
- Global flags: [`global-options.md`](global-options.md)
