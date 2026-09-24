# `ixora toolkits`

A toolkit is an external MCP server stored on the instance: a URL, a transport, tool filters, and the names of the HTTP headers (API keys, tokens) sent with every request. Manifest agents name toolkits under `tools.toolkits`. Every call an agent makes through a toolkit sends data to the toolkit's host, outside the instance.

Two manifest keys give an agent tools. They are different things:

| Manifest key | What it names | Where calls run |
|---|---|---|
| `tools.toolsets` | Curated IBM i SQL bundles that ship with the platform (`ixora agents toolsets list`) | On the IBM i, as the connection bound to the agent's profile slot |
| `tools.toolkits` | External MCP servers stored on the instance (`ixora toolkits list`) | On the toolkit's host, outside the instance |

```bash
ixora toolkits add <name> <url> [--transport streamable-http|sse] [--include <tool>]... [--exclude <tool>]... [--confirm <tool>]... [--prefix <p>] [--call-timeout <s>] [--shared] [--header <Name>... | --header-stdin] [--dry-run]
ixora toolkits list
ixora toolkits get <name>
ixora toolkits update <name> [--server-url <url>] [--transport …] [--include <tool>... | --all-tools] [--exclude <tool>]... [--confirm <tool>]... [--prefix <p>] [--call-timeout <s>] [--shared | --no-shared] [--header <Name>... | --header-stdin] [--remove-header <Name>]... [--dry-run]
ixora toolkits remove <name>...
ixora toolkits test <name>
```

The server URL is the second argument of `add` and `--server-url` on `update`. The per-call timeout is `--call-timeout`. `--url` and `--timeout` are [global options](../global-options.md): they pick the instance and set the request timeout.

---

## Who can do what

- **Anyone signed in** can add a toolkit, and owns it. A service account adds toolkits for its owner, so the owner is that person.
- **Everyone signed in** sees every toolkit: its owner, URL, filters, and header names. No command and no API route returns a header value.
- **The owner or an admin** can update or remove a toolkit. Anyone else gets `403 not_toolkit_owner`.
- **Only an admin** can share a toolkit (`--shared`). A shared toolkit can be used by every agent.
- **An agent** can use a toolkit that the person who applied it owns, a shared toolkit, or, when an admin applied it, any toolkit. `apply` checks this, and the instance checks it again each time it loads the agent.
- Toolkit names are unique on the instance. `add` with a taken name fails with `409 toolkit_name_taken`, which names the owner. `web` is a built-in toolkit, and its name is reserved.

An admin can stop members from adding toolkits. Set `IXORA_MEMBER_TOOLKITS=false` in the instance's environment and restart the instance. On a local stack, run `ixora stack config set IXORA_MEMBER_TOOLKITS false`, then `ixora stack restart`. On a remote instance, the operator sets the variable. From then on only admins can add toolkits, and members get `403 member_toolkits_disabled`. Toolkits that members already added keep working. The default is `true`.

## Whose credentials a run uses

**Every run sends the toolkit owner's header values, whoever runs the agent.** Anyone signed in can run any agent, so:

- If you put your own toolkit in an agent, everyone who runs that agent calls the server with your header values. The agent's schedules do too.
- If a toolkit is shared, every agent that names it uses its owner's header values.
- If an admin puts a member's toolkit in an agent, that agent uses the member's header values too.

Connection bindings work the same way: the credential stays its owner's, and the agent uses it. Give a toolkit a credential that allows only what the agent needs, such as a read-only token. Share a toolkit only if everyone on the instance may use its credential. The instance audits each time it reads a header value, with the caller and the agent.

When an admin disables the owner (`ixora users disable`), the toolkit stops working, as a binding on the owner's connection does:

- The instance never reads its header values.
- Agents that name it run without its tools. The instance logs a warning.
- `test` fails with `409 toolkit_owner_disabled`.

The toolkit and its header values stay, and it works again if the owner is enabled. To replace it, add the server again as a toolkit you own under another name, apply the agents with the new name, then remove the old toolkit (an admin can).

Header values:

