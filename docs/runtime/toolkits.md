# `ixora toolkits`

A toolkit is an external MCP server stored on the instance: a URL, a transport, tool filters, and the names of the HTTP headers (API keys, tokens) sent with every request. Manifest agents name toolkits under `tools.toolkits`. Every call an agent makes through a toolkit sends data to the toolkit's host, outside the instance.

Two manifest keys give an agent tools. They are different things:

| Manifest key | What it names | Where calls run |
|---|---|---|
| `tools.toolsets` | Curated IBM i SQL bundles that ship with the platform (`ixora agents toolsets list`) | On the IBM i, as the connection bound to the agent's profile slot |
| `tools.toolkits` | External MCP servers stored on the instance (`ixora toolkits list`) | On the toolkit's host, outside the instance |

```bash
ixora toolkits add [name] [url] [--scope personal|instance] [--transport streamable-http|sse] [--include <tool>]... [--exclude <tool>]... [--confirm <tool>]... [--prefix <p>] [--call-timeout <s>] [--header <Name>... | --header-stdin] [--dry-run]
ixora toolkits list [--scope <scope>] [--all]
ixora toolkits get [name] [--scope <scope>] [--owner <user>]
ixora toolkits update [name] [--scope <scope>] [--owner <user>] [--server-url <url>] [--transport …] [--include <tool>... | --all-tools] [--exclude <tool>]... [--confirm <tool>]... [--prefix <p>] [--call-timeout <s>] [--header <Name>... | --header-stdin] [--remove-header <Name>]... [--dry-run]
ixora toolkits remove [name...] [--scope <scope>] [--owner <user>]
ixora toolkits test [name] [--scope <scope>] [--owner <user>]
```

An argument in `[…]` can be omitted in a terminal with table output:

- `add` prompts for the name and the URL, then for each `--header` value.
- `update` and `remove` list the toolkits you can change: your personal ones, and the instance's if you are an admin. `--scope` and `--owner` narrow the list. `remove` then asks to confirm (default no); a no prints `Nothing changed.` and exits `0`.
- `update` with no flags either then asks what to change:
  - **Server URL**: type the new URL. The CLI then prompts for every stored header value, as `--server-url` does.
  - **Tool filters**: type the tools to offer, never to offer, and to pause for approval, separated by commas. Each list defaults to the current one: Enter keeps it, Backspace clears it. A blank list of tools to offer means every tool. Only the lists you change are sent; if none changed, the CLI prints `Nothing changed.` and exits `0`.
  - **Headers**: type the header names to set or replace (the CLI then prompts for each value, masked) and the stored ones to stop sending.
- `test` lists every toolkit you can use, the built-in ones included.
- The chosen toolkit is addressed by its scope, so a personal and an instance toolkit with the same name stay apart. With none to list, the CLI says to add one with `ixora toolkits add`.

Without a terminal, or with `-o json` or `-o compact`, the arguments are required and the command fails before any request, for example `Error: Give a toolkit name, or run in a terminal to be asked (ixora toolkits list)`.

The server URL is the second argument of `add` and `--server-url` on `update`. The per-call timeout is `--call-timeout`. `--url` and `--timeout` are [global options](../global-options.md): they pick the instance and set the request timeout.

---

## Who can do what

