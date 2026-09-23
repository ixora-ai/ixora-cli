# Stack Commands

`ixora stack <cmd>` — manage the local ixora deployment: install containers, manage instances, edit configuration. The runtime commands (`ixora agents`, `ixora traces`, etc.) talk to whatever the stack puts up.

---

## Pages

- [Install](install.md) — `ixora stack install` walkthrough
- [Register](register.md) — `ixora stack register`: private-preview registry access token
- [Lifecycle](lifecycle.md) — `start`, `stop`, `restart`, `status`, `logs`, `upgrade`, `uninstall`, `version`
- [Systems](systems.md) — `ixora instances` (list/add/remove/default — all kinds) · `stack add | remove | list | start | stop | restart` (stack instances)
- [Profiles & deployment shapes](profiles.md) — `--profile full|headless`, pack selection, DB isolation
- [Configuration](config.md) — `stack config show | set | edit`, `stack packs list | select`
- [Secrets](secrets.md) — `stack secrets status`: `.env` values in the OS keyring
- [Model registry](models.md) — `stack models list | add | set | show`

---

## At a glance

| Command | What it does |
|---|---|
| `ixora stack install` | First-time interactive setup |
| `ixora stack register` | Store the private-preview access token and log in to ghcr.io |
| `ixora stack start [target]` | Start everything, an instance (by id), or one service |
| `ixora stack stop [target]` | Stop everything, an instance, or one service |
| `ixora stack restart [target]` | Restart everything, an instance, or one service |
| `ixora stack status` | Service health + active profile |
| `ixora stack logs [service]` | Tail logs (`-f` style) |
| `ixora stack upgrade [version]` | Pull latest images and restart |
| `ixora stack uninstall` | Stop services, remove images (add `--purge` to wipe volumes) |
| `ixora stack version` | CLI version + image version |
| `ixora stack config show \| set \| edit` | View / mutate `~/.ixora/.env` (`set --secret` stores the value in the OS keyring) |
| `ixora stack secrets status` | OS-keyring storage for `.env` values |
| `ixora instances list \| add \| remove \| default` | Directory of every AgentOS (stack/external/workspace) |
| `ixora stack add \| remove \| list` | Manage local stack instances |
| `ixora stack start \| stop \| restart <id>` | Per-instance lifecycle |
| `ixora stack packs list [instance]` | List the image's packs and which are enabled on an instance |
| `ixora stack packs select [instance]` | Choose which packs are enabled on an instance |
| `ixora stack models list \| add \| set \| show` | Model registry: list configured models, add one, set the base model or a team-member/team-leader override |

---

## Global flags relevant to stack commands

| Flag | Effect |
|---|---|
| `--profile <name>` | Pick the stack shape (`full` / `headless`). Persisted as `IXORA_PROFILE` in `.env`. |
| `--packs <ids>` | Packs to enable at install: comma-separated pack ids, or `all`. Omit for the interactive picker. |
| `--image-version <tag>` | Pin a specific image version. |
| `--no-pull` | Skip `docker pull`. |
| `--purge` | With `uninstall`: also delete volumes. **Destructive.** |
| `--runtime <name>` | Force `docker` or `podman`. Persisted as `IXORA_RUNTIME` in `.env` by `install`/`start`/`restart`/`upgrade` and reused by every other command. |

See [`../global-options.md`](../global-options.md) for the complete list. The compose project name every container and volume is prefixed with (`ixora`) is set by the `IXORA_COMPOSE_PROJECT` environment variable — see [Running a second, isolated stack](../configuration.md#running-a-second-isolated-stack).

---

## File mental model

```
~/.ixora/
  .env                   ← edit with: ixora stack config edit / set
  ixora-systems.yaml     ← managed by: ixora instances (list/add/remove/default) · ixora stack add (stack) · ixora workspace (templates)
  docker-compose.yml     ← auto-generated on every start; do not edit
  api.env                ← auto-generated on every start; do not edit
  profiles/<id>.yaml     ← per-instance pack subset (managed by: ixora stack packs select)
  secrets/<id>.vault.key ← per-instance vault key, generated once; back it up
  user_tools/            ← custom tool definitions mounted into api-<id>
```

See [`../configuration.md`](../configuration.md) for full details.

---

## Auth and IBM i connections

Every stack instance runs with token auth (`IXORA_AUTH=token`). On an
instance's first start the CLI generates its bootstrap sign-in key for the
`admin` user, keeps it in `.env` as `SYSTEM_<ID>_AGENTOS_KEY`, and exchanges it
for short-lived access tokens on every runtime command; the container only gets
its SHA-256. The stack holds no IBM i credentials: add a
sign-on to the running instance with
`ixora connections add --host <host> --user <USER>`. The instance stores the
password encrypted with its vault key file. See [`install.md`](install.md#auth-and-the-vault-key).
