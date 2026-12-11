# Set up an instance for several people

Preparing one instance for a team or a product: provider keys, people and their roles, their database connections, shared agents, toolkits, and service accounts. Flags: [models.md](../docs/runtime/models.md), [access.md](../docs/runtime/access.md), [roles.md](../docs/runtime/roles.md), [mcp.md](../docs/runtime/mcp.md), [audit.md](../docs/runtime/audit.md), [connections.md](../docs/runtime/connections.md), [secrets.md](../docs/runtime/secrets.md).

Most steps need the admin role; check with `ixora whoami -i <id>`. Do only the steps the request needs. Invite codes and tokens are credentials: have the user run the commands that print them, so the value lands in their terminal and not in your context.

## Provider keys

An admin stores each model provider on the instance. The instance tests the key before it stores it, and agents use it on their next model call, with no restart. The user types each key at the prompt. Knowledge search and learned knowledge need the `openai` provider for embeddings.

```bash
ixora models providers add anthropic -i prod
ixora models providers add openai -i prod
ixora models providers add deepseek -i prod                                             # a custom API provider: agno's, one key
ixora models providers add vllm-lab --base-url https://vllm.lab.example.com/v1 -i prod   # an OpenAI-compatible server
ixora models providers list -i prod -o table
ixora models add vllm-lab:meta-llama/Llama-3.1-8B -i prod                              # a model beyond the defaults
ixora models default vllm-lab:meta-llama/Llama-3.1-8B -i prod                          # the model agents run unless they name another
```

A provider the operator set in the instance environment is listed with source `environment` and changes only there, with a restart. Provider keys cannot be instance secrets.

## People

Every person and every service account holds one role. `member` is the default for invites; `admin` is for people who administer the instance. An admin defines others, and a change to a role applies to its holders on their next request.

```bash
ixora roles list -i prod -o table                   # admin, member and any custom role, with their holders
ixora roles create analyst --scope agents:read --scope agents:run --scope sessions:read -i prod   # ixora roles scopes lists every scope
ixora users invite devuser -i prod                  # the default role (member); --role <role> picks another
ixora users role devuser analyst -i prod            # change a person's role
ixora users list -i prod -o table
```

The invite prints a one-time code (72 hours) and the command devuser runs to register the instance and set a password: `ixora instances add --id prod --agentos-url <url> --invite` (it asks for the code, masked). They can also redeem it on the UI sign-in page.

## Connections and sources

An agent's manifest names its databases as sources, and each source runs on one connection, chosen when the agent is applied. Everyone who runs the agent, and every schedule, Routine and Task, runs on that connection, so its login is the agent's authority. Decide whose login that is:

- **An instance connection for the agent.** For a shared agent, a schedule, or a product, an admin adds a connection with `--scope instance` whose login has only the authority the agent needs, and the agent's manifest names it (or `agents apply --connection <source>=<name>` maps it).
- **A person's own connection, lent.** Applying an agent on your personal connection lends it to everyone who may run the agent. Apply shows it and asks `Lend it?` (`--yes` without a terminal).
- **Each person's own, per run.** A manifest that sets `allow_override: true` lets a person run the agent on a connection of their own for one foreground run (`agents run --connection <source>=<name>`). Background runs, schedules and service accounts use the applied connections.

```bash
ixora connections add ordsvc@acmedev --type ibmi --host db.example.com --user ORDSVC --scope instance -i prod   # an admin; it prompts for the password
ixora connections add sales_ro --type postgres --host db.example.com --port 5432 --database sales --user sales_ro --scope instance -i prod
ixora agents apply ./order-holds --connection system=ordsvc@acmedev -i prod -o json
```

- There is no default connection: an agent runs only on the connections its sources name.
- On an IBM i source, apply prints each authority the user profile lacks against the manifest's `requires`, with the grant that fixes it.
- `ixora agents get <id>` and `ixora agents sources <id>` show each source's connection, scope and owner.
- The four IBM i agents are example manifests in the `ibmi-agents` folder of the `ixora-ai/ibmi-examples` repository; you apply `ibmi-agent`, `ibmi-security-agent` and `ibmi-sysadmin-agent` with `--connection system=<name>` and `ibmi-knowledge-agent` without `--connection`, and then the team `ibmi-team` with `ixora teams apply ibmi-agents/ibmi-team`.

