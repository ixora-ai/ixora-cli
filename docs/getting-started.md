# Getting started

Install the CLI, connect it to an Ixora instance, give the instance a model and an IBM i connection, and run an agent.

The CLI talks to an instance over HTTP. It never starts or stops one. An instance either runs on your machine from a release's compose file (a **local** instance) or somewhere else, such as OpenShift (a **remote** instance). `ixora instances list` shows which is which.

> **Ran the 0.x preview?** Read the [preview-to-v1 cutover guide](https://github.com/ixora-ai/ixora/blob/main/docs/release-notes/v1.md) before you install the 1.x CLI. There is no in-place upgrade.

---

## What you need

- **Node.js 22 or later.** Check: `node --version`.
- **An Ixora instance**, or Docker or Podman to run one locally ([local-instance.md](local-instance.md)).
- **A model provider API key.** Anthropic, OpenAI, Google, or a custom API provider such as DeepSeek. An OpenAI-compatible server may need none.
- **An IBM i running the Mapepire server** (default port `8076`), reachable from the instance, and a user profile and password for agents to run as.

---

## 1. Install the CLI

Install it globally:

```bash
npm install -g @ibm/ixora
ixora --cli-version
```

The second command prints the CLI version.

---

## 2. Connect to an instance

For a **local** instance, follow [local-instance.md](local-instance.md): download the release, start it with Docker or Podman, and register it with an invite code. Come back here when `ixora instances list` shows it.

For a **remote** instance, ask its admin for an invite code (`ixc_…`) and register it:

```bash
ixora instances add --id prod --agentos-url https://ixora.example.com --invite
```

Paste the code and choose a password. Then confirm who you are:

```bash
ixora whoami
```

It shows your user and role. In a terminal, every command also ends with a dim line naming the instance, user and role. See [runtime/access.md](runtime/access.md).

---

## 3. Choose a model

An admin stores a model provider once per instance. Store your provider's key (the CLI prompts for it, masked):

```bash
ixora models providers add anthropic
```

The CLI tests the key, then stores it in the instance's vault. Make one of its models the default:

```bash
ixora models default anthropic:claude-sonnet-4-6
```

Agents now run on that model. See [runtime/models.md](runtime/models.md).

---

## 4. Add an IBM i connection

A connection is an IBM i sign-on stored on the instance: host, user profile, password, and the pinned TLS certificate of the Mapepire server.

```bash
ixora connections add devuser@acmedev --type ibmi --host acmedev.example.com --user DEVUSER
```

```text
Certificate presented by acmedev.example.com:8076
  Subject      CN=acmedev.example.com
  Issuer       CN=acmedev.example.com (self-signed)
  Fingerprint  sha256:3f9c2e1d…
? Trust this certificate for acmedev.example.com? Yes
? PASSWORD (connection devuser@acmedev): ********
Added connection devuser@acmedev (ibmi, personal).
  System               ACMEDEV (7.4)
  Special authorities  (none)
  Group profile        (none)
Give this login only the grants your agents need.
Default connection: devuser@acmedev
```

- Your first connection becomes your default. Built-in agents, and agents you apply, run on it for your own runs.
- By default a connection allows only queries and procedure calls (`access=read call`).

See [runtime/connections.md](runtime/connections.md).

---

## 5. Run an agent

List the agents:

```bash
ixora agents list
```

Run the built-in IBM i agent:

```bash
ixora agents run ibmi-agent 'What OS version is this IBM i running?'
```

Before the agent runs SQL it wrote, a CL command, or a tool that changes data, the run pauses and exits with code `4`:

```text
[Run Paused -- Tool requires confirmation]

  Tool:  run_cl
  Args:  {"command":"DSPSYSVAL SYSVAL(QOSVRLS)"}

To confirm: ixora agents continue 5b3321d3-229f-4901-883a-0303e32c5445 --confirm --stream
To reject:  ixora agents continue 5b3321d3-229f-4901-883a-0303e32c5445 --reject --stream
```

Approve it, and repeat for each pause until the agent answers:

```bash
ixora agents continue 5b3321d3-229f-4901-883a-0303e32c5445 --confirm
```

Add `--stream` to approve or reject inline in a terminal. Look at what the run did with `ixora traces list` and `ixora sessions list`, or open the web UI signed in as you with `ixora ui`. See [runtime/agents.md](runtime/agents.md).

---

## 6. More instances

Register as many instances as you like, local or remote:

```bash
ixora instances add --id lab --agentos-url https://lab.example.com --invite
ixora instances list
```

With two or more, pass `--instance <id>`, or set a default with `ixora instances default <id>`. Connections and default connections are per instance: add them on each one. See [runtime/README.md](runtime/README.md).

---

## 7. Skills for coding agents

The package includes the `use-ixora` and `build-ibmi-agent` skills. Install them into your coding agent:

```bash
ixora skills install                              # this project; --global for your user directory
ixora skills install --agent claude-code cursor   # specific coding agents
```

See [skills.md](skills.md).

---

## Next steps

- Run and manage a local instance: [local-instance.md](local-instance.md)
- Sign-in, users and service accounts: [runtime/access.md](runtime/access.md)
- Build your own agent: [runtime/agents.md](runtime/agents.md) and [runtime/explore.md](runtime/explore.md)
- Global flags: [global-options.md](global-options.md)
