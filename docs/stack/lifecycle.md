# Stack lifecycle

Commands for running, inspecting, upgrading and removing an installed stack.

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

Without `--profile`, these commands use the stack profile saved as `IXORA_PROFILE` in `~/.ixora/.env` (default `full`). See [profiles.md](profiles.md).

## Targets for start, stop and restart

`start`, `stop` and `restart` take one optional `target`:

| `target` | Acts on |
|---|---|
| omitted | every service in the active profile |
| an instance id, for example `prod` | that instance's API container, `api-prod` |
| a service name, for example `agentos-db` | that one container |

A configured instance id wins over a service name. Service names are listed under [Services and ports](#services-and-ports); the container-name forms `ixora-api-prod-1` and `ixora_api-prod_1` also work. An external or workspace instance's id is refused: ixora does not manage an external instance's containers, and a workspace starts and stops with `ixora workspace up|down` from its own directory.

## Health check and exit codes

After starting containers, these commands wait for the API container to report healthy:

- `install`, `start` and `restart` of the whole stack wait up to 30 seconds for the first `api-<id>` container.
- `start <instance>`, `restart <instance>` and `start api-<id>` wait for that API.
- `upgrade` waits up to 10 minutes, because the first boot on a new image can migrate the database.
- `restart <service>` and `start` of any other service do not wait.

The wait fails when the time runs out (`Services did not become healthy within <N>s — they may still be starting`). It fails early when the container exits, or when the engine keeps restarting it (`API container failed to start: it keeps crashing (restarted N times in Ns)`). If the engine reports that the container was OOM-killed, the message says so: give the container engine more memory.

On a failed wait, the command prints the cause and a `ixora stack logs api-<id>` hint, then `Error: ixora is not running — the API container did not become healthy`, and exits `2`. It does not print the running banner, so `ixora stack start && …` stops there. `upgrade` rolls back instead; see [upgrade](#upgrade-version).

## Image version check

A CLI runs images of its own major only: a 1.x CLI runs 1.x images. `start` and `restart` of the whole stack, `start|stop|restart <instance>`, and the restart that `stack add` offers refuse when `IXORA_VERSION` is outside the CLI's major. They print a link to the cutover guide and write nothing. A 0.x CLI does not check. `install` and `upgrade` check before their prompts.

## `start [target]`

```bash
ixora stack start                    # everything in the active profile
ixora stack start prod               # the prod instance (api-prod)
ixora stack start agentos-db         # one service
ixora stack start --profile headless # switch shape and save IXORA_PROFILE=headless
```

1. Regenerates `docker-compose.yml` and `api.env` from `~/.ixora/`. Creates a missing vault key or bootstrap sign-in key.
2. Runs `compose up -d --remove-orphans`, which removes containers the profile no longer includes. Containers whose configuration did not change keep running.
3. Waits for the API, then prints the running banner.

`start` does not refresh images. Compose pulls only an image that is not on the machine.

## `stop [target]`

```bash
ixora stack stop                     # everything in the active profile
ixora stack stop prod                # the prod instance only
ixora stack stop ui                  # the UI only
```

- Profile `full`: runs `compose down --remove-orphans`. Containers and the network are removed; volumes stay.
- Profile `headless`: runs `compose stop`. A UI container left from a `full` run keeps running.
- An instance or service: runs `compose stop` on that container.

Stopping deletes no data. The next `start` brings everything back.

## `restart [target]`

```bash
ixora stack restart                  # everything
ixora stack restart prod             # the prod instance
ixora stack restart api-default      # one container
```

Regenerates `docker-compose.yml` and `api.env` first, so changes from `ixora stack config set` or `ixora stack packs select` take effect. Then:

- whole stack: recreates every container (`up -d --force-recreate --remove-orphans`), waits for the API, prints the banner;
- an instance: recreates `api-<id>` and waits for it;
- a service: recreates that container only (`--no-deps`), without a wait.

## `status`

```bash
ixora stack status
ixora stack status --profile headless    # report on the headless services only
```

Prints the active profile, the pinned image version, the config directory and the UI state, then the engine's `compose ps` table, the image of each service, and the running banner when anything is up:

```text
  Profile:  full
  Version:  v1.2.0
  Config:   /Users/<you>/.ixora
  UI:       http://localhost:13000

<compose ps table>

  Images:
    agnohq/pgvector:18
    ghcr.io/ibmi-agi/ixora-api:v1.2.0
    ghcr.io/ibmi-agi/ixora-ui:v1.2.0

==> ixora is running!
  Stack:   full
  UI:      http://localhost:13000   (run `ixora ui` to open it signed in)
  API:     http://localhost:18000
  MCP:     http://localhost:18000/mcp
```

`UI` reads `stopped` when the UI container is down and `(not in profile)` under `headless`. With two or more instances, the banner lists each instance's API port and MCP URL. When the registry token expires within 14 days, or has expired, `status` prints a warning first (see [register.md](register.md)).

## `logs [service]`

```bash
ixora stack logs                     # every service in the active profile
ixora stack logs api-default         # one service
ixora stack logs agentos-db
```

Follows the logs until you press Ctrl-C. Asking for the UI under `headless` fails:

```text
Error: ui is not in the active stack profile (headless); only 'full' includes the UI. Use --profile full or omit --profile.
```

## `upgrade [version]`

```bash
ixora stack upgrade                  # pick from the registry's release tags
ixora stack upgrade v1.2.1           # a specific tag
ixora stack upgrade 1.2.1            # the 'v' prefix is optional
```

The version comes from the positional argument, then `--image-version`, then a picker of the registry's release tags in the CLI's major, newest first and selected. If the registry cannot be reached, name a version.

`upgrade` refuses, before anything changes, when the pinned `IXORA_VERSION` or the target is outside the CLI's major. It prints a link to the cutover guide. `upgrade` never moves a stack to another major.

Steps:

1. Check registry access, unless `--no-pull`. A missing registration is prompted for in a terminal; see [register.md](register.md).
2. Print the database notice and the backup command, then ask `Continue with the upgrade?`. Nothing is changed before you answer. Without a terminal, the upgrade continues without asking.
3. Save the current tag as `IXORA_PREVIOUS_VERSION`, set `IXORA_VERSION`, and regenerate the compose file.
4. Pull the new images while the old stack keeps running. If the pull fails, the version change is undone, the running stack is not touched, and the command exits `1`.
5. Stop the stack (`compose down --remove-orphans`).
6. Read the new image's pack list and update each instance's pack selection. See [Pack changes](#pack-changes).
7. Start the stack and wait up to 10 minutes for the API to report healthy.
8. Print the pack changes, if any, and the `Upgrade complete!` banner with the new and previous version.

If the stop in step 5 fails, the version change is undone and the command exits `1`; check `ixora stack status` and retry.

If step 7 fails, `upgrade` restores the previous tag in `.env`, stops the containers, prints the error and a `ixora stack logs` hint, and exits `1`. Bring the previous version back with `ixora stack start`, or fix the cause and run the same `ixora stack upgrade <version>` again.

Your `~/.ixora/` settings, stored connections and agent data (sessions, memories, knowledge) carry across an upgrade.

### Database migration

The API migrates the database schema in place the first time it boots on a new image. The CLI does not apply or revert that migration.

- **Back up before you upgrade.** The previous image may not read a migrated database. `upgrade` prints the backup command before it asks to continue. Answer no, run the backup, then run the upgrade again. Stop the stack first: Postgres files copied from a running database are not a usable backup.

  ```bash
  ixora stack stop && docker run --rm -v ixora_pgdata:/from -v "$PWD":/to alpine tar czf /to/ixora-pgdata.tgz -C /from .
  ```

  Use `podman` instead of `docker` when the stack runs on Podman. The volume name is `<compose project>_pgdata`; see [Running a second, isolated stack](../configuration.md#running-a-second-isolated-stack). The volume holds every instance's `ai_<id>` database, so one archive covers the whole stack.

- **Keep the vault keys with the backup.** The archive does not contain `~/.ixora/secrets/`. Without the matching vault key, the API refuses to start on the restored database.

- **Restore** into a stopped stack, then pin the version the backup came from:

  ```bash
  ixora stack stop && docker run --rm -v ixora_pgdata:/to -v "$PWD":/from alpine sh -c 'rm -rf /to/* && tar xzf /from/ixora-pgdata.tgz -C /to'
  ixora stack upgrade <previous-version>
  ```

- **The first boot can take minutes.** The API answers nothing, not even `/health`, until the migration finishes. Follow it with `ixora stack logs api-<id>`. A migration that fails partway resumes where it stopped on the next boot.

### Pack changes

When the new image ships different packs, `upgrade` prints a `Pack changes:` block:

- `~ <pack>  changed`, with the instances it is enabled on, and one `+` or `-` line per component added or removed;
- `+ <pack>  NEW`, with its contents;
- `- <pack>  removed`, with the instances it was enabled on.

How each instance follows the new image:

- A changed or removed pack is applied automatically. The image is authoritative.
- An instance that loads all packs (no `profiles/<id>.yaml`) picks up a new pack automatically.
- An instance with a pack subset keeps its selection. If exactly one instance has a subset and `upgrade` runs in a terminal, it asks whether to enable each new pack. Otherwise enable it with `ixora stack packs select`.
- When a subset loses every pack it listed, the instance falls back to all packs.

See [profiles.md](profiles.md#packs-on-upgrade).

### Going back to an older version

```bash
ixora stack upgrade v1.2.0
```

Re-pinning changes the image only. It does not revert the database schema. If the newer image already migrated the database, restore the backup taken before the upgrade.

## `uninstall`

```bash
ixora stack uninstall                # keeps data and ~/.ixora
ixora stack uninstall --purge        # deletes everything
```

Both ask `Continue?` (default no).

- Without `--purge`: removes the containers, the network and the images of every profile. Volumes and `~/.ixora/` stay. `ixora stack start` pulls the images again and resumes.
- With `--purge`: also deletes the volumes (every session, memory, knowledge base and stored connection), the whole `~/.ixora/` directory, including the vault keys, and every OS-keyring entry that `.env` refers to with `ref+keyring://` (the registry token, `config set --secret` values). The container engine's `ghcr.io` login stays; when one exists, the command prints the `docker logout ghcr.io` or `podman logout ghcr.io` that removes it.

Back up first if you need the data; see [Database migration](#database-migration).

## `version`

```text
$ ixora stack version
ixora 0.7.9
  images:  v1.2.0

  Running containers:
    ixora-agentos-db-1     agnohq/pgvector:18 (sha256:2e016)
    ixora-api-default-1    ghcr.io/ibmi-agi/ixora-api:v1.2.0 (sha256:a1b8d)
    ixora-ui-1             ghcr.io/ibmi-agi/ixora-ui:v1.2.0 (sha256:ee079)
```

- `ixora 0.7.9` is the CLI version, the same number `ixora --cli-version` prints.
- `images` is the pinned image tag (`IXORA_VERSION`). The CLI and the images are versioned separately.
- `Running containers` lists each stack container and its image, so you can spot one left on an older tag. The section is left out when no stack containers exist.

## Services and ports

| Service | Exists | Host port |
|---|---|---|
| `agentos-db` | always | `15432` (set with `DB_PORT`), on `127.0.0.1` only. One Postgres holds every instance's `ai_<id>` database. |
| `db-init` | 2+ instances with per-system databases | none. Runs once at start to create missing databases. |
| `api-<id>` | one per stack instance in `ixora-systems.yaml` | `18000` for the first instance, then `18001`, `18002`, … (set the base with `IXORA_API_PORT`), on `127.0.0.1` |
| `ui` | profile `full` | `13000`, on `127.0.0.1`. Signs in to any instance: `ixora ui -i <id>`. |

The API and UI are published on `127.0.0.1` only. To reach them from other machines, set `ixora stack config set IXORA_PUBLISH_ADDRESS 0.0.0.0` and restart, and put a TLS proxy in front of them: the CLI sends credentials over plain `http://` only to this machine ([Transport security](../global-options.md#transport-security)). Postgres always stays on `127.0.0.1`.

`<id>` is the instance's `id:` in `~/.ixora/ixora-systems.yaml`. Each `api-<id>` reaches IBM i itself, over Mapepire, through the connections stored on that instance.

## See also

- [profiles.md](profiles.md): what each profile starts
- [config.md](config.md): settings that need a restart
- [systems.md](systems.md): add and remove stack instances
- [../troubleshooting.md](../troubleshooting.md): failure modes