Each toolkit lives in a [scope](agents.md#scopes): `personal`, `instance`, or `builtin` (`web`, and `slack` when the instance has a Slack token).

| | Personal | Instance |
|---|---|---|
| Add | Anyone signed in (the default scope of `add`) | Admins (`add --scope instance`) |
| Read, URL included | Its owner and admins | Everyone |
| Update | Its owner | Admins |
| Remove | Its owner or an admin | Admins |
| Agents that can use it | Agents its owner applied | Every agent |
| Header values sent | The owner's | The instance's |

- A bare name resolves for you: your personal toolkit, then the instance's, then the built-in one. `--scope` picks one. An admin reaches another person's personal toolkit with `--owner <user>`, and `list --all` shows everyone's.
- A member who adds, updates, or removes an instance toolkit, or passes `--owner` or `--all`, gets `403 admin_required`. An admin who updates or tests another person's personal toolkit gets `403 not_toolkit_owner`.
- Another person's personal toolkit is `404 toolkit_not_found` to a member: its existence does not leak.
- Names are unique within a scope. `add` with a name the scope already holds fails with `409 toolkit_name_taken`.
- A service account adds personal toolkits for the person who owns it.
- No command and no API route returns a header value.

An admin can stop members from adding personal toolkits. Set `IXORA_MEMBER_TOOLKITS=false` in the instance's environment and restart the instance. On a local instance, set it in the `.env` next to its `compose.yaml`, then run `docker compose up -d api` (or `podman compose up -d api`). On a remote instance, the operator sets the variable. From then on members get `403 member_toolkits_disabled` from `add`. Instance toolkits stay usable, and toolkits that members already added keep working. The default is `true`.

## Whose credentials a run uses

Anyone signed in can run any agent, so the header values a toolkit sends reach every run of every agent that uses it, schedules included:

- **Personal toolkit:** every run sends its owner's header values. If you put your toolkit in an agent you applied, everyone who runs that agent calls the server with your header values.
- **Instance toolkit:** every run sends the header values stored with it, which belong to the instance. Disabling the admin who added it does not stop it; `added_by` records who did.

Connection bindings work the same way: the credential stays its owner's, and the agent uses it. Give a toolkit a credential that allows only what its agents need, such as a read-only token. Add a toolkit at instance scope only if every agent on the instance may use its credential. The instance audits each time it reads a header value, with the caller and the agent.

When an admin disables the owner of a personal toolkit (`ixora users disable`), the toolkit stops working, as a binding on the owner's connection does:

- The instance never reads its header values.
- Agents that name it run without its tools. The instance logs a warning.
- `test` fails with `409 toolkit_owner_disabled`.

The toolkit and its header values stay, and it works again if the owner is enabled. To replace it, add the server again (as your own personal toolkit or, as an admin, at instance scope) and apply the agents again.

Header values:

- Come from a masked prompt (`--header <Name>`) or from stdin (`--header-stdin`), never from the command line. The instance stores them encrypted in its vault.
- Are tied to the toolkit and its URL. A new URL needs every value again.
- Are deleted with the toolkit.
- Are limited: at most 20 headers per toolkit, and each value at most 8,192 characters with no control character other than a tab. A person also keeps at most 50 personal toolkits. Each limit is a `422 invalid_toolkit` that names it.
- Count toward the 256 stored secrets one person may keep, with their connection passwords. Past that, a new value is refused with `409 credential_unreadable`, and the message names the limit.

Put credentials in headers, never in the URL. Everyone on the instance can read an instance toolkit's URL; a personal toolkit's owner and the admins can read its URL.

The instance refuses header names that the MCP client sets itself: `Host`, `Content-Length`, `Content-Type`, `Connection`, `Transfer-Encoding`, `Mcp-Session-Id`, and `Mcp-Protocol-Version`.

## Which URLs a toolkit can use

The instance checks the URL when you add a toolkit, when you change its URL, when you test it, and each time a run connects.

- **Every toolkit:** `http` or `https`, with a host, and no user name, password, or `#fragment` in the URL.
- **A member's personal toolkit:** `https` only. Every address the host resolves to must be public. The instance refuses:
  - loopback, private networks (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`, site-local `fec0::/10`), link-local (`169.254.0.0/16`, including the cloud metadata address `169.254.169.254`, and `fe80::/10`), carrier-grade NAT (`100.64.0.0/10`), and unspecified, multicast, and reserved addresses;
  - an IPv6 address that carries one of those IPv4 addresses (IPv4-mapped, IPv4-translated, IPv4-compatible, NAT64, 6to4, or Teredo), and every local-use NAT64 address (`64:ff9b:1::/48`);
  - a host that does not resolve;
  - the instance's own service names, such as `localhost` and `db`.
- **An admin's personal toolkit, or an instance toolkit:** any `http` or `https` URL, private addresses included.

For a personal toolkit the rule depends on the owner's role. On `add`, `update`, and `test` it depends on the caller's credential too: an admin's service account with the member role gets a member's rule, even on its owner's toolkit. An admin cannot point a member's toolkit at a private address. If the admin who owns a personal toolkit on a private address is demoted, the toolkit stops connecting.

A refused URL fails with `400 toolkit_url_refused` and the reason, for example `https is required` or `mcp.acmedev.example.com resolves to a private address`.

Limits of the check: DNS can return a different address between the check and the connection. The MCP client follows a redirect only within the same origin, so a redirect cannot send a call to another host.

## Stdio MCP servers

The instance does not run stdio MCP servers, because that would mean starting a process on the API server. Instead, run the stdio server as a sidecar that serves MCP over HTTP, for example behind a stdio-to-HTTP MCP proxy in its own container, and add the sidecar's URL. Only an admin can add a sidecar on a private address, such as one on the instance's own network.

## The built-in `web` toolkit

`web` is built in. `list` shows it with the scope `builtin`. Every manifest can name it, and it takes no options. It gives the agent one tool, `query_web`, which searches the web through `search.parallel.ai` and answers with citations. It works without a key. The instance uses `PARALLEL_API_KEY` when it is set (see [`secrets`](secrets.md)). `web` cannot be updated or removed (`409 toolkit_builtin`). `test web` lists `query_web` without connecting to anything.

## The built-in `slack` toolkit

`slack` is built in when the instance has a Slack bot token. An admin stores the token, then restarts the instance (`docker compose restart api`, or `podman compose restart api`, on a local instance):

```bash
ixora secrets set SLACK_TOKEN     # prompts for the xoxb-… token
```

- **One credential for the instance.** Every agent that names `slack` reads and posts as the instance's Slack bot, whoever applied or runs the agent. The bot reads and posts only where Slack lets it: invite it to the channels your agents use.
- Its tools: `send_message`, `send_message_thread`, `list_channels`, `get_channel_history`, `upload_file`, `download_file`. A manifest entry narrows them with `include_tools`, `exclude_tools`, and `confirm`. `apply` refuses a name `slack` does not offer.
- Name the channel in the agent's instructions, for example `Post the summary to #ops`. The tools take a channel name like `#ops` or an ID; `list_channels` finds IDs.
- Without the token, `list` does not show `slack`, `get slack` and `test slack` fail with `409 toolkit_not_configured`, and `apply` refuses a manifest that names it. Each message names the fix.
- `test slack` lists its tools without calling Slack. `slack` cannot be updated or removed (`409 toolkit_builtin`).

---

## `add [name] [url]`

```bash
ixora toolkits add github https://api.githubcopilot.com/mcp/ --header Authorization \
  --include search_issues --include get_issue --include create_issue --confirm create_issue
```

```text
? Value for header Authorization on toolkit github: ********
Added toolkit github (personal) on prod
Test it: ixora toolkits test github
```

An admin adds a toolkit every agent can use with `--scope instance`. Its `Test it:` line carries `--scope instance`.

| Flag | Default | Purpose |
|---|---|---|
| `name` | prompted in a terminal | A lower-case letter, then up to 31 lower-case letters, digits, or `_` |
| `url` | prompted in a terminal | The MCP server's URL. See [Which URLs a toolkit can use](#which-urls-a-toolkit-can-use) |
| `--scope` | `personal` | `personal` (yours) or `instance` (every agent's; admin only) |
| `--transport` | `streamable-http` | `streamable-http` or `sse` |
| `--include <tool>` | all tools | Offer only these tools (repeatable) |
| `--exclude <tool>` | none | Never offer these tools (repeatable) |
| `--confirm <tool>` | none | Pause the run for approval before these tools (repeatable) |
| `--prefix <p>` | the toolkit name | Agents see each tool as `<prefix>_<tool>`. `''` means no prefix. Up to 32 letters, digits, `_`, or `-` |
| `--call-timeout <s>` | `30` | Timeout for each call to the server, 1 to 300 seconds |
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
NAME    SCOPE     OWNER    URL                                   TRANSPORT        HEADERS
web     builtin            https://search.parallel.ai/mcp        streamable-http  -
slack   builtin            https://slack.com/api                                  -
jira    instance           https://jira.acmedev.example.com/mcp  streamable-http  Authorization
github  personal  devuser  https://api.githubcopilot.com/mcp/    streamable-http  Authorization
```

- Lists the built-in toolkits (`web`, and `slack` when the instance has a Slack token), the instance toolkits, and your personal ones. `OWNER` is filled for personal toolkits only. `slack` has no `TRANSPORT`: it is not an MCP server.
- `--scope <scope>` lists one scope. `--all` adds everyone's personal toolkits (admin only).
- The list is not paged. JSON output is `{data: [...]}`, with each toolkit as the instance serves it.

---

## `get <name>`

```text
Name:       github
Scope:      personal
Owner:      devuser
URL:        https://api.githubcopilot.com/mcp/
Transport:  streamable-http
Include:    search_issues, get_issue, create_issue
Exclude:    (none)
Confirm:    create_issue
Prefix:     github
Timeout:    30s
Headers:    Authorization
Agents:     triage-bot
```

- `Owner` shows for a personal toolkit. An instance toolkit shows `Added by` instead.
- `Include` is `(all)` when the toolkit offers every tool. `Agents` lists the agents applied from a manifest whose current version uses the toolkit. An agent built in Studio never attaches a toolkit, so it is not listed and does not block `remove`.
- `--scope` picks a scope, and `--owner <user>` another person's personal toolkit (admin only). `update`, `remove`, and `test` take the same two flags.
- `-o json` prints the toolkit as served: `scope`, `owner` (the person, for a personal toolkit), `added_by` (for an instance toolkit), and `agents`.

---

## `update [name]`

```bash
ixora toolkits update github --header Authorization             # replace the value (prompted)
ixora toolkits update github --include search_issues --include get_issue
ixora toolkits update jira --scope instance --call-timeout 60   # admin only
ixora toolkits update github --server-url https://mcp.acmedev.example.com/mcp
```

```text
Success: Updated toolkit github on prod
```

- `update` changes only what you pass.
- Only its owner updates a personal toolkit, admins included. Admins update instance toolkits.
- The change reaches every agent that uses the toolkit from its next run. It does not create agent versions, and it does not make bindings lapse.
- `--include`, `--exclude`, and `--confirm` replace their lists. `--all-tools` clears the include list, so the toolkit offers every tool again. You cannot pass it together with `--include`.
- `--header` sets or replaces one value (prompted). `--remove-header` stops sending a header and deletes its value.
- Header values are tied to the URL. With `--server-url` on a toolkit that has headers, the CLI prompts for every stored header that you do not pass or remove. With `--header-stdin`, pipe a value for every one of them. Otherwise the instance refuses with `400 toolkit_headers_required` and names the missing headers.
- With a name and no flags, `update` exits `1` with `Nothing to update`. With neither, in a terminal, it asks for the toolkit and the change (see above).
- `--dry-run` checks that the toolkit exists and prints the request, with header names only.

---

## `remove [name...]`

```text
Success: Removed toolkit github on prod
```

- Removes each toolkit and its stored header values. A personal toolkit: its owner or an admin. An instance toolkit: an admin.
- A toolkit given by name is removed without a prompt. One chosen in a terminal is confirmed first.
- When another toolkit has the same name, for example your personal `github` and the instance's `github`, the confirmation and the success line name the scope, and the owner of a personal toolkit: `Removed toolkit github (personal: devuser) on prod`, `Removed toolkit github (instance) on prod`.
- A toolkit that an agent's current version uses is not removed. The error names the agents. Apply those agents without the toolkit, or delete them, first.
- `remove` continues past a failure and exits `1` if any name failed.
- `-o json` prints `{"removed": [...], "failed": [{"name", "error"}]}`.

---

## `test [name]`

Connects to the MCP server as a run would, with the toolkit's header values (the owner's, or the instance's), and lists the tools agents get after the toolkit's filters:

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
- You can test the toolkits your agents can use: your personal ones, the instance's, and the built-in ones. A personal toolkit whose owner is disabled fails with `409 toolkit_owner_disabled`.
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
    - {name: jira, scope: instance}
    - name: slack               # built in when the instance has a Slack token
      include_tools: [send_message, list_channels]
      confirm: [send_message]
```

An entry is a toolkit name or `{name, scope, include_tools, exclude_tools, confirm}`. The name resolves as the person who applies: their personal toolkit, then the instance's, then the built-in one. `scope` (`personal`, `instance`, or `builtin`) picks one. An agent can use the applier's personal toolkits, instance toolkits, and the built-in ones. The options can only narrow the stored toolkit:

- `include_tools` must be tools the toolkit offers. The agent gets the tools on both lists.
- `exclude_tools` and `confirm` add to the toolkit's own lists.
- No entry changes the URL or the header values.

`apply` and `diff` refuse, with exit `1`: an unknown toolkit (another person's personal toolkit is unknown to you), a toolkit listed twice, options on `web`, an `include_tools` name the toolkit does not offer, `slack` on an instance without a Slack token, and a `slack` option that names a tool `slack` does not offer.

The report of `agents diff` and `agents apply` prints one line for each toolkit the agent calls, after the changes, with the scope its name resolved to. It prints them on every apply and diff, even when nothing changed:

```text
  toolkit    github (personal: devuser) sends data to api.githubcopilot.com, outside this instance
  toolkit    jira (instance) sends data to jira.acmedev.example.com, outside this instance
  toolkit    web (builtin) sends data to search.parallel.ai, outside this instance
  toolkit    slack (builtin) sends data to slack.com, outside this instance
```

Adding or removing a toolkit, switching which toolkit a name resolves to (another scope, or another person's personal one), or changing its lists in the manifest, is a `surface` change: the agent can now send what it reads on the IBM i somewhere else. When anyone but a bound connection's owner makes that change, the slots bound to that connection read as unbound until its owner binds them again. See [When a binding lapses](agents.md#bind-agent_id-slotconnection).

## At run time

- The toolkit connects when a run starts and closes when the run ends. Listing or getting agents never connects.
- Before connecting, the instance checks the URL again and reads the toolkit's header values once for the run. A toolkit held to public addresses connects only to an address that check found, unless the instance sends toolkit traffic through a proxy (`HTTPS_PROXY`). Each connect looks the host up again, so under slow DNS a toolkit can fail to open mid-run.
- The run goes on without the toolkit, and the instance logs a warning, when the URL check fails, the header values cannot be read, the server cannot be reached, or the include or exclude list names a tool the server does not offer.
- A removed toolkit is left out of the agent. A personal toolkit attaches only while the agent's current version was applied by its owner and the owner is enabled; otherwise it is left out. `slack` is left out when the instance restarted without its token. The agent still runs.

---

## Errors

| Error id | Status | Meaning |
|---|---|---|
| `invalid_toolkit` | 422 | A name, transport, tool list, prefix, timeout, or header is not acceptable, or a limit is reached (20 headers, 8,192 characters per value, 50 personal toolkits). The message names it |
| `toolkit_url_refused` | 400 | The URL breaks the [URL rule](#which-urls-a-toolkit-can-use). The message gives the reason |
| `toolkit_headers_required` | 400 | A new URL needs every header value again. The message names the missing headers |
| `toolkit_not_found` | 404 | No toolkit of that name in the scopes you can read. Another person's personal toolkit is `404` to a member |
| `not_toolkit_owner` | 403 | An admin updated or tested another person's personal toolkit; only its owner does that. The message names the scope |
| `admin_required` | 403 | A member wrote to the instance scope, or passed `--owner` or `--all` |
| `member_toolkits_disabled` | 403 | Members cannot add personal toolkits on this instance (`IXORA_MEMBER_TOOLKITS` is off) |
| `toolkit_name_taken` | 409 | The scope already has a toolkit of that name |
| `toolkit_name_reserved` | 409 | `web` and `slack` are the built-in toolkits' names |
| `toolkit_builtin` | 409 | `web` and `slack` cannot be changed or removed |
| `toolkit_not_configured` | 409 | `get` or `test` of `slack` on an instance without a Slack token. The message names the fix |
| `toolkit_in_use` | 409 | An agent applied from a manifest uses the toolkit in its current version. The message names the agents |
| `credential_unreadable` | 409 | A stored header value no longer decrypts. Set it again with `update --header`. When the message names the limit of 256 stored secrets, remove a connection or a toolkit first |
| `toolkit_owner_disabled` | 409 | `test`: the toolkit's owner is disabled, so the toolkit does not run |
| `toolkit_unreachable` | 400 | `test` could not connect to the server or list its tools |
| `vault_unavailable` | 503 | The instance has no usable vault key file |
