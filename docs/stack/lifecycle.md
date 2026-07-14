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

Regenerates `~/.ixora/docker-compose.yml` from current config before restarting — so config changes from `ixora stack config set ...` take effect.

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
