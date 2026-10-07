# `ixora stack config` and `ixora stack packs`

`ixora stack config` reads and edits `~/.ixora/.env`, the local stack's deployment settings. `ixora stack packs` chooses which packs each stack instance loads.

```bash
ixora stack config show                       # the default subcommand
ixora stack config set <key> [value] [--secret] [--value-stdin]
ixora stack config edit
ixora stack packs list [instance] [--refresh] [--image <ref>]
ixora stack packs select [instance] [--packs <ids>] [--image <ref>]
```

Changes take effect on the next `ixora stack restart`.

Three things are not in `.env`:

- **IBM i sign-ons.** Each is a connection stored on the instance: `ixora connections add` ([`../runtime/connections.md`](../runtime/connections.md)).
- **Instance secrets.** `ixora secrets` stores values such as integration API keys in the instance's vault ([`../runtime/secrets.md`](../runtime/secrets.md)).
- **Model providers stored on the instance.** `ixora models providers add` stores a provider's key in the instance's vault and applies it with no restart ([`../runtime/models.md`](../runtime/models.md#model-providers)). A provider key in `.env` wins over a stored one.

---

## `config show`

Prints `.env` in four groups: Model, Instances, Deployment, and Other (every key not shown above it).

```text
$ ixora stack config show

  Configuration  /Users/devuser/.ixora/.env

  ── Model ────────────────────────────────────────────
  IXORA_TEAM_MODEL       (follows the default model: ixora models default)
  IXORA_LEADER_MODEL     (follows the default model: ixora models default)

  ── Instances ────────────────────────────────────────
  default  Development
    kind      stack
    key       ixp_****  (admin token)
    vault     /Users/devuser/.ixora/secrets/default.vault.key

  ci  ci
    kind      external
    url       https://ixora-api.example.com
    key       agno****

  ── Deployment ───────────────────────────────────────
  IXORA_PROFILE        full  # stack shape (full|headless)
  IXORA_VERSION        v1.2.0
  IXORA_API_PORT       18000
  IXORA_DB_ISOLATION   per-system  # each instance gets its own Postgres database

  ── Other ────────────────────────────────────────────
  IXORA_RUNTIME  docker
  IXORA_MODELS  anthropic:claude-opus-4-6
```

- A key whose name contains `KEY`, `TOKEN`, `PASS`, `SECRET`, or `ENCRYPT` shows its first four characters and `****`. Any other value prints in full.
- A secret reference shows its backend instead, for example `[keyring ref] ✓` (see [`secrets.md`](secrets.md)).
- `IXORA_VERSION` shows `latest` when unset; `IXORA_API_PORT` shows the default `18000`.

---

## `config set <key> [value]`

Adds the key to `.env`, or replaces its value. Without a value, a terminal prompts for it, masked, and `--value-stdin` reads it from stdin: use one of these for a secret, so it stays out of the process list and shell history.

```bash
ixora stack config set IXORA_DB_ISOLATION shared
ixora stack config set ANTHROPIC_API_KEY                  # prompts, masked
printf '%s' "$KEY" | ixora stack config set ANTHROPIC_API_KEY --value-stdin
ixora stack restart
```

The key is a shell identifier: letters, digits, and `_`, not starting with a digit. `BAD.KEY` is refused with `Invalid key`, and nothing is written. The key and the value are separate arguments: a single `KEY=VALUE` is refused, and the message names the form to use (the value after `=` is never echoed). A value may contain `=`. A plaintext value cannot contain a line break, because `.env` holds one line per key: `config set` refuses it and writes nothing. Use `--secret` for a multi-line value, such as a PEM file.

Every key reaches every API container, including keys the CLI does not know about. The exceptions are the CLI's own keys, such as `SYSTEM_<ID>_AGENTOS_KEY` and `IXORA_VERSION`. See [How settings reach the containers](../configuration.md#how-settings-reach-the-containers).

`--secret` stores the value in the OS keyring and writes only a reference to `.env`:

```bash
ixora stack config set MY_SERVICE_TOKEN --secret          # prompts, masked
```

`.env` then holds `MY_SERVICE_TOKEN='ref+keyring://MY_SERVICE_TOKEN'`. If the keyring is unavailable, the command fails and suggests the plaintext form. See [`secrets.md`](secrets.md).

---

## `config edit`

Opens `.env` in an editor: `$EDITOR`, else `$VISUAL`, else the first of `vim`, `vi`, or `nano` found on `PATH`. With none of them, it fails with `No editor found`.

```bash
ixora stack config edit
```

Use it for several changes at once. Run `ixora stack restart` afterwards.

---

## `stack packs`

A **pack** is a bundle of agents, teams, and knowledge bases. The image's `manifest.json` lists the packs it ships.

A stack instance with no `~/.ixora/profiles/<id>.yaml` loads every pack, including packs a later image adds. Selecting a subset writes that file as a `packs:` list. Restart the instance to apply a change: `ixora stack restart <id>`.

Packs apply to stack instances only. An external instance is configured where it runs.

### `stack packs list [instance]`

Lists every pack in the image with its components. When an instance is resolved (the `[instance]` argument, or the only stack instance), each pack is marked `●` enabled or `○` not.

```bash
ixora stack packs list                  # packs in the deployed image
ixora stack packs list prod             # mark which are enabled on prod
ixora stack packs list --refresh        # ignore the cached manifest
ixora stack packs list --image ghcr.io/ibmi-agi/ixora-api:<tag>
```

| Flag | Effect |
|---|---|
| `--refresh` | Re-fetch the manifest from the image instead of `~/.ixora/manifest.cache.json`. |
| `--image <ref>` | Read the manifest from another image, such as a pre-release tag. The deployment does not change. |

### `stack packs select [instance]`

Chooses which packs an instance loads. Without `--packs`, it opens a multi-select pre-checked with the current selection. Without `[instance]`, it uses the only stack instance or asks which one.

```bash
ixora stack packs select                          # pick the instance, then the packs
ixora stack packs select prod                     # pick the packs for prod
ixora stack packs select prod --packs ibmi-core   # non-interactive subset
ixora stack packs select prod --packs all         # every pack; removes the profile file
```

| Flag | Effect |
|---|---|
| `--packs <ids>` | Comma-separated pack ids, or `all`. An unknown id fails and lists the valid ones. |
| `--image <ref>` | Read the manifest from another image. |

`ixora stack install --packs <ids>` makes the same choice at install time.

---

## Keys you commonly set

| Key | Purpose |
|---|---|
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY` | Model providers pinned in the environment ([environment providers](../runtime/models.md#environment-providers)). `OPENAI_API_KEY` is also needed for knowledge embeddings. |
| `IXORA_AGENT_MODEL` | The environment default model (`provider:model-id`). A default set with `ixora models default` wins over it. |
| `IXORA_TEAM_MODEL`, `IXORA_LEADER_MODEL` | Pin team members' and team leaders' model. Unset means the default model. |
| `IXORA_MODELS`, `IXORA_ENDPOINTS` | Extra environment catalog entries, and OpenAI-compatible servers as environment providers. |
| `OLLAMA_HOST` | Ollama URL (default in the container: `http://host.docker.internal:11434`). |
| `IXORA_PROFILE` | Stack shape, `full` or `headless`. Set by `--profile` ([`profiles.md`](profiles.md)). |
| `IXORA_VERSION` | Image tag. Set by `ixora stack upgrade <version>`. |
| `IXORA_DB_ISOLATION` | `shared` puts every instance in one database. Unset means one database per instance. |
| `IXORA_API_PORT`, `DB_PORT` | Host ports for the first instance's API (default `18000`) and Postgres (default `15432`, on `127.0.0.1` only). |
| `IXORA_PUBLISH_ADDRESS` | Host address for the API and UI ports (default `127.0.0.1`). `0.0.0.0` opens them to other machines, which then need a TLS proxy in front. |

`ixora instances` and `ixora login` write their own keys; you do not set those by hand. The model keys above apply at restart; [`ixora models`](../runtime/models.md) changes providers, the catalog and the default model with no restart. [`../configuration.md`](../configuration.md) lists every key.

---

## See also

- [`../configuration.md`](../configuration.md): the files under `~/.ixora` and how settings reach the containers
- [`profiles.md`](profiles.md): the `full` and `headless` stack shapes, and packs per instance
- [`secrets.md`](secrets.md): keep `.env` values in the OS keyring
- [`systems.md`](systems.md): add and target instances
