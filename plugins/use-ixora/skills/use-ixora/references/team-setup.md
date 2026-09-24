# Set up an instance for several people

Preparing one instance for a team or a product: provider keys, people, their IBM i connections, shared agents, toolkits, and service accounts. Flags: [access.md](../docs/runtime/access.md), [connections.md](../docs/runtime/connections.md), [secrets.md](../docs/runtime/secrets.md).

Most steps need the admin role; check with `ixora whoami -i <id>`. Do only the steps the request needs. Invite codes and tokens are credentials: have the user run the commands that print them, so the value lands in their terminal and not in your context.

## Provider keys

A remote instance gets its model provider key, and `OPENAI_API_KEY` for embeddings, as instance secrets. The user types each value at the prompt; the instance's operator then restarts it:

```bash
ixora secrets set ANTHROPIC_API_KEY -i prod
ixora secrets list -i prod
```

## People

```bash
ixora users invite alice -i prod                    # member; --role admin only for people who administer
ixora users list -i prod -o table
```

The invite prints a one-time code (72 hours) and the command alice runs to register the instance and set her password: `ixora instances add --id prod --agentos-url <url> --invite <code>`. She can also redeem it on the UI sign-in page.

## Connections and bindings

Decide whose IBM i authority each agent should act with:

- **The person's own.** Each person adds their own connection; it becomes their default connection, and built-in agents run on it when they use them. Authority follows the person, and no binding is needed. This is the usual choice for built-in agents.
- **A user profile for the agent.** For a shared custom agent, a schedule, or a product, the agent's owner binds each agent profile to a connection whose user profile has only the authority the agent needs. Everyone who runs the agent then acts as that user profile. A custom agent that others run always needs this: a default connection runs only its owner's own agents and the built-in agents.

```bash
ixora connections add -i prod --host acmedev.example.com --user ORDSVC --name ordsvc@acmedev   # the owner types the password
ixora agents bind order-holds ordsvc@acmedev -i prod -o table
```

- A binding lets others run on your connection, so the binder must own the connection, and own the agent or be an admin.
- `bind` prints each authority the bound user profile lacks, with the grant that fixes it.
- A binding holds for the tools and statements the agent had when it was bound. When someone else applies or rolls back to a version that changes them, the agent profile reads as unbound until the connection's owner binds it again.
- Precisely, a default connection runs an agent's unbound agent profiles when the agent is built in or when the connection's owner applied the version that runs. When an admin applies a new version of alice's agent, alice's default connection stops running it until the agent is bound; alice re-applying the same definition is `unchanged` and does not restore it.

## Toolkits

Toolkits are the external MCP servers agents call ([toolkits.md](../docs/runtime/toolkits.md)). Decide who may add them and whose credentials they carry:

- By default any member may add a toolkit, on `https` hosts with public addresses only. A server on a private network needs an admin to add it.
- To let only admins add toolkits, set `IXORA_MEMBER_TOOLKITS=false` on the instance and restart it (the operator of a remote instance does this). Members' existing toolkits keep working.
- Every run through a toolkit sends its owner's header values, whoever runs the agent. Share a toolkit (`ixora toolkits update <name> --shared`, admin only) only when its credential may serve every agent on the instance.

## Products and CI

Give each product, client application or job its own service account with only the scopes it needs. It runs as `sa:<name>` with its own sessions and traces, on its owner's connections.

```bash
ixora sa scopes -i prod                                       # what you can grant
ixora sa create orders-portal --scope agents:order-holds:run -i prod
```

The token prints once; the user stores it in the product's secret store. Rotate with `ixora sa rotate <name>`, which changes the token. Follow a product's runs as an admin with `ixora traces list --user-id sa:orders-portal`.

## When someone leaves

`ixora users disable <name>` revokes the person's sign-in keys and service accounts, refuses schedules they own, and makes bindings on their connections refuse at the next tool call. It prints this plan and asks before acting, so the user runs it in their terminal. Rebind the affected agents to another connection first.

The person's toolkits stop working too: agents that name one run without its tools, and `ixora toolkits test` fails with `toolkit_owner_disabled`. `ixora toolkits list -o table` shows each owner. To keep an agent's toolkit, someone adds the same server as their own toolkit under another name, applies the agent with it, and then removes the old one (an admin can).
