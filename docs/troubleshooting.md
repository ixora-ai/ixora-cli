# Troubleshooting

Common failures during install and day-to-day operation, with the fix.

---

## Installation

### `Neither docker compose nor podman compose found`

Install [Docker Desktop](https://www.docker.com/products/docker-desktop/) or [Podman](https://podman.io/). The CLI checks (in order):

1. `docker compose` (v2)
2. `podman compose`
3. legacy `docker-compose` (v1)

Force a specific runtime with `--runtime docker` or `--runtime podman`.

### `Docker Desktop is not running`

Start Docker Desktop, or the Podman machine. `ixora` runs `docker info` to verify the daemon is reachable before doing anything else.

### `Podman has no Compose provider installed` / `looking up compose provider failed`

`podman compose` is only a shim — it hands the work to an external **Compose
provider**. Unlike `docker compose` (built into the Docker CLI), Podman ships
without one, so a fresh Podman install has the engine but no way to run compose
files. Every `podman compose …` call then fails with `looking up compose
provider failed` and a list of the paths Podman searched.

This is **not** leftover state from a previous install — reinstalling or
deleting more will not fix it. Install a provider once:

```bash
brew install podman-compose     # Homebrew (recommended on macOS)
# or
pip3 install podman-compose      # Python / pip
```

Verify it resolves, then re-run the install:

```bash
podman machine start             # macOS: the Podman VM must be running
podman compose version           # should print a version, not the provider error
ixora stack install --runtime podman
```

A standalone `docker-compose` binary on your `PATH` also works as the provider
if you already have one.

### Health check timeout

Services have a 30-second startup timeout (10 minutes for `stack upgrade`, whose first boot may migrate the database). A container that exits, or that keeps crashing and being restarted by the engine, fails the wait within seconds instead — `API container failed to start: it keeps crashing (restarted N times in Ns)`, plus a note when the engine reports it was OOM-killed (give the container engine more memory). `install`, `start`, and `restart` then exit `2` without printing the running banner (`upgrade` rolls back instead). Investigate with:

```bash
ixora stack logs api-default
ixora stack logs mcp-default
ixora stack logs agentos-db
```

Common causes:

- Invalid or expired API key (most common — check `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / etc. in `~/.ixora/.env`)
- IBM i system unreachable from your workstation
- Port 8076 (Mapepire) blocked by a firewall

### Ollama unreachable from containers

On Linux, containers cannot reach the host via `localhost`. Use the host IP:

```bash
ixora stack config set OLLAMA_HOST http://172.17.0.1:11434
ixora stack restart
```

macOS and Windows: the default `host.docker.internal` works as-is. Make sure Ollama is actually running (`ollama serve`).

### Port conflicts

Default host ports:

- `13000` — Carbon UI
- `18000` — first API instance (subsequent instances get 18001, 18002, …)
- `15432` — Postgres

If something else is on those ports, either stop the conflicting service or override:

```bash
ixora stack config set IXORA_API_PORT 28000
ixora stack config set DB_PORT 25432
ixora stack restart
```

The UI port is fixed in the compose template — change it manually if needed.

### Reconfiguring after install

```bash
ixora stack install   # detects existing ~/.ixora and offers Reconfigure / Cancel
```

`Reconfigure` walks through the prompts again, keeping previous answers as defaults.

---

## Runtime

### `Multiple instances are available. Specify --instance <name>`

You have 2+ instances and no default set. Pick one of:

```bash
ixora --instance <id> agents list             # one-off
ixora instances default <id>                  # persistent
export IXORA_DEFAULT_INSTANCE=<id>            # via env var
```

See [`global-options.md`](global-options.md) for the full resolution rules.

### `No instances available`

Either no instances are running, or no instances are configured.

```bash
ixora instances                     # is the instance registered?
ixora stack status                # are the containers up?
ixora stack start                 # start them
```

If the containers **are** up but the error persists on a machine with both
docker and podman installed, the CLI may be querying the wrong runtime (the
docker CLI answers `version` probes even when its engine is stopped). Re-run
`ixora stack start` — it records the active runtime as `IXORA_RUNTIME` in
`~/.ixora/.env`, and every command targets that runtime from then on.

### `Could not reach AgentOS at http://localhost:18000`

The targeted API isn't reachable. Try:

```bash
ixora stack status                # is the api-<id> container Up?
ixora stack logs api-default      # error in startup?
ixora health                      # ping /health and report uptime + latency
```

### Paused agent run — `No cached paused state for run ...`

`agents continue --confirm/--reject` reads from a local cache that expires after 24h. Either:

- You waited too long → start a fresh `agents run`.
- The run was never actually paused → check `ixora traces get <run_id>` for status.

You can also continue by passing the tool-results JSON explicitly:

```bash
ixora agents continue <agent_id> <run_id> '<tool_results_json>'
```

### SSE stream dropped mid-run

Reconnect with `resume`, supplying the index of the last event you saw (0-based):

```bash
ixora agents resume <agent_id> <run_id> --last-event-index 42
```

If the buffer has been flushed, fall back to the DB by passing `--session-id`:

```bash
ixora agents resume <agent_id> <run_id> --session-id <session>
```

---

## Configuration

### `ixora stack config set` made no apparent change

Container settings are read at start time. Restart for changes to take effect:

```bash
ixora stack restart
```

### Lost track of which instance is the default

```bash
ixora instances default             # prints the current default (or "no default set")
ixora instances                     # default marked with *
```

### `Invalid JSON for --payload` / `--filter` / `--state`

The CLI parses these client-side. Test with `jq`:

```bash
echo '{"foo": 1}' | jq .          # valid
ixora traces search --filter '{"foo": 1}'

# In zsh/bash, quote the JSON to keep braces/quotes intact:
--payload '{"key":"value with spaces"}'
```

---

## Upgrading

### `ixora stack upgrade` pulls but doesn't restart

`upgrade` performs both — confirm with:

```bash
ixora stack status                # version reflects the new tag
ixora stack version               # CLI version + image version
```

Pin a specific version:

```bash
ixora stack upgrade v0.1.3
```

### Going back to a previous image version

```bash
ixora stack config set IXORA_VERSION v0.1.1
ixora stack restart
```

### `Database schema is behind this AgentOS version`

A runtime command exits 2 with this error when the API image is newer than the
schema in Postgres. agno 3.0 validates each table on first read, so `ixora health`
stays green until a command touches a stale table (on the 2.8 → 3.0 upgrade that
is `metrics get`: `agno_metrics` gained a column, the sessions table did not).
The API migrates at boot, so this usually means that boot migration failed
part-way; find out why, then re-run it:

```bash
ixora stack logs api-<id>          # the failing table and cause
ixora databases migrate --all      # re-run; exits 1 and names the database if it fails again
```

The hint needs the API to identify the error. `metrics get` gets it on every
image; `sessions list` and most other commands need an image that carries
[ixora#244](https://github.com/ibmi-agi/ixora/pull/244) — older images answer
`Server error: Internal Server Error` with the `ixora stack status` hint instead.
Right after an image upgrade, treat that as this condition.

See [`runtime/databases.md`](runtime/databases.md) for what the migration covers
and [`stack/lifecycle.md`](stack/lifecycle.md#database-migration) for backup and rollback.

---

## Cleanup

### Full removal

```bash
ixora stack uninstall              # stop containers, remove images
ixora stack uninstall --purge      # also drop volumes (DESTRUCTIVE — wipes DB)
rm -rf ~/.ixora                    # remove configuration
```

`--purge` deletes the Postgres volume — sessions, memories, knowledge are gone. Back up first if you care:

```bash
docker compose -p ixora -f ~/.ixora/docker-compose.yml --env-file ~/.ixora/.env \
  exec -T agentos-db sh -c 'pg_dump -U "$POSTGRES_USER" -d ai_default' \
  > backup.sql
```
