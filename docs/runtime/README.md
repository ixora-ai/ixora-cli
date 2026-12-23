# Runtime commands

Runtime commands talk to the AgentOS server of one instance. Each is a top-level group, such as `ixora agents list`.

---

## Targeting an instance

- When one instance is configured, commands use it.
- When several are, commands use the default set with `ixora instances default <id>`. With no default among them, a command run in a terminal asks which instance to use. Without a terminal, or with `-o json` or `-o compact`, pass `-i, --instance <id>`.
- `--url <url>` targets an endpoint directly. `--key-stdin` (or the `IXORA_KEY` variable, or `--key <key>`) sends a credential for one command: a service-account token (`agno_pat_…`) or a sign-in key (`ixp_…`).

The full resolution order is in [`global-options.md`](../global-options.md).

## Signing in

An instance requires sign-in by default (`IXORA_AUTH=token`). Sign in with `ixora login` and check who you are with `ixora whoami`. Every user and service account holds a role, a named set of scopes: `admin`, `member`, or a role an admin creates with `ixora roles`. Members see only their own sessions, memories, traces, and schedules; admins see everything. See [Access](access.md) and [Roles](roles.md).

---

## Pages

Groups marked *gated* are hidden until you run `ixora features enable <group>`. See [`features.md`](../features.md).

### Run agents

- [`chat`](chat.md): full-screen chat with an agent, team, or workflow (terminal only).
- [`agents`](agents.md): run agents and manage their runs; define agents with `init`, `diff`, and `apply`, and see and call an `ixora/v3` agent's database sources with `sources`, `call` and `prebuilt`; `inspect` their effective settings; `versions`, `rollback`, `set-model`, `set-approval`, `delete`; `skills` and `toolsets`.
- [`teams`](teams.md): define teams of applied agents from a team manifest (`apply`, `diff`, `create`, `delete`), run teams and manage their runs; `set-model` (admin).
- [`acp`](acp.md): serve an agent or team to an Agent Client Protocol client, such as Zed, a JetBrains IDE, or `acpx`.
- [`workflows`](workflows.md): run workflows and manage their runs. *Gated.*

### Connections and access

- [`connections`](connections.md): the stored database connections (IBM i, Postgres, MySQL, SQLite, …) that agents' sources run on.
- [`toolkits`](toolkits.md): the external MCP servers agents call, and the header values they send.
- [`explore`](explore.md): read a database as one of your connections while you build an agent.
- [Access](access.md): `login`, `logout`, `whoami`, `ui`; `users` (admin); `service-accounts` (`sa`).
- [`control-plane`](control-plane.md): connect os.agno.com so people signed in there use the instance as their own Ixora user (admin).
- [`roles`](roles.md): the named scope sets users and service accounts hold; `create`, `edit`, `delete`, and `reset` are admin-only.
- [`mcp`](mcp.md): `mcp add` connects an MCP client with a role-bound service account; `mcp tools` publishes agents and teams as named tools for MCP clients.
- [`audit`](audit.md): role and assignment changes, and what each request was allowed or denied (admin).
- [`secrets`](secrets.md): instance secrets such as integration API keys (admin; applied at restart). Model provider keys go to `models providers`.
- [`interfaces`](interfaces.md): Slack bots, one for each agent or team (admin; applied at restart).

### Observe

- [`status`](status.md): who you are, what you can run and as whom, and what needs attention.
- [`health`](health.md): ping `/health`; exits non-zero when unhealthy.
- [`traces`](traces.md): list, get, search, and browse run traces.
- [`metrics`](metrics.md): aggregated daily metrics.

### State and data

- [`sessions`](sessions.md): conversation sessions and their runs.
- [`memories`](memories.md): long-term memories.
- [`learnings`](learnings.md): the learning stores agents write to.
- [`knowledge`](knowledge.md): upload and search knowledge base content.
- [`filesystems`](filesystems.md): browse the files agents keep across runs; make a shared store private or public.

### Governance and scheduling

- [`approvals`](approvals.md): resolve approval requests. *Gated.*
- [`evals`](evals.md): run and review evals. *Gated.*
- [`schedules`](schedules.md): run agents, teams, and workflows on a cron schedule. *Gated.*
- [`company`](company.md): Company OS: the company details, Goals, their Sources and Routines, Projects and Tasks, what waits on a person, and setup from a file.

### Platform

- [`components`](components.md): agents, teams, and workflows stored as data; archive and restore.
- [`models`](models.md): the model catalog, and the model providers its models run on (`add`, `remove` and `providers`: admin; applied with no restart).
- [`databases`](databases.md): re-run schema migrations.
- [`registries`](registries.md): registry items.
- [`docs`](docs.md): the server's raw HTTP API from `/openapi.json`.

---

## Conventions

- **Output.** A table in a terminal, fitted to its width; `-o wide` shows every column in full. JSON when stdout is not a terminal. `--json [fields]` and `-o json|table|wide|compact` choose explicitly. See [`output-formats.md`](../output-formats.md).
- **Omitted arguments.** Commands mark an argument `[x]` when a terminal can supply it. In a terminal with table output, omit it: something that exists on the instance (a connection, user, role, service account, agent, team, model, provider, secret, or toolkit, and the ID of every `get` command) is chosen from a list, and a new value is typed. A list of sessions, traces, or other paged records shows the first 50 and says so (`Trace (50 of 53)`); pass the ID for an older one. A removal chosen from the list asks to confirm (default no); a removal by name does not. An empty list names the command that creates the first item. Without a terminal, or with `-o json` or `-o compact`, the argument is required and the command exits `1` with `Error: Give <argument>, or run in a terminal to be asked`. Prompts write to stderr, so stdin and stderr must both be a terminal. Each page lists what its commands ask for.
- **Identity line.** Under table output in a terminal, a dim `<instance> · <user> · <role>` line prints on stderr. Set `IXORA_NO_IDENTITY=1` to hide it.
- **Paging.** Most list commands take `--limit <n>` (default `20`) and `--page <n>` (default `1`); some also take `--sort-by` and `--sort-order`. The `connections`, `toolkits`, `users`, `roles`, `service-accounts`, `secrets`, and `interfaces` lists are not paged. `audit` pages. Each page lists its flags.
- **Runs.** `run` takes `--stream`, `--background`, and `--session-id <id>`. Reconnect a dropped stream with the group's `resume`.
