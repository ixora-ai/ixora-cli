# Global options

These flags work with every command. Put them before or after the subcommand: `ixora -i prod agents list` and `ixora agents list -i prod` do the same thing.

```bash
ixora --cli-version          # or -V
ixora --help                 # every command, grouped into Management, Development, Runtime
ixora agents --help          # one group
ixora agents run --help      # one command
ixora help --json            # the whole command tree as JSON, for coding agents
```

---

## AgentOS targeting flags

| Flag | Default | Purpose |
|---|---|---|
| `-i, --instance <id>` | see below | Target a configured instance by id. |
| `--url <url>` | none | Call this AgentOS URL directly. Skips instance lookup. |
| `--key <key>` | the instance's stored credential | Credential for this call: a service-account token (`agno_pat_…`) or a sign-in key (`ixp_…`). On the command line it shows in the process list and shell history: prefer `--key-stdin` or `IXORA_KEY`. |
| `--key-stdin` | off | Read the credential for this call from stdin. |
| `--allow-insecure-http` | off | Allow credentials over plain `http://` to a host other than this machine. See [Transport security](#transport-security). |
| `--timeout <seconds>` | `60`; `600` for a run | Request timeout. Accepts decimals. A `run` or `continue` of an agent, team or workflow without `--stream` waits for the run to finish, so it waits up to 600 seconds unless you pass `--timeout`. |

Every command that talks to an instance uses these flags: the Runtime groups, `explore`, and the management commands that call the instance (`whoami`, `login`, `logout`, `ui`, `users`, `roles`, `service-accounts`, `mcp`, `connections`, `toolkits`, `secrets`, `audit`). `instances`, `features`, `skills` and `help` ignore them, except that `instances info` reads `--instance`, `--key` and `--timeout`.

```bash
ixora --instance prod agents list
ixora --url http://localhost:8081 agents list                                       # ad-hoc target
printf '%s' "$IXORA_SA_TOKEN" | ixora --url https://acmedev.example.com --key-stdin agents list   # a service account's token
ixora --timeout 900 agents run ibmi-agent 'Which jobs are waiting on a message reply?'
```

### How the CLI picks the instance

The first rule that applies wins. Every failure prints `Error: …` and exits `1`.

1. `--url` is set: use it. No instance lookup; only `--key`, `--key-stdin` or `IXORA_KEY` supplies a credential.
2. No instances are configured: `No instances configured. Register one with ixora instances add.`
3. `--instance <id>` is set: use that instance.
4. One instance is configured: use it.
5. Two or more: use the default instance if it is one of them. If not, a terminal with table output asks which instance to use, then suggests `ixora instances default <id>`. Without a terminal, or with `-o json`, `-o compact` or `--json`, the error is `Multiple instances are configured. Specify --instance <name>.`

The CLI does not check whether the chosen instance is running; the request itself finds out.

The default instance is the `IXORA_DEFAULT_INSTANCE` key in `~/.ixora/.env`. The CLI reads it from that file, not from your shell environment. Set it with `ixora instances default <id>` and clear it with `ixora instances default --clear`.


### Credentials

The CLI authenticates with `--key`, `--key-stdin` or the `IXORA_KEY` variable, in that order, when one is given (`--key` and `--key-stdin` together are refused). Otherwise it uses the instance's `SYSTEM_<ID>_AGENTOS_KEY` from `~/.ixora/.env`, read from the OS keyring when the line is a keyring reference.

- A sign-in key (`ixp_…`) is exchanged at `POST /auth/token` for a 15-minute access token, which the CLI caches and reuses.
- Any other value, such as a service-account token (`agno_pat_…`), is sent as the bearer token as is.

You do not edit `SYSTEM_<ID>_AGENTOS_KEY` by hand. `ixora login` and `ixora instances add` store the sign-in key you get when you sign in; `ixora instances add --agentos-key` stores a token you give it instead. `ixora logout` revokes and removes it. Each is stored in the OS keyring when one is usable ([instance credentials](configuration.md#instance-credentials)). See [Credentials](runtime/access.md#credentials).

Database logins, for an IBM i or any other source type, are not credentials in `.env`. They are stored on the instance with [`ixora connections add`](runtime/connections.md).

### Transport security

Every request that can carry a credential (a password, a one-time code, a sign-in key or its access token, a service-account token, an IBM i password, a provider key, a toolkit header) goes over `https://`. Plain `http://` is allowed only to this machine: `localhost`, `*.localhost`, `127.0.0.0/8`, `::1` and `host.docker.internal`. For any other `http://` URL, whether from `--url`, an external instance or `ixora ui --ui-url`, the command stops before it sends anything:

```
Error: Refusing to send credentials to lab.example.com:8000 over plain HTTP: use an https:// URL. To accept the risk (a lab network), pass --allow-insecure-http or set IXORA_ALLOW_INSECURE_HTTP=1.
```

With `--allow-insecure-http` or `IXORA_ALLOW_INSECURE_HTTP=1` the request goes out, after one warning on stderr. `ixora instances add` warns when you register such a URL.

An instance behind a certificate from a private CA: point Node at the CA with `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`. Do not set `NODE_TLS_REJECT_UNAUTHORIZED=0`: it turns off certificate checks, and the CLI warns when it is set.

### Version check

Before each command that talks to an instance, a 1.x CLI reads the target's `GET /info`. When the instance's `os_version` is in another major, the command still runs, after one line on stderr: `Warning: <instance> runs Ixora <version>; CLI <version> is built for 1.x.` A 0.x CLI checks nothing. A pre-v1 instance also refuses the sign-in; see [Credentials](runtime/access.md#credentials).

### Where the output names the instance

- Commands that change the instance say which one in their human output, for example `Applied order-holds version 2 on prod` or `Stored ANTHROPIC_API_KEY on prod`. The name is the instance id, or the `host:port` of `--url`. This applies to `agents apply`, `rollback`, `set-model` and `set-approval`; `teams apply`; `toolkits add`, `update` and `remove`; `secrets set` and `remove`; `users invite`; `login` and `logout`. JSON output does not change.
- In a terminal, commands that talk to an instance end with one dim line on stderr: `<instance> · <user> · <role>`, for example `prod · devuser · member`. The line is left out for JSON and compact output, when stderr is not a terminal, and for `whoami`, `login`, `logout`, `chat`, `sessions browse` and `traces browse`. See [Who am I signed in as](runtime/access.md#who-am-i-signed-in-as).

---

## Output flags

| Flag | Purpose |
|---|---|
| `-o, --output <format>` | `table`, `wide`, `json`, or `compact`. Without it: `table` when stdout is a terminal, `json` when it is not. |
| `--json [fields]` | JSON output. Pass a comma list, such as `--json id,name`, to keep only those fields. Wins over `-o`. |
| `--no-color` | No ANSI colors. Same as setting `NO_COLOR`. |

See [Output formats](output-formats.md).

```bash
ixora --instance prod -o json agents list
ixora --url http://localhost:8081 --timeout 120 --json id,name agents list
```

---

## Environment variables

The CLI reads these from your shell:

| Variable | Effect |
|---|---|
| `IXORA_FEATURE_<NAME>` | Turn a gated group on (`1`, `true`, `yes`, `on`) or off (any other value). Overrides `ixora features`. See [Features](features.md). |
| `IXORA_NO_IDENTITY` | Any non-empty value hides the `<instance> · <user> · <role>` line. |
| `IXORA_ALLOW_INSECURE_HTTP` | `1` does what `--allow-insecure-http` does. |
| `IXORA_KEY` | A credential for every command that talks to an instance, used when neither `--key` nor `--key-stdin` is given. |
| `NODE_EXTRA_CA_CERTS` | A PEM file of extra CA certificates to trust, for an instance whose certificate comes from a private CA. |
| `NO_COLOR` | Same as `--no-color`. |
| `COLUMNS` | The width tables fit to, instead of the terminal's width. |

Everything else, including `IXORA_DEFAULT_INSTANCE` and the per-instance credentials, lives in `~/.ixora/.env`. See [Configuration](configuration.md).

---

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Success. |
| `1` | A problem with the request: bad input, not found, refused (401, 403, 409), a cancelled run polled with `runs`, or no instance could be chosen. |
| `2` | A server or network problem: cannot connect, rate limited, a full job queue, a 5xx, or a run that ended in `ERROR` or `FAILED` (see below). |
| `4` | A run paused for tool confirmation, including a Routine run started with `company routines trigger` and a Task run started with `company tasks start`. Continue it with `agents continue --confirm` or `--reject`. |

A run that ends in `ERROR` exits `2`, with or without `--stream`, in every output format. A workflow run cancelled while you stream it exits `0`.
