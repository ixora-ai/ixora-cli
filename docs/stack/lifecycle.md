# Stack Lifecycle

Day-to-day operations on the running ixora deployment.

```bash
ixora stack start [target]
ixora stack stop [target]
ixora stack restart [target]
ixora stack status
ixora stack logs [service]
ixora stack upgrade [version]
ixora stack uninstall
ixora stack version
```

All of these honor the persisted `IXORA_PROFILE` from `~/.ixora/.env` unless overridden with `--profile`. See [`profiles.md`](profiles.md).

---

## Targeting: `[target]` on start / stop / restart

`start`, `stop`, and `restart` take a single optional positional that resolves three ways:

| `[target]` | Scope |
|------------|-------|
| *(omitted)* | the whole local stack — every service in the active profile |
| a configured **instance id** (e.g. `prod`) | just that instance's containers (`api-prod` + `mcp-prod`) |
| a **service name** (e.g. `api-prod`, `agentos-db`) | that one container |

A configured instance id always wins the match; anything else is treated as a compose service name. Because each stack instance's services are id-suffixed (`api-<id>`, `mcp-<id>`), the two never collide — the instance form is the friendly shortcut for "both of that instance's containers," the service form is the escape hatch for a single container. Non-stack instances (external/workspace) aren't lifecycle-managed, so passing their id errors with a pointer to the right path.

---

## `start [target]`

Start the whole stack, one instance, or a single service.

```bash
ixora stack start                  # everything in the active profile
ixora stack start prod             # the `prod` instance (api-prod + mcp-prod)
ixora stack start api-default      # one container
ixora stack start --profile mcp    # change shape, persist IXORA_PROFILE=mcp
ixora stack start --no-pull        # don't refresh images first
```

`start` is idempotent — already-running services stay running. If the profile changed since the last run, `--remove-orphans` is applied so dropped containers are cleaned up.

