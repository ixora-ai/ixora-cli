# Stack profiles and pack selection

Two separate settings decide what a stack deploys:

| Setting | Controls | Set with |
|---|---|---|
| Stack profile | Which containers run on the machine | `--profile full\|headless` |
| Pack selection | Which packs each instance's API loads | The install picker, `ixora stack packs select`, or `--packs` |

A *pack* is a bundle of agents, teams and knowledge bases declared by the API image.

## Stack profile

| Profile | Containers | Use it for |
|---|---|---|
| `full` (default) | `agentos-db`, one `api-<id>` per instance, `ui` on port `13000` | Local use with the web UI |
| `headless` | `agentos-db`, one `api-<id>` per instance | The API only: bring your own UI, or call the API from other software |

`start`, `stop`, `restart`, `status`, `logs` and `upgrade` read `--profile`. `start`, `restart` and `upgrade` also save it as `IXORA_PROFILE` in `~/.ixora/.env`. A command without `--profile` uses `IXORA_PROFILE`, or `full` when it is unset. `install` always builds `full`.

```bash
ixora stack start --profile headless   # DB and APIs, no UI; saves IXORA_PROFILE=headless
ixora stack restart                    # uses the saved profile: headless
ixora stack start --profile full       # adds the UI back; saves IXORA_PROFILE=full
```

A `--profile` on `stop`, `status` or `logs` narrows that one command without saving it. Switching profiles deletes no data.

```bash
ixora stack stop --profile headless    # while full runs: stops the DB and APIs, the UI keeps running
ixora stack status --profile headless  # reports on the DB and APIs only
```

A command that names the UI under `headless` fails instead of doing nothing:

```text
Error: ui is not in the active stack profile (headless); only 'full' includes the UI. Use --profile full or omit --profile.
```

Older values still work with a one-line warning:

- `mcp`, `api` and `cli`, as `--profile` or in `IXORA_PROFILE`, mean `headless`.
- Any other value in `IXORA_PROFILE`, such as `sql-services`, means `full`.
- Any other value given to `--profile` is an error: `Invalid --profile: <value> (choose: full, headless)`.

## Pack selection

An instance loads every pack the image declares unless you choose a subset.

| Selection | Stored as | New packs from a later image |
|---|---|---|
| All packs (default) | no file | load automatically |
| A subset | `~/.ixora/profiles/<id>.yaml`, a `packs:` list | not added; see [Packs on upgrade](#packs-on-upgrade) |

The subset file is mounted read-only into that instance's API container. `ixora-systems.yaml` has no pack field. A new instance from `ixora stack add` loads every pack.

Change an instance's packs with `ixora stack packs`:

```bash
ixora stack packs list default                       # every pack; ● marks the enabled ones
ixora stack packs select default                     # picker, pre-checked with the current selection
ixora stack packs select default --packs ibmi-core   # a subset, without the picker
ixora stack packs select default --packs all         # back to all packs; removes the file
ixora stack restart default                          # apply the change
```

Replacing or removing the file keeps the previous version as `profiles/<id>.yaml.bak`. Command details: [config.md](config.md#stack-packs).

### Packs on upgrade

`ixora stack upgrade` compares the old and new image's packs and prints a changelog; see [lifecycle.md](lifecycle.md#pack-changes).

- **A pack's contents changed, or the pack was removed**: applied to every instance. The image is authoritative. A subset that loses every pack falls back to all packs.
- **A new pack**: an instance on all packs loads it. An instance with a subset keeps its selection. When exactly one instance has a subset and the upgrade runs in a terminal, `upgrade` asks whether to enable each new pack. Otherwise enable it with `ixora stack packs select`.

## Database isolation

| `IXORA_DB_ISOLATION` | Databases | Vault key |
|---|---|---|
| unset or `per-system` (default) | Each instance has its own `ai_<id>` database and `/data` volume. With 2+ instances, a one-time `db-init` container creates missing databases. | One per instance: `secrets/<id>.vault.key` |
| `shared` | Every instance uses one `ai` database. | One for all: `secrets/shared.vault.key` |

Per-system isolation keeps each instance's sessions, memories, knowledge, learnings and stored connections apart. All databases live in the one `agentos-db` container.

```bash
ixora stack config set IXORA_DB_ISOLATION shared
ixora stack restart                   # regenerates the compose file
ixora stack config show               # shows the mode under Deployment
```

Switching modes does not move data. To copy data between modes, see [configuration.md](../configuration.md#per-system-database-isolation-default).

## See also

- [lifecycle.md](lifecycle.md): `--profile` on each lifecycle command
- [config.md](config.md): `stack packs` in detail
- [../configuration.md](../configuration.md): every setting, including `IXORA_DB_ISOLATION`
