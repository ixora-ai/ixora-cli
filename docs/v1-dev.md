# v1-dev build (internal)

The `v1-dev` branch builds `ixora-v1`, a development build of the Ixora 1.0 CLI for internal testing. It installs beside the released `@ibm/ixora` 0.7.x and shares none of its state:

| | Released 0.7.x | v1-dev |
|---|---|---|
| Command | `ixora` | `ixora-v1` |
| npm package | `@ibm/ixora` | `@ibm/ixora-v1` (private, never published) |
| Config dir | `~/.ixora` | `~/.ixora-v1` |
| OS keyring service | `ixora` | `ixora-v1` |

The build's version is `1.0.0-dev.0`. It warns when the instance it talks to runs a 0.x image.

The 1.x images run agno 3.1; `ixora-v1 instances info <id>` shows the instance's agno version on its `Build` line. This build's `roles`, `audit`, and `mcp add` commands, and its role-based `users` and `sa` commands, need an instance on an agno 3.1 image. An earlier `dev-<sha7>` image lacks the routes behind them.

## Install

### Testers: install the build

Every push to `v1-dev` publishes the built CLI to `ghcr.io/ixora-ai/ixora-v1-cli:dev` (the `v1-cli.yml` workflow; each build is versioned `1.0.0-dev.<build>`). Testers install it with `scripts/install-cli.sh` in `ixora-ai/ixora-v1-sandbox` and an access token with read access to that package; re-running the script updates to the latest build. They do not need access to this repo. The sandbox README covers the rest of their setup.

### Developers: build from source

Requirements: Node.js 22.15 or later, read access to `ixora-ai/ixora-cli`. A local instance also needs Docker or Podman with Compose.

```sh
git clone https://github.com/ixora-ai/ixora-cli.git
cd ixora-cli
git checkout v1-dev
npm ci
npm run build
npm link                 # puts ixora-v1 on your PATH
ixora-v1 --cli-version   # 1.0.0-dev.0
```

`npm link` does not replace a global `@ibm/ixora`: the package names differ.

Update:

```sh
git pull && npm run build
```

Run `npm ci` before the build when `package-lock.json` changed.

Remove:

```sh
npm unlink -g @ibm/ixora-v1
```

### Run either CLI as `ixora`