## Toolkits

Toolkits are the external MCP servers agents call ([toolkits.md](../docs/runtime/toolkits.md)). Decide who may add them and whose credentials they carry:

- By default any member may add a personal toolkit, on `https` hosts with public addresses only. It serves only the agents that member applies. A server on a private network needs an admin.
- A toolkit the whole team's agents use belongs at instance scope: an admin adds it with `ixora toolkits add <name> <url> --scope instance`. Its header values belong to the instance, so give it a credential that may serve every agent, such as a read-only service token.
- To stop members adding personal toolkits, set `IXORA_MEMBER_TOOLKITS=false` on the instance and restart it (the operator of a remote instance does this). Instance toolkits stay usable, and members' existing toolkits keep working.
- Every run through a toolkit sends its header values, whoever runs the agent: a personal toolkit's owner's, an instance toolkit's own.
- For Slack, an admin stores the bot token as an instance secret, `ixora secrets set SLACK_TOKEN -i prod`, and the operator restarts the instance. The built-in `slack` toolkit then appears, and every agent that lists it posts as that one bot. Invite the bot to the channels the agents use.

Platform skills work the same way: `ixora agents skills push <dir>` keeps a skill personal, and an admin shares one with `--scope instance`. Skills carry no credentials, so every member can already read a personal skill and use it as `owner/name`; instance scope is for a skill a bare name should reach for everyone. An instance skill with a builtin's name (an `ibmi` tailored to the shop) replaces the builtin for everyone without a personal skill of that name.

## Products, CI and MCP clients

Give each product, client application, job or MCP client its own service account. The account holds a role, so an admin first defines a role with only the scopes it needs. The account runs as `sa:<name>` with its own sessions and traces, on its owner's connections. Within its role it sees and runs every published agent, team and workflow, its owner's and the instance's included, and changes only what it created. The person who mints it must hold the role's scopes, and the account's scopes follow later edits to the role.

```bash
ixora roles scopes -i prod                                    # the scopes a role can hold
ixora roles create orders-portal --scope agents:order-holds:read --scope agents:order-holds:run -i prod   # an admin, once
ixora sa create orders-portal --role orders-portal -i prod
ixora mcp add generic --role mcp-client -i prod               # an MCP client: mints the account, prints the client config (claude-code, bob, langflow, generic)
```

The token prints once; the user stores it in the product's secret store or the client's configuration. Rotate with `ixora sa rotate <name>`, which changes the token. Follow a product's runs as an admin with `ixora traces list --user-id sa:orders-portal`, and its requests with `ixora audit decisions --search sa:orders-portal`. `ixora mcp add` refuses a role that holds the admin scope, and its output carries the token, so have the user run it.

## Who changed what

An admin reads the audit trail: `ixora audit -i prod -o table` lists who changed a role or gave one out, and `ixora audit decisions --since 24h -i prod -o table` what each request was allowed or denied.

## When someone leaves

`ixora users disable <name>` revokes the person's sign-in keys and service accounts, refuses schedules they own, and makes every agent whose source runs on one of their connections refuse to run (`connection_owner_disabled`). It prints this plan and asks before acting, so the user runs it in their terminal. Apply the affected agents on another connection first. `ixora users enable <name>` lets their connections run again but restores no sign-in key.

The person's personal toolkits stop working too: agents that name one run without its tools, and `ixora toolkits test` fails with `toolkit_owner_disabled`. Instance toolkits they added keep working. `ixora toolkits list --all -o table` shows everyone's personal toolkits and their owners. To keep an agent's toolkit, an admin adds the same server at instance scope and applies the agent with it, then removes the old one.

To delete the person and all their data for good, `ixora users remove <name>` removes their keys, service accounts, connections and passwords, personal toolkits, the agents they own, and their sessions, memories, learnings, traces and schedules. Agents whose sources ran on their connections can no longer run until they are applied on another connection. Instance toolkits they added move to the admin who removes them. It previews the removal and asks before acting, so the user runs it in their terminal. It cannot be undone.