`start` then waits up to 30 s for the API container to report healthy. If it exits, keeps crashing, or is still not healthy when the wait runs out, the command prints the failure (`Error: ixora is not running — the API container did not become healthy`, after the wait's own diagnosis and logs pointer) and exits `2` instead of printing the running banner — so `ixora stack start && …` never continues against a dead API. Starting one instance (`start prod`) waits on its `api-prod` and fails the same way instead of printing `Instance 'prod' started`; starting a single service waits only when that service is an `api-<id>`. `restart` and `install` behave the same way.

---

## `stop [target]`

```bash
ixora stack stop                     # stop everything (in the active profile scope)
ixora stack stop prod                # stop just the `prod` instance
ixora stack stop ui                  # stop just the UI service
ixora stack stop --profile mcp       # only stop services in the mcp scope
```

Stopping with a narrower profile is safe: services outside that scope keep running.

```bash
ixora stack start --profile full     # UI + DB + API + MCP up
ixora stack stop --profile mcp       # stops DB + API + MCP; UI keeps running
```

---

## `restart [target]`

```bash
ixora stack restart                  # everything
ixora stack restart prod             # just the `prod` instance
ixora stack restart api-default      # one service
```

Regenerates `~/.ixora/docker-compose.yml` from current config before restarting — so config changes from `ixora stack config set ...` take effect. A full restart, or an instance restart (`restart prod`), waits for the API to report healthy like `start` does, and exits `2` without the banner (or the `Instance … restarted` line) when it does not.

---

## `status`

Shows what's running, the active profile, and per-instance service health.

```bash
$ ixora stack status

  Stack:    full
  Profile:  IXORA_PROFILE=full
  Runtime:  docker compose
  Image:    ghcr.io/ibmi-agi/ixora-api:v0.1.2

  SERVICE         STATUS    PORTS
  agentos-db      Up        :15432
  api-default     Up        :18000
  mcp-default     Up        (internal)
  ui              Up        :13000

  Talk to it:  ixora agents list | ixora traces list | ...
```

Scope output to a specific profile:

```bash
ixora stack status --profile mcp     # only DB + API + MCP rows
```

---

## `logs [service]`

Tail container logs. Omit the service for an aggregated view.

```bash
ixora stack logs                       # all services in the active profile
ixora stack logs api-default           # one service
ixora stack logs mcp-prod              # per-instance MCP server
ixora stack logs agentos-db
```

Asking for a container that isn't in the active profile fails fast:

```
$ ixora stack logs ui --profile mcp
Error: ui is not in the active stack profile (mcp); only 'full' includes the UI.
       Use --profile full or omit --profile.
```

---

## `upgrade [version]`

Pull the latest images and restart.

```bash
ixora stack upgrade                    # latest tag
ixora stack upgrade v0.1.3             # specific version
ixora stack upgrade 0.1.3              # 'v' prefix optional
```

Writes the new tag to `IXORA_VERSION` in `.env` and regenerates the compose file.
Images are pulled **before** services stop, so a pull failure (network, expired
preview token) leaves the running stack untouched. A missing preview
registration is detected up front and prompted for inline (see
[`register.md`](register.md)).

### Database migration

The Postgres volume (`ixora_pgdata` — the prefix is the compose project name,
see [`../configuration.md`](../configuration.md#running-a-second-isolated-stack))
is kept across an upgrade, and the API
**migrates the database schema in place** the first time it boots on the new
image — the CLI neither applies nor reverts that migration. Two consequences:

- **The previous image may not read a migrated database.** The first image on
  agno 3.0 moves every run out of `agno_sessions` into its own table and re-keys
  metrics per user; a 2.x image started on that schema can no longer write
  metrics. `upgrade` prints this notice, with a backup command, and — in a
  terminal — asks `Continue with the upgrade?` before it touches anything;
  nothing is written until you answer (an unattended run, with no terminal,
  continues without asking). To keep a way back, answer no there, take a cold
  copy of the volume (Postgres files copied from a running cluster are not a
  usable backup — hence the `stop`), then run the upgrade again:

  ```bash
  ixora stack stop && docker run --rm -v ixora_pgdata:/from -v "$PWD":/to alpine tar czf /to/ixora-pgdata.tgz -C /from .
  ```

  Every instance's `ai_<id>` database lives in that one volume, so one archive
  covers the whole stack. Restore it the same way, into a stopped stack:

  ```bash
  ixora stack stop && docker run --rm -v ixora_pgdata:/to -v "$PWD":/from alpine sh -c 'rm -rf /to/* && tar xzf /from/ixora-pgdata.tgz -C /to'
  ```

- **The first boot can take minutes.** The API answers nothing — not even
  `/health` — until the migration finishes, so `upgrade` waits up to 10 minutes
  for the stack to report healthy (a plain `start`/`restart` waits 30 s). A boot
  that fails is detected within seconds, not at the timeout — including one that
  keeps crashing and being restarted by the engine (`API container failed to
  start: it keeps crashing`, with an OOM-kill named when the engine reports
  one); only a boot that is still working runs the clock. Follow along with
  `ixora stack logs api-<id>` — agno logs one
  `Applying migration 3.0.0 on <table>` line per table and Ixora one
  `Ensuring user_id column and index on vector table` line per knowledge base.

#### If the upgrade rolls back

When the new image does not come up healthy, `upgrade` re-pins the previous tag
and stops the containers — but it cannot undo a migration the new image already
ran. When the previous image is a 2.x one (`v0.0.42` or earlier — every later
image is on the agno 3.0 schema, so between two of those there is nothing to
revert), it says so, naming the `ixora_pgdata` volume. Either restore the backup
above — one archive, every instance — or revert the schema through the new
image before going back:

```bash
ixora stack upgrade <new-version>                                  # a finished migration is not repeated
ixora databases migrate agentos-db --target-version 2.5.6          # revert to the pre-3.0 schema
ixora stack upgrade <previous-version>
```

`databases migrate` reverts the database of the one instance it talks to, so
on a multi-instance stack run it once per instance (`-i <id>` — each has its
own `ai_<id>` database) before re-pinning, or use the volume restore, which
covers them all at once.

The revert is refused once per-user metrics rows exist (and it never restores
entity-memory keys) — restore the backup in that case. If the API failed *during*
the migration, `ixora stack logs api-<id>` shows the failing table; a partial
migration is stamped table by table and resumes where it stopped on the next boot.

### Pack changes

If the new image ships different packs (bundles of agents/teams/workflows), `upgrade` prints a **pack changelog** — packs whose contents changed, brand-new packs, and packs the image dropped:

```text
Pack changes:
  ~ ibmi-core   changed   (enabled on 'prod')
      + agent     db2-tuning-advisor
      - workflow  security-assessment-v2
  + text2sql     NEW       3 agents · 1 team   (not enabled)
```

Changed and removed packs are applied automatically — the image is authoritative, so a pack always matches whatever the running image ships. New packs are opt-in: an instance with no pack subset picks them up automatically, while an instance with a subset profile keeps its explicit selection. When run in an interactive terminal (and exactly one instance has a subset), `upgrade` offers to enable each new pack; otherwise enable them later with `ixora stack packs select`. See [`profiles.md`](profiles.md#packs-on-upgrade).

To roll back to a previous version:

```bash
ixora stack upgrade v0.1.2             # downgrade by re-pinning
```

Re-pinning only changes the image; it does not revert the database schema. Across
an agno major version (see [Database migration](#database-migration)), revert the
schema or restore the volume backup first.

---

## `uninstall`

Stop services and remove images. Volumes are preserved by default.

```bash
ixora stack uninstall                  # safe — keeps Postgres data
ixora stack uninstall --purge          # DESTRUCTIVE — also drops volumes
```

To fully wipe ixora from the machine:

```bash
ixora stack uninstall --purge
rm -rf ~/.ixora
```

> Back up first if you have valuable knowledge/memory data — see [`../troubleshooting.md#cleanup`](../troubleshooting.md#cleanup).

---

## `version`

```bash
$ ixora stack version

  CLI:    @ibm/ixora v0.3.4
  Image:  ghcr.io/ibmi-agi/ixora-api:v0.1.2
  Runtime: docker compose v2.30.0
```

The CLI version also surfaces via `ixora --cli-version`.

---

## Service names you can pass

For single-service ops, the service name matches the container name:

| Service | When it exists | Notes |
|---|---|---|
| `agentos-db` | always | Shared Postgres (per-system DBs live inside this single container) |
| `db-init` | per-system isolation with 2+ instances | One-shot; only relevant during startup |
| `api-<id>` | always | One per instance in `ixora-systems.yaml` |
| `mcp-<id>` | profiles `full` / `mcp` | One per instance — runs in both profiles |
| `ui` | profile `full` only | First instance gets the bundled UI |

`<id>` matches the `id:` in `~/.ixora/ixora-systems.yaml`.

---

## See also

- [`profiles.md`](profiles.md) — what each profile starts
- [`config.md`](config.md) — config changes that need a restart
- [`systems.md`](systems.md) — per-instance lifecycle (`ixora stack start <id>`)
- [`../troubleshooting.md`](../troubleshooting.md) — failure modes
