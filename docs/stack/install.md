# `ixora stack install`

First-time setup of a local stack. It asks a few questions, writes `~/.ixora/`, creates the instance's vault key and bootstrap admin sign-in key, pulls the images, starts the stack, and sets up the model provider and default model through the instance's API. It does not ask for IBM i credentials: add an IBM i connection after the stack is up.

```bash
ixora stack install
```

## Before you run it

- Docker or Podman is installed and running. Check with `docker info` or `podman info`.
- You have an API key for your model provider. Ollama needs none; an OpenAI-compatible server needs one only when it requires auth.
- If the images on `ghcr.io` need a registry token, have it ready. Install asks for it when it is missing; see [register.md](register.md).

## Options

| Option | Effect |
|---|---|
| `--packs <ids>` | Skip the pack picker: comma-separated pack ids, or `all`. An unknown id stops the install. |
| `--image-version <tag>` | Skip the version prompt and use this tag (`v` prefix optional). It must be in the CLI's major. |
| `--runtime <docker\|podman>` | Use this container engine instead of detecting one. |
| `--no-pull` | Skip the registry check and `compose pull`. |

The model provider, its API key and the display name are always prompted; install has no unattended mode. `--profile` is accepted but ignored: install always builds the `full` profile. Switch later with `ixora stack start --profile headless`.

A CLI runs images of its own major only: a 1.x CLI installs 1.x images. Before any prompt, install refuses when `--image-version` or the `IXORA_VERSION` already pinned in `~/.ixora/.env` is outside the CLI's major, and prints a link to the cutover guide. A 0.x CLI does not check.

## What it asks

1. **Reconfigure or Cancel**, only when `~/.ixora/docker-compose.yml` exists. A `~/.ixora/` created by `ixora stack register` alone does not count.
2. **Registry token**, only when the images need one and none is stored. Skipped with `--no-pull`.
3. **Model provider** and its settings (below).
4. **Display name** of the instance, shown in the UI and in `ixora instances`. Default: `default`, or the current name when reconfiguring.
5. **Image version**, chosen from the release tags of `ghcr.io/ibmi-agi/ixora-api` in the CLI's major, newest first. The newest is selected; the current tag is marked `(current)`. When the tag list cannot be fetched (install warns) or holds no tag in the CLI's major, install keeps the current `IXORA_VERSION` when it is a concrete tag. Otherwise it stops with `No image version to install. Pass one: ixora stack install --image-version <tag>`. When the registry denies access, install stops and tells you to run `ixora stack register`, unless `--no-pull` is set.
6. **Packs** (below).

The container engine is detected, not asked. The order is: `--runtime`, then `IXORA_RUNTIME` in `~/.ixora/.env`, then `docker compose`, `podman compose`, and legacy `docker-compose`. The choice is saved as `IXORA_RUNTIME`, and every later command uses it. This matters on a machine with both engines installed.

### Model provider

Install sets up one model provider and makes one model the instance's **default model**: every agent, team member and team leader runs it unless something names another. Nothing of it goes to `~/.ixora/.env` except Ollama's URL. Once the stack is healthy, install signs in as `admin` and applies the choice through the instance's API, as these commands would:

1. `ixora models providers add`: the provider and its key. The instance tests the key and keeps it encrypted in its vault.
2. `ixora models add`: the model, into the catalog.
3. `ixora models default`: the model, as the default.

| Provider | Default model | Install also asks for |
|---|---|---|
| Anthropic (recommended) | `anthropic:claude-sonnet-4-6` | The API key |
| OpenAI | `openai:gpt-4o` | The API key |
| OpenAI-compatible | `<provider name>:<model name you enter>` | Provider name (default `local`), base URL, model name, API key (optional) |
| Google | `google:gemini-2.5-pro` | The API key |
| Custom | `<provider>:<model name you enter>` | The provider (DeepSeek, xAI, Together, …), model name, API key |
| Ollama | `ollama:llama3.1` | Ollama URL, model name. No key. |

