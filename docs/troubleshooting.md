# Troubleshooting

Find the message you see, then apply the fix. The CLI prints errors on stderr as `Error: …`. Exit code `1` means a problem with the request or your access; `2` means a server, network or stack problem. See [Exit codes](global-options.md#exit-codes).

A server's error text is shown as its detail only, cut at 300 characters. A validation error shows each field and its message, never the value the server echoes back, which could be a password you sent.

---

## Installation

### `Neither 'docker compose', 'podman compose', nor 'docker-compose' found.`

Install [Docker Desktop](https://www.docker.com/products/docker-desktop/) or [Podman](https://podman.io/). The CLI tries `docker compose`, then `podman compose`, then the older `docker-compose`. To choose one, pass `--runtime docker` or `--runtime podman` to a `stack` command.

### `Docker Desktop is not running.` or `Podman is not running.`

Start Docker Desktop, or the Podman machine (`podman machine start`). The CLI runs `docker info` or `podman info` before it does anything else.

### `Registry denied access` or `The Ixora images are private; a registry token is required.`

The images on `ghcr.io` are private and need a registered token, and yours is missing, expired or revoked. Get a current token, then:

```bash
ixora stack register
```

A failed pull during `install`, `start` or `upgrade` points at the same fix. See [Register](stack/register.md).

### `Image version <tag> cannot run under CLI <version>, which runs <N>.x images only.`

The stack is pinned to an image of another major, such as a preview install under a 1.x CLI, or `--image-version` names one. `install`, `start`, `restart` and `upgrade` refuse before they change anything. Follow the cutover guide the message links to.

### `No image version to install.`

Install has no tag to offer (the tag list could not be fetched, or holds no tag in the CLI's major) and no concrete tag is pinned. Name one: `ixora stack install --image-version <tag>`.

### The database uses the default password

`Error: The stack's database uses the default password 'ai' …` means `DB_PASS` is not set in `~/.ixora/.env`, or is `ai`. `stack install` generates `DB_PASS` for a new data volume, but Postgres keeps the password a volume was created with, so a volume created without one (an older install, or a lost `.env`) still uses the image default. `install`, `start`, `restart`, `upgrade` and `stack add` refuse such a stack before they change anything.

If the data can go, remove it and install again: `ixora stack uninstall --purge`, then `ixora stack install`.

To keep the data, change the password in Postgres, then store it. With the stack stopped, start Postgres alone on the data volume (use `podman` for `docker` on Podman; if you set `DB_USER`, use it for `ai`):

```bash
ixora stack stop
NEW=$(openssl rand -hex 24)
docker run -d --name ixora-dbfix -v ixora_pgdata:/var/lib/postgresql docker.io/agnohq/pgvector:18
until docker exec ixora-dbfix pg_isready -U ai; do sleep 1; done
printf "ALTER USER ai PASSWORD '%s';\n" "$NEW" | docker exec -i ixora-dbfix psql -U ai -d postgres
docker rm -f ixora-dbfix
printf '%s' "$NEW" | ixora stack config set DB_PASS --value-stdin
ixora stack start
```

### `API container failed to start` or `Services did not become healthy within 30s`

`install`, `start` and `restart` wait 30 seconds for the API to report healthy; `upgrade` waits 10 minutes, because the first boot on a new image migrates the database. A container that exits, or keeps crashing and restarting (`API container failed to start: it keeps crashing (restarted N times in Ns)`), fails the wait within seconds. `install`, `start` and `restart` then exit `2`; `upgrade` rolls back to the previous version.

Read the logs:

```bash
ixora stack logs api-default     # the API of instance "default"
ixora stack logs agentos-db      # Postgres
```

Common causes:

- **Out of memory.** The CLI adds a note when the engine reports the container was OOM-killed. Free memory or raise the container engine's memory limit.
- **The vault key file.** Stored passwords and instance secrets are encrypted with `~/.ixora/secrets/<id>.vault.key`. The API refuses to start when the file is missing while the vault holds secrets, or when it lacks the key the secrets were sealed with. Restore the file from backup. See [Auth and the vault key](stack/install.md#auth-and-the-vault-key).
- **A failed database migration.** See [`Database schema is behind this AgentOS version`](#database-schema-is-behind-this-agentos-version).

### Port already in use

The stack publishes these host ports:

- `13000`: web UI (fixed in the generated compose file)
- `18000`: the first stack instance's API; later instances use `18001`, `18002`, …
- `15432`: Postgres

All three are on `127.0.0.1` (the API and UI move with `IXORA_PUBLISH_ADDRESS`).

Stop the program that holds the port, or move the API and database ports:

```bash
ixora stack config set IXORA_API_PORT 28000
ixora stack config set DB_PORT 25432
ixora stack restart
```

### Ollama is unreachable from the containers

The containers reach Ollama at `http://host.docker.internal:11434` by default, which works on macOS and Windows. On Linux, use the host's bridge address:

```bash
ixora stack config set OLLAMA_HOST http://172.17.0.1:11434
ixora stack restart
```

Check that Ollama is running (`ollama serve`).

### Change your install answers

```bash
ixora stack install
```

On an existing install it asks `Reconfigure` or `Cancel`. `Reconfigure` runs the setup prompts again and rewrites the model settings and the image version. Other settings are kept; see [Reconfigure or start over](stack/install.md#reconfigure-or-start-over).

---

## Choosing an instance

### `Multiple instances are available. Specify --instance <name>.`

Two or more instances are available and none is the default, and the command could not ask: it ran without a terminal, or with `-o json`, `-o compact` or `--json`. In a terminal with table output the CLI asks which instance to use instead. Pick one per command, or set a default:

```bash
ixora --instance <id> agents list     # this command only
ixora instances default <id>          # every command from now on
```

The default is stored in `~/.ixora/.env` as `IXORA_DEFAULT_INSTANCE`; exporting it in your shell has no effect. See [How the CLI picks the instance](global-options.md#how-the-cli-picks-the-instance).

### `No instances are available.` or `No instances configured.`

No stack instance is running, or none is registered.

```bash
ixora instances            # what is registered, and which is running
ixora stack status         # are the containers up?
ixora stack start          # start them
```

If the containers are up and the error stays, and both Docker and Podman are installed, the CLI may be asking the wrong engine. Run `ixora stack start` once: it saves the engine it used as `IXORA_RUNTIME` in `~/.ixora/.env`, and later commands use it.

### `Instance '<id>' is not running.`

`--instance` named a stack instance whose API container is stopped. Start it with `ixora stack start <id>`.

### `Cannot connect to <url> -- …`

The CLI found no API at that address. The hint depends on the target: a stack instance suggests `ixora stack status`, an external instance or `--url` suggests `curl <url>/health`, and a workspace suggests `ixora workspace up`.

```bash
ixora stack status              # is api-<id> up?
ixora stack logs api-default    # did it fail at startup?
ixora health                    # ping /health: status, uptime, latency
```

### `API error (0): Request timed out after 60000ms`

The server did not answer within the timeout (60 seconds by default). A first agent run can take longer. Raise it for that command: `ixora --timeout 200 agents run …`.

---

## Sign-in and permissions

Sign-in refusals print the server's message, then the HTTP status and an error id, for example `(401 session_revoked)`. Other refusals, such as `not_agent_owner`, print the message alone. All exit `1`. The full list is in [Errors](runtime/access.md#errors).

### `Authorization header missing. Sign in with ixora login -i <instance>, or pass a service-account token with --key-stdin or IXORA_KEY. (401)`

The CLI has no credential for this instance. Sign in:

```bash
ixora login -i <instance>
```

Or pass a service-account token for one command: `printf '%s' "$TOKEN" | ixora --key-stdin …`, or set `IXORA_KEY`.

### `Your sign-in on <instance> was revoked.` or `Your sign-in on <instance> is no longer valid.`

You signed out, an admin disabled your user, or your sign-in key expired (CLI sign-in keys last 90 days). Sign in again with `ixora login -i <instance>`.

### `<instance> runs a pre-v1 image, which this CLI cannot sign in to.`

The instance has no `POST /auth/token`: it runs a preview image. Move it to v1 with the cutover guide the message links to, or use a CLI of the instance's major.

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

`ixora audit` needs the admin role. See [`audit`](runtime/audit.md).

### `<agent> is owned by <owner>: only its owner or an admin may change it`

The server refused with `403 not_agent_owner`. Only a custom agent's owner, or an admin, may apply to it, bind it, roll it back, or set its default model. An agent with no owner (a built-in agent) prints `<agent> is shared (it has no owner): only an admin may change it`.

Any member can still run the agent, and pick a model for one run:

```bash
ixora agents run <agent_id> 'Summarize the QSYSOPR messages from today' --model <provider:model-id>
```

The model must be in the instance's catalog (`ixora models list`), written as `provider:id`, such as `anthropic:claude-sonnet-4-6`.

### `… (409 auth_disabled)`

The instance runs with authentication off (`IXORA_AUTH=none`, for local development). Every request acts as the built-in admin, and the commands that issue or check credentials are refused: `login`, `logout`, `ui`, `users`, `sa`, `mcp add`, and `roles` (except a plain `roles scopes`). `audit` reports that the trail is not available.

---

## IBM i connections

The instance signs on to the IBM i, not your workstation. The Mapepire daemon port (`8076` by default) must be reachable from the API container. See [`ixora connections`](runtime/connections.md).

### `Sign-on failed: …`

`connections add`, `check` or `update` could not sign on. The rest of the message gives the reason: a refused password, a disabled user profile, or a daemon that did not answer. `connections check` exits `1` on failure.

### `Could not read a TLS certificate from <host>:<port>`

Nothing at that address answered with TLS. Check the host, the port (`--port`), and that the Mapepire daemon runs on the IBM i.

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

### `Connection '<name>' is bound to <agents>.`

`connections remove` refuses while agents are bound to the connection. Bind those agents to another connection, or delete them, then remove it.

### A stored password no longer decrypts

The server answers `409 credential_unreadable`: the connection's row was changed outside Ixora, or its key left the vault key file. Remove the connection and add it again.

---

## Agent runs

### `<agent> is not runnable: 1 profile unbound (<slot>). Run: …`

The server refused the run with `409 profile_unbound`. Each of an agent's profile slots needs an IBM i connection: a binding, or your default connection. Your default connection covers built-in agents and agents you applied. Set a default, or bind the slot:

```bash
ixora connections default <connection>               # your own default
ixora agents bind <agent_id> <slot>=<connection>     # for every user; the agent's owner or an admin only
```

The message names the exact `agents bind` command.

### `Cannot schedule: <agent> has 1 profile unbound (<slot>) …`

Scheduled runs and Company runs (Tasks and Routines) use bindings only, never a default connection. The server refuses the schedule (`Cannot schedule: …`) or the run (`Run refused: …`) with `409 bindings_required` until every slot is bound. Run the `agents bind` command the message names.

### `Model provider '<name>' is not configured on this instance.`

The run's model is `<name>:<model-id>`, and the instance has no provider of that name: it was never added, or an admin removed it. `ixora models list` shows such a model with `PROVIDER` `missing`. An admin adds the provider, and the next run uses it with no restart:

```bash
ixora models providers add openai                                        # a built-in provider: anthropic, openai, google
ixora models providers add deepseek                                      # a custom API provider (deepseek, xai, together, ...)
ixora models providers add vllm-lab --base-url https://vllm.lab.example.com/v1   # an OpenAI-compatible server
```

Or run another model: `--model <provider:model-id>`, or `ixora agents set-model`. See [Model providers](runtime/models.md#model-providers).

`Model provider '<name>': its stored key cannot be read (…)` means the instance's vault key changed since the key was stored. An admin stores it again with `ixora models providers update <name> --new-api-key`.

### `No cached paused state for run <run_id>.`

`agents continue --confirm` and `--reject` rebuild the tool call from a local cache that expires after 24 hours.

- The cache expired: start a new `agents run`.
- The run never paused: find its trace with `ixora traces list --run-id <run_id>`, then `ixora traces get <trace_id>`.
- List the runs waiting for confirmation with `ixora agents pending`.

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
ixora stack logs api-<id>          # the table and the error
ixora databases migrate --all      # exits 1 and names the database if it fails again
```

See [`ixora databases`](runtime/databases.md) and [Database migration](stack/lifecycle.md#database-migration).

---

## Configuration

### `ixora stack config set` had no effect

Containers read settings when they start. Restart them:

```bash
ixora stack restart
```

### `Invalid JSON for --filter` (or `--payload`, `--state`, …)

The CLI parses JSON options (`--filter`, `--payload`, `--state`, `--metadata`, `--config`, `--resolution-data`) before sending them. Quote the whole value in single quotes, and check it with `jq`:

```bash
echo '{"op":"EQ","key":"status","value":"ERROR"}' | jq .
ixora traces search --filter '{"op":"EQ","key":"status","value":"ERROR"}'
```

Valid JSON can still be refused by the instance. For example, a trace filter without an `op` key answers `Invalid filter dictionary: must contain 'op' key`. See [`traces search`](runtime/traces.md#search).

### Which instance is the default?

```bash
ixora instances             # the DEFAULT column marks it with *
ixora instances default     # in a script: prints the default, or "No default instance set." (a terminal offers to change it)
```

---

## Upgrade and removal

### Check an upgrade

`ixora stack upgrade` pulls the new images and restarts the stack. Confirm the result:

```bash
ixora stack version     # CLI version and image version
ixora stack status      # services and their state
```

Pin a version with `ixora stack upgrade <version>`.

### Go back to an earlier image

```bash
ixora stack config set IXORA_VERSION <version>
ixora stack restart
```

An older image may not read a database that a newer image migrated. Read [Database migration](stack/lifecycle.md#database-migration) before you go back.

### Remove everything

```bash
ixora stack uninstall            # stop the containers and remove the images; keeps ~/.ixora and the data
ixora stack uninstall --purge    # also delete the data volume, ~/.ixora, and its keyring entries
```

`--purge` deletes every instance's sessions, memories, knowledge, stored connections, the vault key files, and the keyring entries `.env` refers to. To keep a copy, back up the data volume first. See [Database migration](stack/lifecycle.md#database-migration) for the backup command.
