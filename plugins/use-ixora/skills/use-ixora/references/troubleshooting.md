# Troubleshooting

Find the message you see, then apply the fix. The CLI prints errors on stderr as `Error: …`. Exit code `1` means a problem with the request or your access; `2` means a server or network problem. See [Exit codes](https://ixora-docs.mintlify.app/cli/overview.md).

A server's error text is shown as its detail only, in full, with terminal control characters removed. A validation error shows each field and its message, never the value the server echoes back, which could be a password you sent.

---

## Local instance

These entries cover an instance run from a release's `compose.yaml` ([Install Ixora](https://ixora-docs.mintlify.app/home/installation.md)). Run the commands in the folder that holds `compose.yaml`. With Podman, use `podman compose` wherever a command says `docker compose`.

### `unknown command: compose` or `podman compose` finds no provider

Docker needs the Compose plugin: install Docker Desktop, or the `docker-compose-plugin` package on Linux. Podman runs an external provider: install the `docker-compose` binary (`brew install docker-compose` on macOS; on Linux, the release binary and the Podman socket, as in [Prerequisites](https://ixora-docs.mintlify.app/home/prerequisites.md)).

### `Cannot connect to the Docker daemon` or `Cannot connect to Podman`

The engine is not running. Start Docker Desktop, or run `podman machine start` on macOS. On Linux, start the service: `systemctl --user start podman.socket`.

### `required variable DB_PASS is missing a value`

`.env` is missing, or its `DB_PASS` is empty. Copy `example.env` to `.env` and set `DB_PASS` ([Install Ixora](https://ixora-docs.mintlify.app/home/installation.md)).

### The `api` service is not `healthy`

Read the API log:

```bash
docker compose logs api
```

- **`database not ready (…)`** or **`Timed out after 300s waiting for database`**: Postgres is not answering. Read its log: `docker compose logs db`.
- **`VaultUnavailable`**: the `ixora-data` volume lost its vault key while the database still holds secrets. Restore both volumes from the same backup ([Operate an instance](https://ixora-docs.mintlify.app/guides/deploy/operate.md), which also covers a lost vault key without a backup).
- **`password authentication failed`**: `DB_PASS` changed after the database volume was created. Put the old value back in `.env`, then run `docker compose up -d`.

### `port is already allocated` or `address already in use`

Another process holds port 18000, 13000 or 15432, the host ports the release `compose.yaml` publishes by default. Choose other host ports in `.env`, then start again ([Operate an instance](https://ixora-docs.mintlify.app/guides/deploy/operate.md) lists the settings):

```env
IXORA_API_PORT=18001
IXORA_UI_PORT=13001
IXORA_DB_PORT=15433
```

Register the instance with the new API port: `ixora instances add --agentos-url http://127.0.0.1:18001 …`.

### Ollama is unreachable from the containers

Inside a container, `localhost` is the container. Give the model provider the host's address: `http://host.docker.internal:11434` on Docker Desktop, `http://host.containers.internal:11434` on Podman. On Linux with Docker, add `extra_hosts: ["host.docker.internal:host-gateway"]` to the `api` service.

---

## Choosing an instance

### `Multiple instances are configured. Specify --instance <name>.`

Two or more instances are configured and none is the default, and the command could not ask: it ran without a terminal, or with `-o json`, `-o compact` or `--json`. In a terminal with table output the CLI asks which instance to use instead. Pick one per command, or set a default:

```bash
ixora --instance <id> agents list     # this command only
ixora instances default <id>          # every command from now on
```

The default is stored in `~/.ixora/.env` as `IXORA_DEFAULT_INSTANCE`; exporting it in your shell has no effect. See [How the CLI picks the instance](https://ixora-docs.mintlify.app/cli/overview.md).

### `No instances configured.`

The CLI knows no instance. Register one: `ixora instances add` ([ixora instances](https://ixora-docs.mintlify.app/cli/instances.md)). To run one on this machine first, see [Install Ixora](https://ixora-docs.mintlify.app/home/installation.md).

### `Cannot connect to <url> -- …`

The CLI found no API at that address. For a local instance the message asks whether it is running; for a remote one, or `--url`, it suggests `curl <url>/health`.

```bash
docker compose ps               # local: is the api service up? (or podman compose ps)
docker compose logs api         # local: did it fail at startup?
ixora health                    # ping /health: status, uptime, latency
```

### `API error (0): Request timed out after 60000ms`

The server did not answer within the timeout (60 seconds by default). Raise it for that command: `ixora --timeout 120 …`.

### `Timed out waiting for the run to finish; it may still be running on the server.`

A `run` or `continue` without `--stream` waits up to 600 seconds for the run to finish. The server does not stop the run when the CLI stops waiting. Find it with the `sessions` command the message names. To wait longer, pass a larger `--timeout`, or use `--stream` or `--background`.

### `The request body is larger than this route accepts (<n> bytes).`

The instance refuses a request body over its route's allowance with `413 request_too_large`, before it reads the body:

| Request | Largest body |
|---|---|
| Sign-in (`login`) | 16 KiB |
| `agents apply` and `diff`; `explore`; `agents skills push` | 4 MiB |
| Agent and team runs; `knowledge upload` | 32 MiB |
| Everything else | 1 MiB |

Send less: a smaller file, or a manifest within its [limits](https://ixora-docs.mintlify.app/cli/runtime/agents.md).

---

## Sign-in and permissions

Sign-in refusals print the server's message, then the HTTP status and an error id, for example `(401 session_revoked)`. Other refusals, such as `not_agent_owner`, print the message alone. All exit `1`. The full list is in [Errors](https://ixora-docs.mintlify.app/cli/runtime/access.md).

### `Authorization header missing. Sign in with ixora login -i <instance>, or pass a service-account token with --key-stdin or IXORA_KEY. (401)`

The CLI has no credential for this instance. Sign in:

```bash
ixora login -i <instance>
```

Or pass a service-account token for one command: `printf '%s' "$TOKEN" | ixora --key-stdin …`, or set `IXORA_KEY`.

### `Your sign-in on <instance> was revoked.` or `Your sign-in on <instance> is no longer valid.`

You signed out, an admin disabled your user, or your sign-in key expired (CLI sign-in keys last 90 days). Sign in again with `ixora login -i <instance>`.

### `<instance> runs a pre-v1 image, which this CLI cannot sign in to.`

The instance has no `POST /auth/token`: it runs a preview image. Move it to v1 with the [preview-to-v1 cutover guide](https://github.com/ixora-ai/ixora/blob/main/docs/release-notes/v1.md), or use a CLI of the instance's major.

A runtime command that reaches an instance of another major but can still run prints one line first: `Warning: <instance> runs Ixora <version>; CLI <version> is built for <N>.x.`

### `Invalid or expired service account token (401)`

The service-account token was revoked or expired, or its owner was disabled. Mint or rotate a token: `ixora sa rotate <name>`.

### `… (401 service_account_exceeds_role)`

The service account holds a scope that its owner's role or its own role no longer grants. This happens to an account minted before roles after its owner's role narrows. Give it a role: `ixora sa role <name> <role>`. An account that holds a role is re-scoped by the instance and does not hit this.

### `… (403 no_role)`

The user, or the owner of a service account, holds no role. An admin sets one: `ixora users role <name> <role>`.

### `Insufficient permissions. Required scope(s): … (403)`

Your role, or the service account's scopes, do not include the scope the command needs. `users`, `roles create|edit|delete|reset`, `secrets`, and `audit` need the `admin` role. `ixora whoami` shows your role and scopes, and `ixora roles show <role>` shows what a role grants. An admin changes a role with `ixora roles edit`; the change applies on your next request.

### `… (403 role_exceeds_owner)`

You tried to give a service account a role that grants a scope your own role does not hold. `ixora roles list` marks the roles you can give in the `GRANTABLE` column. Pick one of those, or ask an admin to create a narrower role.

### `Only admins read the audit trail on <instance>.`

`ixora audit` needs the admin role. See [`audit`](https://ixora-docs.mintlify.app/cli/runtime/audit.md).

### `<agent> is owned by <owner>: only its owner or an admin may change it`

The server refused with `403 not_agent_owner`. Only a custom agent's owner, or an admin, may apply to it, roll it back, or set its default model or approval mode. An agent with no owner (a built-in agent) prints `<agent> is shared (it has no owner): only an admin may change it`.

Any member can still run the agent, and pick a model for one run:

```bash
ixora agents run <agent_id> 'Summarize the QSYSOPR messages from today' --model <provider:model-id>
```

The model must be in the instance's catalog (`ixora models list`), written as `provider:id`, such as `anthropic:claude-sonnet-4-6`.

### `… (409 auth_disabled)`

The instance runs with authentication off (`IXORA_AUTH=none`, for local development). Every request acts as the built-in admin, and the commands that issue or check credentials are refused: `login`, `logout`, `ui`, `users`, `sa`, `mcp add`, and `roles` (except a plain `roles scopes`). `audit` reports that the trail is not available.

---

## Connections

The instance signs on to the database, not your workstation, so the database must be reachable from the API container: for an IBM i, the Mapepire daemon port (`8076` by default); for Postgres, MySQL, or another Toolbox type, the database's own port. Most entries below are about IBM i sign-ons. The last two apply to every type. See [`ixora connections`](https://ixora-docs.mintlify.app/cli/runtime/connections.md).

### `<host>:<port> rejected the sign-on as <USER>` or `Could not sign on at <host>:<port>`

`connections add`, `check` or `update` could not sign on. The message says which case it is, not why: the IBM i rejected the user profile and password (a wrong or expired password, or an unknown or disabled user profile), the sign-on query failed, or the host could not be reached as a Mapepire daemon. The IBM i's own reason goes to the instance's log. `connections check` exits `1` on failure.

A host name that takes more than 3 seconds to resolve reads as unreachable. Add the connection by its IP address instead. For a connection already stored under that name, add another by IP address under a new name, apply each agent that uses the old one with `--connection <source>=<new name>`, then remove the old one.

### `… the server is busy looking up other addresses; try again in a moment`

The instance looks up at most 4 host names at once, one per person, shared by connections, toolkits, and model providers. Run the command again in a moment. An agent's tool call fails the same way, with `RUNTIME_MAPEPIRE_UNREACHABLE`. A connection stored by IP address is never looked up.

### `Sign-ons as <USER> to this IBM i are on hold`

Two sign-ons in a row as that user profile were rejected, so `add`, `check` and `update` stop signing on as it, for everyone, before the IBM i disables the profile. If the password is right, confirm it by signing on another way (5250 or ACS): that resets the IBM i's count, but not the hold. The hold ends when a sign-on as that profile succeeds through Ixora, or within 24 hours. See [Sign-on limits](https://ixora-docs.mintlify.app/cli/runtime/connections.md).

### `Could not read a TLS certificate from <host>:<port>`

Nothing at that address answered with TLS. Check the host, the port (`--port`), and that the Mapepire daemon runs on the IBM i. A host name that takes more than 3 seconds to resolve also fails here: use its IP address.

### `TLS certificate changed: pinned <fingerprint>, presented <fingerprint>`

The daemon now presents a different certificate than the one pinned when the connection was added. If the change is expected, such as a renewed certificate, pin the new one:

```bash
ixora connections update <name> --trust-new-certificate
```

It shows the new certificate and asks before pinning it. In a script, pass `--trust sha256:…` with the fingerprint you verified. If the change is not expected, do not pin it: find out why the certificate changed.

### `Cannot confirm the certificate without a terminal.`

`connections add` needs you to confirm the certificate, and there is no terminal to ask. Pass `--trust sha256:…` with the fingerprint you verified. Nothing was stored.

### `The certificate expired on <date>: --yes does not trust an expired certificate.`

`--yes` pins only a certificate that has not expired. Renew the Mapepire server's certificate, or, if the expired one is the one you expect, pass `--trust sha256:…` with its fingerprint.

### `Connection is in use by agent(s): <agents>; remove it from their manifests first`

`connections remove` refuses (`409 connection_in_use`) while an agent's source runs on the connection. Point those agents at another connection with `ixora agents apply <manifest> --connection <source>=<name>`, or delete them, then remove it.

### A stored password no longer decrypts

The server answers `409 credential_unreadable`: the connection's row was changed outside Ixora, or its key left the vault key file. Remove the connection and add it again.

---

## Agent runs

### `Source <source> of agent <agent> has no connection: the one it named was removed. …`

The server refused the run with `409 source_connection_gone`: the connection a source of the agent ran on was removed. The agent's owner or an admin applies the manifest again and names another stored connection of the source's type:

```bash
ixora agents apply <manifest> --connection <source>=<connection>
```

`ixora agents sources <agent_id>` lists the agent's sources and the connection each runs on.

### `<agent>: source '<source>' runs on <owner>'s connection <connection>, and <owner> is disabled …`

The server refused the run with `409 connection_owner_disabled`: the source runs on a personal connection whose owner an admin disabled. Apply the manifest again with `--connection <source>=<connection>` to name another connection, or ask an admin to enable the owner (`ixora users enable`).

### `agent_needs_apply` and `agent_needs_conversion`

The server refused the run with `409`: the agent's stored version cannot run. `agent_needs_apply` means it was applied before its sources were stored: apply its manifest again. `agent_needs_conversion` means it was applied as `ixora/v2`, or it uses IBM i tools without a `sources:` block: write it as an `ixora/v3` manifest with a `sources:` block and apply it. The CLI prints the server's sentence and the command that fixes it.

Scheduled runs, background runs and Company runs use the same connections as a direct run, so the same fixes apply to them. See [`schedules`](https://ixora-docs.mintlify.app/cli/runtime/schedules.md).

### `Model provider '<name>' is not configured on this instance.`

The run's model is `<name>:<model-id>`, and the instance has no provider of that name: it was never added, or an admin removed it. `ixora models list` shows such a model with `PROVIDER` `missing`. An admin adds the provider, and the next run uses it with no restart:

```bash
ixora models providers add openai                                        # a built-in provider: anthropic, openai, google
ixora models providers add deepseek                                      # a custom API provider (deepseek, xai, together, ...)
ixora models providers add vllm-lab --base-url https://vllm.lab.example.com/v1   # an OpenAI-compatible server
```

Or run another model: `--model <provider:model-id>`, or `ixora agents set-model`. See [Model providers](https://ixora-docs.mintlify.app/cli/runtime/models.md).

`Model provider '<name>': its stored key cannot be read (…)` means the instance's vault key changed since the key was stored. An admin stores it again with `ixora models providers update <name> --new-api-key`.

### `No cached paused state for run <run_id>. Pass agent_id explicitly: …`

`agents continue <run_id> --confirm` (or `--reject`), with the run id alone, reads the paused call from a local cache that holds only runs this CLI saw pause and expires after 24 hours. Pass the agent id and the session id, and the CLI reads the pending calls from the server instead:

```bash
ixora agents continue <agent_id> <run_id> --session-id <session_id> --confirm
```

- Without `--session-id`, this form answers `Run <run_id> did not pause on this machine, so the CLI does not know its session.` Find the session with `ixora sessions list --type agent --component-id <agent_id>`.
- `Run <run_id> is not waiting for a tool confirmation (status <status>).` means the run is not paused: it finished, or never paused. Find its trace with `ixora traces list --run-id <run_id>`, then `ixora traces get <trace_id>`.
- `ixora agents pending` lists the paused runs in the local cache.

You can also continue by passing the tool results yourself:

```bash
ixora agents continue <agent_id> <run_id> '<tool_results_json>'
```

### The stream dropped mid-run

Reconnect and replay the events after the last one you saw (0-based):

```bash
ixora agents resume <agent_id> <run_id> --last-event-index 42
```

When the server no longer buffers the run, add `--session-id <session_id>` to read it from the database.

### `Database schema is behind this AgentOS version`

The API image is newer than the schema in Postgres. The command exits `2`. The API migrates the schema when it boots, so this means that migration failed part-way. Find the cause, then run it again:

```bash
docker compose logs api            # local instance: the table and the error
ixora databases migrate --all      # exits 1 and names the database if it fails again
```

See [`ixora databases`](https://ixora-docs.mintlify.app/cli/runtime/databases.md).

---

## Configuration

### A change to a local instance's `.env` had no effect

Containers read settings when they are created, and `restart` keeps the old environment. Recreate the API container:

```bash
docker compose up -d api        # or: podman compose up -d api
```

### `Invalid JSON for --filter` (or `--payload`, `--state`, …)

The CLI parses JSON options (`--filter`, `--payload`, `--state`, `--metadata`, `--config`, `--resolution-data`) before sending them. Quote the whole value in single quotes, and check it with `jq`:

```bash
echo '{"op":"EQ","key":"status","value":"ERROR"}' | jq .
ixora traces search --filter '{"op":"EQ","key":"status","value":"ERROR"}'
```

Valid JSON can still be refused by the instance. For example, a trace filter without an `op` key answers `Invalid filter dictionary: must contain 'op' key`. See [`traces search`](https://ixora-docs.mintlify.app/cli/runtime/traces.md).

### Which instance is the default?

```bash
ixora instances             # the DEFAULT column marks it with *
ixora instances default     # in a script: prints the default, or "No default instance set." (a terminal offers to change it)
```