- **OpenAI-compatible**: the base URL defaults to `http://host.docker.internal:8000/v1`. The name is the model-ID prefix and follows the [provider name rules](../runtime/models.md#names): an agno provider name such as `vllm` or `ollama` is refused.
- **Custom**: one of agno's providers that takes one API key, a [custom API provider](../runtime/models.md#custom-api-providers). Choose it from the list, type the model ID, then the key; the prompt names the variable agno reads it from: `API key for deepseek (DEEPSEEK_API_KEY)`. Install asks before the stack is up, so the list is the CLI's copy of the platform's; `ixora models providers add` lists the instance's own.
- **Ollama**: the URL defaults to `http://host.docker.internal:11434`. On Linux, use the host's IP address, for example `http://172.17.0.1:11434`. Install writes it to `.env` as `OLLAMA_HOST`; agno reaches Ollama through it. No provider is stored.
- Install checks that an Ollama or OpenAI-compatible URL answers. A failed check prints a warning; the install continues.
- If the instance refuses a step (a rejected key, an unreachable server), install prints the reason and the commands that finish the job, then exits `0`: the stack is up. For example:

  ```text
  Warning: The stack is up, but its model is not set: Provider 'anthropic' refused the key (authentication_error)
    Finish with:
      ixora models providers add anthropic
      ixora models default anthropic:claude-sonnet-4-6
  ```

- Change the provider, the model or the default later with [`ixora models`](../runtime/models.md), with no restart.
- A provider that needs more than a key (AWS Bedrock, Azure OpenAI, Vertex AI): reach it through an OpenAI-compatible server, such as a LiteLLM proxy, and choose **OpenAI-compatible**.

### Packs

A *pack* is a bundle of agents, teams and knowledge bases declared by the API image. Install reads the image's pack list and opens a picker with every pack checked.

- **Keep all checked** (the default): no profile file is written, and packs added by later images load automatically.
- **Uncheck some**: the selection is written to `~/.ixora/profiles/default.yaml`, and only those packs load.
- **Uncheck all**: install warns `No packs selected — enabling all packs.` and enables every pack.

Pack selection chooses what the API *loads*. The stack profile (`--profile full|headless`) chooses which *containers* run. See [profiles.md](profiles.md).

## What gets written

```text
~/.ixora/
  .env                        IXORA_PROFILE, IXORA_VERSION, IXORA_RUNTIME, DB_PASS, OLLAMA_HOST
                              (Ollama only), and the bootstrap sign-in key (mode 0600)
  ixora-systems.yaml          the `default` stack instance
  docker-compose.yml          generated from the settings above
  api.env                     generated from .env
  secrets/default.vault.key   the instance's vault key; back it up
  profiles/default.yaml       only when you chose a subset of packs
  manifest.cache.json         the image's pack list
```

File formats: [configuration.md](../configuration.md).

## Auth and the vault key

Every stack instance runs with token auth (`IXORA_AUTH=token`). The generated compose file sets it on the container, so `ixora stack config set` cannot turn it off. Before an instance's first start, the CLI creates two keys for it. Every later start and restart creates a key only when it is missing.

- **Bootstrap sign-in key.** An `ixp_…` key for the `admin` user, stored as `SYSTEM_<ID>_AGENTOS_KEY`: in the OS keyring when one is usable, else in `.env` as plaintext, with a warning.
  - Runtime commands exchange it for 15-minute access tokens, so the machine that installed the stack needs no `ixora login`. See [runtime/access.md](../runtime/access.md#credentials).
  - The container receives only its SHA-256 (`IXORA_ADMIN_TOKEN_SHA256`). At boot the API creates the `admin` user with that key. The key does not expire.
  - A value that is not a well-formed `ixp_` key can never sign in, so the next start replaces it. After `ixora logout` removes the key, `ixora stack restart` creates a new one.
- **Vault key.** 32 random bytes in `~/.ixora/secrets/<id>.vault.key`.
  - It is mounted read-only in the container at `/run/secrets/ixora-vault.key` (`IXORA_VAULT_KEY_FILE`).
  - The API encrypts the IBM i passwords you store with `ixora connections add`, and the instance secrets you store with `ixora secrets`, under this key.
  - The file is mode `0644` so the container's user can read it through the bind mount. The `secrets/` directory is `0700`, so other host users cannot.
  - With `IXORA_DB_ISOLATION=shared`, every instance uses one database and so mounts one key: `~/.ixora/secrets/shared.vault.key`.
  - The key is not in any database backup. Back it up. If the file is lost, the next start creates a new key, and the API refuses to start because that key cannot decrypt the stored secrets. Restore the file from your backup.

## What it does, in order

1. Refuse an image version outside the CLI's major (above).
2. Detect the container engine and check that it is running.
3. If `~/.ixora/docker-compose.yml` exists, offer Reconfigure or Cancel.
4. Check registry access, unless `--no-pull`.
5. Ask for the model provider, display name and image version.
6. Write `~/.ixora/.env` (mode `0600`) and save `IXORA_RUNTIME`. A new install (no `DB_PASS` in `.env` and no `ixora_pgdata` volume) also gets a random `DB_PASS`, the Postgres password. An existing volume keeps the password it was created with: with no `DB_PASS` that is the image default, and install stops ([The database uses the default password](../troubleshooting.md#the-database-uses-the-default-password)).
7. Read the pack list from the image, run the pack picker, and write `profiles/default.yaml` for a subset.
8. Write the `default` instance to `ixora-systems.yaml`.
9. Create the vault key and bootstrap sign-in key if missing, then write `docker-compose.yml` and `api.env`.
10. Pull the images, unless `--no-pull`.
11. Start the `full` profile with `compose up -d --remove-orphans`.
12. Wait up to 30 seconds for `api-default` to report healthy.
13. Print the running banner.
14. Store the model provider, add the model and make it the default, through the instance's API with the bootstrap sign-in key (above).
15. Print the next step.

If the API does not become healthy, install prints the cause and `Error: ixora is not running — the API container did not become healthy`, then exits `2`. The files from steps 6 to 9 stay in place. Fix the cause (`ixora stack logs api-default` shows it), then run `ixora stack start`.

Output on success:

```text
==> ixora is running!
  Stack:   full
  UI:      http://localhost:13000   (run `ixora ui` to open it signed in)
  API:     http://localhost:18000
  MCP:     http://localhost:18000/mcp

==> ixora CLI usage:
  Manage with:     ixora stack ...
  Talk to AgentOS: ixora agents|teams|workflows|traces|sessions|knowledge ...

  Config dir:      /Users/<you>/.ixora

==> Setting up the model...
==> Added model provider anthropic
==> Default model: anthropic:claude-sonnet-4-6

==> Next, add an IBM i connection:
  ixora connections add --host <host> --user <USER>
```

## After install

1. Add an IBM i connection. The command prompts for the password and asks you to trust the server's TLS certificate. See [runtime/connections.md](../runtime/connections.md).

   ```bash
   ixora connections add --host acmedev.example.com --user DEVUSER
   ```

2. Open the web UI signed in as `admin`:

   ```bash
   ixora ui
   ```

3. Confirm who the CLI runs as. The output shows `User: admin` and `Role: admin`.

   ```bash
   ixora whoami
   ```

## Reconfigure or start over

Run `ixora stack install` again and pick **Reconfigure**. The display name defaults to the current one. For a built-in or custom provider, press Enter at the API key prompt to keep the key the instance has.

- Kept: the bootstrap sign-in key, the vault key, the stored connections and providers, `IXORA_API_PORT`, and every `.env` key that install does not manage. That includes provider keys and model settings an earlier install wrote to `.env` (`ANTHROPIC_API_KEY`, `IXORA_AGENT_MODEL`, `IXORA_ENDPOINTS`, …): the instance still reads them as [environment providers](../runtime/models.md#environment-providers) and its environment default. A default set through the API wins over `IXORA_AGENT_MODEL`.
- Rewritten: `IXORA_VERSION`, and `OLLAMA_HOST` when you choose Ollama. `IXORA_PROFILE` goes back to `full`.
- Applied through the API: the chosen provider (added, or updated when it is already stored; used as is when the instance environment sets it), the model and the default. A key typed for a provider the environment sets is not stored: install warns and prints how to change the key in `.env`, or how to move the provider to the API.

To start over, delete everything, then install again:

```bash
ixora stack uninstall --purge
ixora stack install
```

`--purge` deletes the containers, images, volumes and `~/.ixora`, including the vault keys and the bootstrap key, and the keyring entries `.env` refers to.

## See also

- [profiles.md](profiles.md): `full` or `headless`
- [systems.md](systems.md): add more stack instances
- [lifecycle.md](lifecycle.md): start, stop, restart, upgrade
- [../troubleshooting.md](../troubleshooting.md#installation): install failures
