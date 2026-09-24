# Stack commands

`ixora stack <command>` manages the local Ixora deployment: the containers, the stack instances, and the settings in `~/.ixora/`. The runtime commands (`ixora agents`, `ixora sessions`, and the rest) talk to the instances the stack runs.

## Pages

- [Install](install.md): `ixora stack install`
- [Register](register.md): `ixora stack register`, the registry token
- [Lifecycle](lifecycle.md): `start`, `stop`, `restart`, `status`, `logs`, `upgrade`, `uninstall`, `version`
- [Instances](systems.md): `ixora instances` for every kind of instance; `stack add`, `remove`, `list` for stack instances
- [Profiles and deployment shapes](profiles.md): `--profile full|headless`, pack selection, database isolation
- [Configuration](config.md): `stack config show|set|edit`, `stack packs list|select`
- [Secrets](secrets.md): `stack secrets status`, `.env` values kept in the OS keyring
- [Model registry](models.md): `stack models list|add|set|show`, named endpoints

## Commands

| Command | What it does |
|---|---|
| `ixora stack install` | First-time setup (interactive) |
| `ixora stack register` | Store the registry token and log the container engine in to `ghcr.io` |
| `ixora stack start [target]` | Start everything, one instance, or one service |
| `ixora stack stop [target]` | Stop everything, one instance, or one service |
| `ixora stack restart [target]` | Regenerate the compose file and recreate everything, one instance, or one service |
| `ixora stack status` | Profile, image version, containers, and URLs |
| `ixora stack logs [service]` | Follow container logs |
| `ixora stack upgrade [version]` | Move to another image version |
| `ixora stack uninstall` | Remove containers and images (`--purge` also deletes data, `~/.ixora`, and its keyring entries) |
| `ixora stack version` | CLI version, image version, base model, running images |
| `ixora stack config show\|set\|edit` | Read or change `~/.ixora/.env` |
| `ixora stack secrets status` | Keyring availability and which `.env` keys are keyring references |
| `ixora stack packs list\|select [instance]` | List packs; choose which ones an instance loads |
| `ixora stack add\|remove\|list` | Manage stack instances |
| `ixora stack models ...` | Model registry: catalog, base model, team overrides, named endpoints |

## Stack options

These options belong to the `stack` group. Each command reads only the ones listed for it.

| Option | Read by | Effect |
|---|---|---|
| `--profile <name>` | `start`, `stop`, `restart`, `status`, `logs`, `upgrade` | Stack shape: `full` (DB, API, UI) or `headless` (DB, API). `start`, `restart` and `upgrade` save it as `IXORA_PROFILE`. See [profiles.md](profiles.md). |
| `--runtime <name>` | `install`, `register`, and the lifecycle commands | `docker` or `podman`. `install`, `start`, `restart` and `upgrade` save it as `IXORA_RUNTIME`; later commands reuse it. |

These options belong to one or two commands and go after the command name. Elsewhere they fail with `unknown option`: `ixora stack start --no-pull` and `ixora stack --no-pull install` both fail.

| Option | Command | Effect |
|---|---|---|
| `--image-version <tag>` | `install`, `upgrade` | Image tag to use instead of choosing from a list. It must be in the CLI's major. |
| `--no-pull` | `install`, `upgrade` | Skip the registry check and `compose pull`. Compose still pulls an image that is not on the machine. |
| `--purge` | `uninstall` | Also delete volumes, `~/.ixora`, and the keyring entries `.env` refers to. Destructive. |

`install` accepts `--profile` but always builds `full`. With an instance id as the target, `start`, `stop` and `restart` ignore `--profile` and `--runtime`.

Stack commands do not resolve an AgentOS instance, so `-i/--instance` has no effect on them. Name an instance with the positional `target` instead. The compose project name (`ixora`), which prefixes every container and volume, comes from the `IXORA_COMPOSE_PROJECT` environment variable; see [Running a second, isolated stack](../configuration.md#running-a-second-isolated-stack). All global options: [global-options.md](../global-options.md).

## Files in `~/.ixora/`

```text
~/.ixora/
  .env                    settings; edit with `ixora stack config set|edit`
  ixora-systems.yaml      instances; managed by `ixora instances`, `ixora stack add|remove`, `ixora workspace`
  docker-compose.yml      generated on every start; do not edit
  api.env                 generated on every start; do not edit
  profiles/<id>.yaml      pack subset for one instance; managed by `ixora stack packs select`
  secrets/<id>.vault.key  vault key for one stack instance; generated once; back it up
  manifest.cache.json     pack manifest read from the image
  cache/jwt/              short-lived access tokens
  user_tools/             custom tool definitions, mounted into every api-<id>
```

File formats: [configuration.md](../configuration.md).

## Sign-in and IBM i connections

- Every stack instance runs with token auth (`IXORA_AUTH=token`).
- On an instance's first start the CLI creates its bootstrap sign-in key for the `admin` user and stores it in `.env` as `SYSTEM_<ID>_AGENTOS_KEY`. Runtime commands exchange it for short-lived access tokens, so the machine that installed the stack needs no `ixora login`.
- The stack holds no IBM i credentials. Add a sign-on to a running instance with `ixora connections add --host <host> --user <USER>`. The instance encrypts the password with its vault key, `secrets/<id>.vault.key`.

Details: [install.md](install.md#auth-and-the-vault-key).