- Come from a masked prompt (`--header <Name>`) or from stdin (`--header-stdin`), never from the command line. The instance stores them encrypted in its vault.
- Are tied to the toolkit and its URL. A new URL needs every value again.
- Are deleted with the toolkit.

Put credentials in headers, never in the URL. Everyone on the instance can read a toolkit's URL.

The instance refuses header names that the MCP client sets itself: `Host`, `Content-Length`, `Content-Type`, `Connection`, `Transfer-Encoding`, `Mcp-Session-Id`, and `Mcp-Protocol-Version`.

## Which URLs a toolkit can use

The instance checks the URL when you add a toolkit, when you change its URL, when you test it, and each time a run connects.

- **Every toolkit:** `http` or `https`, with a host, and no user name, password, or `#fragment` in the URL.
- **A toolkit owned by a member:** `https` only. Every address the host resolves to must be public. The instance refuses:
  - loopback, private networks (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`), link-local (`169.254.0.0/16`, including the cloud metadata address `169.254.169.254`, and `fe80::/10`), carrier-grade NAT (`100.64.0.0/10`), and unspecified, multicast, and reserved addresses;
  - an IPv6 address that carries one of those IPv4 addresses (IPv4-mapped, IPv4-compatible, NAT64, 6to4, or Teredo);
  - a host that does not resolve;
  - the stack's own service names, such as `localhost` and `agentos-db`.
- **A toolkit owned by an admin:** any `http` or `https` URL, private addresses included.

The rule depends on the owner's role, not the caller's. An admin cannot point a member's toolkit at a private address. If the admin who owns a toolkit on a private address is demoted, the toolkit stops connecting.

A refused URL fails with `400 toolkit_url_refused` and the reason, for example `https is required` or `mcp.acmedev.example.com resolves to a private address`.

Limits of the check: DNS can return a different address between the check and the connection. The MCP client follows a redirect only within the same origin, so a redirect cannot send a call to another host.

## Stdio MCP servers

The instance does not run stdio MCP servers, because that would mean starting a process on the API server. Instead, run the stdio server as a sidecar that serves MCP over HTTP, for example behind a stdio-to-HTTP MCP proxy in its own container, and add the sidecar's URL. Only an admin can add a sidecar on a private address, such as one on the stack's own network.

## The built-in `web` toolkit

`web` is built in. `list` shows it first, with the owner `builtin`. Every manifest can name it, and it takes no options. It gives the agent one tool, `query_web`, which searches the web through `search.parallel.ai` and answers with citations. It works without a key. The instance uses `PARALLEL_API_KEY` when it is set (see [`secrets`](secrets.md)). `web` cannot be updated or removed (`409 toolkit_builtin`). `test web` lists `query_web` without connecting to anything.

---

## `add <name> <url>`

```bash
ixora toolkits add github https://api.githubcopilot.com/mcp/ --header Authorization \
  --include search_issues --include get_issue --include create_issue --confirm create_issue
```

```text
? Value for header Authorization on toolkit github: ********
Added toolkit github on prod
Test it: ixora toolkits test github
```

| Flag | Default | Purpose |
|---|---|---|
| `<name>` | required | A lower-case letter, then up to 31 lower-case letters, digits, or `_` |
| `<url>` | required | The MCP server's URL. See [Which URLs a toolkit can use](#which-urls-a-toolkit-can-use) |
| `--transport` | `streamable-http` | `streamable-http` or `sse` |
| `--include <tool>` | all tools | Offer only these tools (repeatable) |
| `--exclude <tool>` | none | Never offer these tools (repeatable) |
| `--confirm <tool>` | none | Pause the run for approval before these tools (repeatable) |
| `--prefix <p>` | the toolkit name | Agents see each tool as `<prefix>_<tool>`. `''` means no prefix. Up to 32 letters, digits, `_`, or `-` |
| `--call-timeout <s>` | `30` | Timeout for each call to the server, 1 to 300 seconds |
| `--shared` | off | Let every agent use it, with your header values (admin only) |
| `--header <Name>` | none | A header sent with every request. The CLI prompts for its value, masked (repeatable) |
| `--header-stdin` | off | Read header values from stdin, one `Name: value` per line. Cannot be combined with `--header` |
| `--dry-run` | off | Print the request as JSON, with header names only, and store nothing |

`--header` takes a header name, not a value. `--header 'Authorization: Bearer …'` is refused, and the error does not repeat what you typed.

Without a terminal, `--header` cannot prompt. Pipe the values instead:

```bash
printf 'Authorization: Bearer %s\n' "$GITHUB_TOKEN" | ixora toolkits add github https://api.githubcopilot.com/mcp/ --header-stdin
```

A tool listed under `--confirm` pauses the run, as some built-in IBM i tools do. You approve or reject it with `ixora agents continue` or in `ixora chat`. See [When the agent pauses for approval](agents.md#when-the-agent-pauses-for-approval).

`-o json` prints the toolkit as the instance stored it.

---

## `list`

```text
NAME    OWNER    URL                                 TRANSPORT        SHARED  HEADERS
web     builtin  https://search.parallel.ai/mcp      streamable-http  yes     -
github  devuser  https://api.githubcopilot.com/mcp/  streamable-http  no      Authorization
```

`web` comes first, then the others by name. The list is not paged. JSON output is `{data: [...]}`, with each toolkit as the instance serves it.

---

## `get <name>`

```text
Name:       github
Owner:      devuser
URL:        https://api.githubcopilot.com/mcp/
Transport:  streamable-http
Include:    search_issues, get_issue, create_issue
Exclude:    (none)
Confirm:    create_issue
Prefix:     github
Timeout:    30s
Shared:     no
Headers:    Authorization
Agents:     triage-bot
```

`Include` is `(all)` when the toolkit offers every tool. `Agents` lists the agents whose current version uses the toolkit. `-o json` prints the toolkit as served, with `agents`.

---

## `update <name>`

```bash
ixora toolkits update github --header Authorization             # replace the value (prompted)
ixora toolkits update github --include search_issues --include get_issue
ixora toolkits update github --shared                           # admin only
ixora toolkits update github --server-url https://mcp.acmedev.example.com/mcp
```

```text
Success: Updated toolkit github on prod
```

- `update` changes only what you pass.
- The change reaches every agent that uses the toolkit from its next run. It does not create agent versions, and it does not make bindings lapse.
- `--include`, `--exclude`, and `--confirm` replace their lists. `--all-tools` clears the include list, so the toolkit offers every tool again. You cannot pass it together with `--include`.
- `--header` sets or replaces one value (prompted). `--remove-header` stops sending a header and deletes its value.
- `--shared` needs an admin. The owner or an admin can pass `--no-shared`.
- Header values are tied to the URL. With `--server-url` on a toolkit that has headers, the CLI prompts for every stored header that you do not pass or remove. With `--header-stdin`, pipe a value for every one of them. Otherwise the instance refuses with `400 toolkit_headers_required` and names the missing headers.
- With no flags, `update` exits `1` with `Nothing to update`.
- `--dry-run` checks that the toolkit exists and prints the request, with header names only.

---

## `remove <name>...`

```text
Success: Removed toolkit github on prod
```

- Removes each toolkit and its stored header values.
- A toolkit that an agent's current version uses is not removed. The error names the agents. Apply those agents without the toolkit, or delete them, first.
- `remove` continues past a failure and exits `1` if any name failed.
- `-o json` prints `{"removed": [...], "failed": [{"name", "error"}]}`.

---

## `test <name>`

Connects to the MCP server as a run would, with the owner's header values, and lists the tools agents get after the toolkit's filters:

```text
github (api.githubcopilot.com): 3 tools
TOOL                  CONFIRM  DESCRIPTION
github_search_issues           Search issues.
github_get_issue               Get an issue.
github_create_issue   yes      Create an issue.
```

- `TOOL` is the name agents call, with the prefix.
- A warning follows for each name in the toolkit's include, exclude, or confirm list that the server does not offer. Fix the list with `update`:

  ```text
  Warning: github's include list names 'close_issue', which the server does not offer; agents run without this toolkit until you fix it (ixora toolkits update github).
  Warning: github's confirm list names 'delete_issue', which the server does not offer; agents still get the toolkit, and this entry has no effect (ixora toolkits update github).
  ```

  An unknown name in the include or exclude list means every run goes on without the toolkit. An unknown name in the confirm list has no effect.
- You can test a toolkit you own, a shared one, or, as an admin, any toolkit. A disabled owner's toolkit fails with `409 toolkit_owner_disabled`.
- An unreachable server fails with `400 toolkit_unreachable`. The message names the host and the error type, and the command exits `1`. The instance connects once and reads the header values once.
- `-o json` prints `{name, host, tools: [{name, agent_name, description, confirm}], missing}`.

---

## In a manifest

```yaml
tools:
  toolsets: [daily_health]      # IBM i SQL, run as the agent's connection
  toolkits:
    - web                       # built in, takes no options
    - name: github              # `- github` alone gives the agent all of the toolkit's tools
      include_tools: [search_issues, get_issue]
```

An entry is a toolkit name or `{name, include_tools, exclude_tools, confirm}`. The options can only narrow the stored toolkit:

- `include_tools` must be tools the toolkit offers. The agent gets the tools on both lists.
- `exclude_tools` and `confirm` add to the toolkit's own lists.
- No entry changes the URL or the header values.

`apply` and `diff` refuse, with exit `1`: an unknown toolkit, a toolkit listed twice, options on `web`, a toolkit you may not use (`toolkits: 'github' belongs to alice and is not shared`), and an `include_tools` name the toolkit does not offer.

The report of `agents diff` and `agents apply` prints one line for each toolkit the agent calls, after the changes. It prints them on every apply and diff, even when nothing changed:

```text
  toolkit    github (devuser) sends data to api.githubcopilot.com, outside this instance
  toolkit    web (built-in) sends data to search.parallel.ai, outside this instance
```

Adding or removing a toolkit, or changing its lists in the manifest, is a `surface` change: the agent can now send what it reads on the IBM i somewhere else. When anyone but a bound connection's owner makes that change, the slots bound to that connection read as unbound until its owner binds them again. See [When a binding lapses](agents.md#bind-agent_id-slotconnection).

## At run time

- The toolkit connects when a run starts and closes when the run ends. Listing or getting agents never connects.
- Before connecting, the instance checks the URL again and reads the owner's header values once for the run.
- The run goes on without the toolkit, and the instance logs a warning, when the URL check fails, the owner's header values cannot be read, the server cannot be reached, or the include or exclude list names a tool the server does not offer.
- A toolkit that was removed, whose owner is disabled, or that the applier can no longer use (it was unshared, or the applier stopped being an admin), is left out of the agent. The agent still runs.

---

## Errors

| Error id | Status | Meaning |
|---|---|---|
| `invalid_toolkit` | 422 | A name, transport, tool list, prefix, timeout, or header is not acceptable |
| `toolkit_url_refused` | 400 | The URL breaks the [URL rule](#which-urls-a-toolkit-can-use). The message gives the reason |
| `toolkit_headers_required` | 400 | A new URL needs every header value again. The message names the missing headers |
| `toolkit_not_found` | 404 | No toolkit has that name |
| `not_toolkit_owner` | 403 | Only the owner or an admin can change or remove it. For `test`: the toolkit is not yours and not shared |
| `admin_required` | 403 | Only an admin can share a toolkit |
| `member_toolkits_disabled` | 403 | Only admins add toolkits on this instance (`IXORA_MEMBER_TOOLKITS` is off) |
| `toolkit_name_taken` | 409 | Another toolkit has that name. The message names its owner |
| `toolkit_name_reserved` | 409 | `web` is the built-in toolkit's name |
| `toolkit_builtin` | 409 | `web` cannot be changed or removed |
| `toolkit_in_use` | 409 | An agent's current version uses the toolkit. The message names the agents |
| `credential_unreadable` | 409 | A stored header value no longer decrypts. Set it again with `update --header` |
| `toolkit_owner_disabled` | 409 | `test`: the toolkit's owner is disabled, so the toolkit does not run |
| `toolkit_unreachable` | 400 | `test` could not connect to the server or list its tools |
| `vault_unavailable` | 503 | The instance has no usable vault key file |