`ixora-use`, installed with this build (`npm link` or the testers' `install-cli.sh`), makes the plain `ixora` command run either the released CLI or this build. The choice is one symlink, `~/.local/bin/ixora`, so it holds in every directory and for every caller (terminals, editors, coding agents, scripts), applies to open sessions at once, and adds nothing to the CLI's startup.

The link must be the only `ixora` on PATH: nested login shells (tmux, `zsh -l`) and `nvm use` can put nvm's bin directory ahead of `~/.local/bin`. The released CLI therefore moves out of nvm into an npm prefix of its own. Set up once, with `~/.local/bin` on PATH:

```sh
ls -d ~/.nvm/versions/node/*/lib/node_modules/@ibm/ixora   # for each Node version listed:
nvm exec <version> npm uninstall -g @ibm/ixora               # without nvm: npm uninstall -g @ibm/ixora
npm install -g --prefix ~/.local/share/ixora-released @ibm/ixora
ixora-use v1
```

The v1 sandbox's `scripts/setup.sh` does this for testers: it moves the active Node version's released CLI and names any other.

| Command | Effect |
|---|---|
| `ixora-use v1` | `ixora` runs the `ixora-v1` on PATH now. A later `npm link` under the same Node version is followed without switching again. |
| `ixora-use released` | `ixora` runs `~/.local/share/ixora-released/bin/ixora`. |
| `ixora-use` | Prints what `ixora` runs and its version, and warns about any other `ixora` on PATH. |

`ixora-v1` still runs this build by name. Update the released CLI with `npm install -g --prefix ~/.local/share/ixora-released @ibm/ixora@latest`; a plain `npm install -g @ibm/ixora` puts a second `ixora` on PATH.

Remove, also at the cutover:

```sh
rm -rf ~/.local/bin/ixora ~/.local/share/ixora-released
npm install -g @ibm/ixora
```

## Join the internal instance

The shared v1 instance runs at `https://ixora-v1.up.railway.app`.

1. An admin of the instance invites you. The code expires in 72 hours; `ixora-v1 users reset devuser` issues a new one.

   ```sh
   ixora-v1 users invite devuser              # the default role; add --role <role> for another, such as admin
   ```

   The command prints a one-time code and the `instances add` line that redeems it.

2. Redeem the code. The admin's output prints this line with `ixora`; run it with `ixora-v1`. You type the code, then choose your password, at masked prompts.

   ```sh
   ixora-v1 instances add --id railway --agentos-url https://ixora-v1.up.railway.app --invite
   ```

3. Store an IBM i connection. The CLI shows the Mapepire server's TLS certificate for you to trust and prompts for the password. Your first connection becomes your default.

   ```sh
   ixora-v1 connections add --host acmedev.example.com --user DEVUSER
   ```

4. Run an agent:

   ```sh
   ixora-v1 agents list
   ixora-v1 agents run <agent_id> 'What OS version is this IBM i running?'
   ```

With more than one instance configured, add `-i railway` to a command or set a default: `ixora-v1 instances default railway`.

## Local v1 instance

The CLI does not start a local instance: you run the release compose file with Docker or Podman ([local-instance.md](local-instance.md)). Until a `v1.x.y` release exists, take the compose file from the ixora `v1-dev` branch and pin a development image. The images are private on `ghcr.io`, tagged `dev-<sha7>`, and built when someone with write access dispatches the ixora `docker-images.yml` workflow on `v1-dev`:

```sh
gh workflow run docker-images.yml --repo ixora-ai/ixora --ref v1-dev
```

1. Log your container engine in to `ghcr.io` with a token that can read packages:

   ```sh
   gh auth token | docker login ghcr.io -u "$(gh api user -q .login)" --password-stdin   # or: podman login
   ```

2. Download the compose file and the example settings:

   ```sh
   mkdir -p ~/ixora-v1 && cd ~/ixora-v1
   for f in compose.yaml example.env; do
     gh api "repos/ixora-ai/ixora/contents/deploy/$f?ref=v1-dev" -H 'Accept: application/vnd.github.raw' > "$f"
   done
   cp example.env .env
   ```

3. Find the newest dev tag (the newest successful dispatched build, which can be older than the branch head):

   ```sh
   gh run list --repo ixora-ai/ixora --workflow docker-images.yml --branch v1-dev \
     --status success --limit 1 --json headSha --jq '"dev-" + .[0].headSha[:7]'
   ```

4. In `.env`, set `DB_PASS` and `IXORA_VERSION=dev-<sha7>`. If another process holds port 8000, 3000 or 5432, also set `IXORA_API_PORT`, `IXORA_UI_PORT` and `IXORA_DB_PORT`.

5. Start it, create the first admin, and register it, as in [local-instance.md](local-instance.md#3-start-it):

   ```sh
   docker compose up -d                                              # or: podman compose up -d
   docker compose exec api python -m auth invite admin --role admin
   ixora-v1 instances add --id local --agentos-url http://127.0.0.1:18000 --invite
   ```

Move to a newer dev build by changing `IXORA_VERSION`, then `docker compose pull && docker compose up -d`. Remove it with `docker compose down -v`, which deletes its data.

## Differences from the release

- Usage lines, `--help`, and most commands the CLI's messages name say `ixora-v1`. Other commands its messages name are still `ixora …` (for example the `ixora instances add … --invite` line `users invite` prints); run them as `ixora-v1 …`.
- `ixora-v1 skills install` installs the same skills as the released CLI (`use-ixora`, `build-ibmi-agent`, under the same names), and their text says `ixora`.

## Cutover

At the 1.0 release, the values in `src/lib/flavor.ts` are renamed back to the released ones (`ixora`, `@ibm/ixora`, `~/.ixora`, keyring `ixora`; its header lists the other files the cutover edits), the release replaces 0.7.9 as `@ibm/ixora`, and this page is removed. The released CLI reads `~/.ixora`, not `~/.ixora-v1`.
