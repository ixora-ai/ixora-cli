# `ixora stack install`

First-time interactive setup. Detects your container runtime, asks for a model provider, writes `~/.ixora/`, pulls images, and starts the stack. It never asks for IBM i credentials: once the stack is up, you add IBM i sign-ons to it with `ixora connections add`.

```bash
ixora stack install
```

If a previous install's `~/.ixora/docker-compose.yml` exists, you're offered **Reconfigure** (re-run the prompts with current values as defaults) or **Cancel**. Running [`ixora stack register`](register.md) first doesn't trigger this — it creates `~/.ixora/` without installing.

---

## What it asks

### 0. Preview registration (when needed)
If the images require a private-preview access token and this machine has not
registered one, install prompts for it inline (see [`register.md`](register.md)).
Skipped with `--no-pull`.

### 1. Container runtime
Auto-detected from PATH. Checks in order:
1. `docker compose` (v2)
2. `podman compose`
3. legacy `docker-compose` (v1)

Force a choice with `--runtime docker` or `--runtime podman`. The chosen
runtime is recorded as `IXORA_RUNTIME` in `~/.ixora/.env` and reused by every
later command (including the AgentOS runtime commands), so a machine with both
docker and podman installed keeps targeting the runtime the stack runs under.

### 2. Model provider

Install configures a single **base model**, inherited by every agent, team
member, and team leader:

| Provider | Default model | API key required |
|---|---|---|
| **Anthropic** (recommended) | Claude Sonnet 4.6 | yes |
| **OpenAI** | GPT-4o | yes |
| **Google** | Gemini 2.5 Pro | yes |
| **Ollama** | llama3.1 | no — runs locally |
| **OpenAI-compatible** | you specify | endpoint + key |
| **Custom** | you specify | you specify the env var name |

Team-member and team-leader models are opt-in later, via
`ixora stack models set --team-member` / `--team-leader`.

For **Ollama**, the installer also asks for:
- URL (default `http://host.docker.internal:11434` — Linux users should override with `http://172.17.0.1:11434`)
- Model name (default `llama3.1`)

And tests connectivity before continuing.

### 3. Display name

Human-readable label for this instance — shown in the UI and `ixora instances`. Defaults to `default` (the instance id), or to the current name when reconfiguring.

### 4. Image version

Lists available release tags from `ghcr.io`. Defaults to the latest semver. If the registry can't be reached, falls back to `latest`. Override with `--image-version v0.1.2`.

### 5. Pack selection (per instance)

Which packs the API loads. An interactive multi-select **pack picker** lists every pack the image declares (bundles of agents/teams/workflows/knowledge), pre-checked all-on:

| Choice | Effect |
|---|---|
| Keep all checked (default) | The instance deploys every pack. No profile file is written, so packs added on future upgrades appear automatically. |
| Uncheck some | The subset is written to `~/.ixora/profiles/<id>.yaml` as a `packs:` list; only those packs load. |

Skip the picker with `--packs all` or `--packs <ids>` (comma-separated pack ids).

> **Pack selection ≠ stack profile.** This selects which *packs* (components) the API loads. `--profile full|headless` selects which *containers* run. See [`profiles.md`](profiles.md).

---

## What gets written

```
~/.ixora/
  .env                  # API keys, IXORA_PROFILE, the instance's bootstrap sign-in key
  ixora-systems.yaml    # the new instance entry
  docker-compose.yml    # generated from your settings
  secrets/default.vault.key  # the instance's vault key — back it up
  profiles/<id>.yaml    # only when a subset of packs is selected
```

See [`../configuration.md`](../configuration.md) for the file formats.

---

## Auth and the vault key

Every stack instance runs with token auth (`IXORA_AUTH=token`); the generated
compose locks it, so `config set` can't turn it off. Before the first start the
CLI creates two things per instance, once, and never replaces them:

- **Bootstrap sign-in key** — `ixp_…`, stored in `.env` as
  `SYSTEM_<ID>_AGENTOS_KEY`. The runtime commands exchange it for short-lived
  access tokens automatically, so a laptop needs no sign-in (see
  [`runtime/access.md`](../runtime/access.md#credentials)). The container
  receives only its SHA-256 (`IXORA_ADMIN_TOKEN_SHA256`), from which the API
  creates the `admin` user at boot. Reconfiguring (`ixora stack install` again)
  keeps it. A value that is not a well-formed `ixp_` key can never
  authenticate, so the next start replaces it.
- **Vault key** — 32 random bytes in `~/.ixora/secrets/<id>.vault.key` (mode
  `0644`, so the container's `app` user can read it through the bind mount;
  directory `0700`, so other host users cannot), mounted read-only at
  `/run/secrets/ixora-vault.key` (`IXORA_VAULT_KEY_FILE`). Under
  `IXORA_DB_ISOLATION=shared` every instance shares one database, so they all
  mount one key, `~/.ixora/secrets/shared.vault.key`. The API encrypts the
  IBM i passwords you store with `ixora connections add` under this key. It is
  not in any database dump: back it up. Losing it loses the stored passwords
  (re-add the connections); the API refuses to start with a key that doesn't
  match what it has stored.

---

## What it does, in order

1. Detect / verify the container runtime.
2. Detect existing `~/.ixora/` → offer Reconfigure / Cancel.
3. Collect answers (steps 2–5 above).
4. Write `~/.ixora/.env` (mode `0600`) and `ixora-systems.yaml`.
5. Generate the instance's bootstrap sign-in key and vault key, then `docker-compose.yml` from the chosen `--profile` and instances list.
6. `docker pull` images (skip with `--no-pull`).
7. `docker compose up -d` to start everything.
8. Poll `/health` on each `api-<id>` for up to 30s.
9. Print the success banner with URLs — or, if the API container did not become healthy, print the failure and exit `2`. The files from steps 4–5 stay in place: fix the cause (`ixora stack logs api-default`) and run `ixora stack start`.

On success:

```
 ixora is running!

  Stack:   full
  UI:      http://localhost:13000
  API:     http://localhost:18000
  MCP:     http://localhost:18000/mcp

  Manage with:     ixora stack ...
  Talk to AgentOS: ixora agents|teams|workflows|traces|sessions|knowledge ...
  Config dir:  ~/.ixora

 Next, add an IBM i connection:
  ixora connections add --host <host> --user <USER>
```

---

## Reinstall / reconfigure

```bash
ixora stack install              # detects ~/.ixora — pick Reconfigure
ixora stack uninstall --purge    # nuke containers + volumes; rm -rf ~/.ixora for a fresh start
```

---

## Non-interactive install (CI)

```bash
ixora stack install \
  --runtime docker \
  --image-version v0.1.2
# install always provisions the full profile; switch with `ixora stack start --profile headless` afterward
```

The model provider's API key still has to be present somewhere — pre-seed `~/.ixora/.env` before running, and the installer will use those values as defaults (so the prompts only ask for what's missing).

---

## See also

- [`profiles.md`](profiles.md) — pick `full` / `headless`
- [`systems.md`](systems.md) — add more stack instances later
- [`lifecycle.md`](lifecycle.md) — start, stop, restart after install
- [`../troubleshooting.md`](../troubleshooting.md#installation) — failure modes during install
