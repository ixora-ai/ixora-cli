# Getting started

Install the CLI, connect it to an Ixora instance, give the instance a model and a database connection, apply an agent, and run it.

The CLI talks to an instance over HTTP. It never starts or stops one. An instance either runs on your machine from a release's compose file (a **local** instance) or somewhere else, such as OpenShift (a **remote** instance). `ixora instances list` shows which is which.

> **Ran the 0.x preview?** Read the [preview-to-v1 cutover guide](https://github.com/ixora-ai/ixora/blob/main/docs/release-notes/v1.md) before you install the 1.x CLI. There is no in-place upgrade.

---

## What you need

- **Node.js 22 or later.** Check: `node --version`.
- **An Ixora instance**, or Docker or Podman to run one locally ([local-instance.md](local-instance.md)).
- **A model provider API key.** Anthropic, OpenAI, Google, or a custom API provider such as DeepSeek. An OpenAI-compatible server may need none.
- **A database and a login for agents to use**, reachable from the instance: an IBM i running the Mapepire server (default port `8076`), or a Postgres, MySQL, or SQLite database. Other [MCP Toolbox for Databases](https://github.com/googleapis/genai-toolbox) source types load but are not verified.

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

## 4. Add a connection

A connection is a database login stored on the instance. It has a type (`ibmi`, `postgres`, `mysql`, `sqlite`, or another Toolbox type), a document that says where the database is and which login to use, and secrets that the instance keeps in its vault. For a Postgres database:

```bash
ixora connections add shop --type postgres --host db.example.com --port 5432 --database shop --user devuser
```

```text
? PASSWORD (connection shop): ********
Added connection shop (postgres, personal).
Give this login only the grants your agents need.
```

For an IBM i, the instance signs on through the system's Mapepire server and pins its TLS certificate:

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
```

- A new connection is personal: it is yours, and only you name it in a manifest. An admin can add an instance connection that every member may name (`--scope instance`).
- A Postgres, MySQL, or SQLite connection added with flags is `read_only` by default. An IBM i connection allows only queries and procedure calls by default (`access=read call`).

See [runtime/connections.md](runtime/connections.md).

---

## 5. Apply and run an agent

An agent is an `ixora/v3` manifest: a Markdown file, `agent.md`, whose YAML front matter names the databases the agent works on and the tools it has on each, and whose body is the agent's instructions. `ixora agents init` writes a starter with one source, `main`:

```bash
ixora agents init agents/order-status --source-type postgres
ixora agents apply agents/order-status --connection main=shop
```

`--connection main=shop` runs the source `main` on your stored connection `shop`, so the starter's inline login is not used. The source runs on that connection for everyone who runs the agent, so `apply` asks before it lends your personal connection (`--yes` confirms without asking). Run it:

```bash
ixora agents run order-status 'Which tables hold orders?'
```

For an IBM i, start from `ixora agents init agents/order-holds --source-type ibmi` and apply it with `--connection main=devuser@acmedev`.

Before an IBM i agent runs SQL it wrote, a CL command, or a tool that changes data, the run pauses and exits with code `4`:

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

Add `--stream` to approve or reject inline in a terminal. Look at what the run did with `ixora traces list` and `ixora sessions list`, or open the web UI signed in as you with `ixora ui`. To build an agent of your own, read the schema with [`ixora explore`](runtime/explore.md) and see [runtime/agents.md](runtime/agents.md).

The instance also serves Ixora Assistant, the team `superagent`, which `ixora chat` opens. Four IBM i agents (`ibmi-agent`, `ibmi-security-agent`, `ibmi-sysadmin-agent`, `ibmi-knowledge-agent`) are example manifests in the `ibmi-agents` folder of the `ixora-ai/ibmi-examples` repository, and you apply one from a clone of it with `ixora agents apply ibmi-agents/ibmi-agent --connection system=<connection>`. The same folder holds the IBM i team, `ibmi-team`, which you apply with `ixora teams apply ibmi-agents/ibmi-team` after the four agents ([The IBM i team](runtime/teams.md#the-ibm-i-team)).

---

## 6. More instances

Register as many instances as you like, local or remote:

```bash
ixora instances add --id lab --agentos-url https://lab.example.com --invite
ixora instances list
```

With two or more, pass `--instance <id>`, or set a default with `ixora instances default <id>`. Connections and agents are per instance: add and apply them on each one. See [runtime/README.md](runtime/README.md).

---

## 7. Skills for coding agents

The package includes the `use-ixora` and `build-ixora-agent` skills. Install them into your coding agent:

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
