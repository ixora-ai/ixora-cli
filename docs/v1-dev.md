# v1-dev build (internal)

The `v1-dev` branch builds `ixora-v1`, a development build of the Ixora 1.0 CLI for internal testing. It installs beside the released `@ibm/ixora` 0.7.x and shares none of its state:

| | Released 0.7.x | v1-dev |
|---|---|---|
| Command | `ixora` | `ixora-v1` |
| npm package | `@ibm/ixora` | `@ibm/ixora-v1` (private, never published) |
| Config dir | `~/.ixora` | `~/.ixora-v1` |
| Compose project (containers, network, volumes) | `ixora` | `ixora-v1` |
| Host ports: API / DB / UI | 18000 / 15432 / 13000 | 38000 / 35432 / 33000 |
| OS keyring service | `ixora` | `ixora-v1` |

The build's version is `1.0.0-dev.0`. It runs 1.x images and `dev-<sha7>` images, and refuses 0.x images and `latest` (which stays at the last preview image).

The 1.x images run agno 3.1; `ixora-v1 instances info <id>` shows the instance's agno version on its `Build` line. This build's `roles`, `audit`, and `mcp add` commands, and its role-based `users` and `sa` commands, need an instance on an agno 3.1 image. An earlier `dev-<sha7>` image lacks the routes behind them.

## Install

### Testers: install the build

Every push to `v1-dev` publishes the built CLI to `ghcr.io/ibmi-agi/ixora-v1-cli:dev` (the `v1-cli.yml` workflow; each build is versioned `1.0.0-dev.<build>`). Testers install it with `scripts/install-cli.sh` in `ibmi-agi/ixora-v1-sandbox` and an access token with read access to that package; re-running the script updates to the latest build. They do not need access to this repo. The sandbox README covers the rest of their setup.

### Developers: build from source

Requirements: Node.js 22.15 or later, read access to `ibmi-agi/ixora-cli`. A local stack also needs Docker or Podman with Compose.

```sh
git clone https://github.com/ibmi-agi/ixora-cli.git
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

## Local v1 stack

The images are private on `ghcr.io`. v1 images are development builds tagged `dev-<sha7>`: the ixora repo's `docker-images.yml` workflow, run on its `v1-dev` branch, builds them. A push does not start the workflow; someone with write access to `ibmi-agi/ixora` dispatches it:

```sh
gh workflow run docker-images.yml --repo ibmi-agi/ixora --ref v1-dev
```

No `v1.x.y` release tag exists yet, so the version picker has nothing to offer; pass the tag.

1. Register a registry token, once. `stack register` also logs your container engine in to `ghcr.io`; the released CLI uses the same login.

   ```sh
   ixora-v1 stack register
   ```

2. Find the newest dev tag (the newest successful dispatched build, which can be older than the branch head):

   ```sh
   gh run list --repo ibmi-agi/ixora --workflow docker-images.yml --branch v1-dev \
     --status success --limit 1 --json headSha --jq '"dev-" + .[0].headSha[:7]'
   ```

3. Install:

   ```sh
   ixora-v1 stack install --image-version dev-<sha7>
   ```

The API listens on `http://localhost:38000`, the UI on `http://localhost:33000`, and Postgres on `127.0.0.1:35432`.

Move to a newer dev build:

```sh
ixora-v1 stack upgrade --image-version dev-<sha7>
```

Remove the v1 stack:

```sh
ixora-v1 stack uninstall --purge
```

This removes the `ixora-v1` containers, volumes and images, `~/.ixora-v1`, and the `ixora-v1` keyring entries. It leaves the released stack and the `ghcr.io` login in place. An image the released stack also uses (the Postgres image) is removed unless a released-stack container still exists (`ixora stack stop` removes them); the released stack's next start pulls it again.

## Differences from the release

- Usage lines, `--help`, and the `stack` commands the CLI's messages name say `ixora-v1`. Other commands its messages name are still `ixora …` (for example the `ixora instances add … --invite` line `users invite` prints); run them as `ixora-v1 …`.
- `ixora-v1 skills install` installs the same skills as the released CLI (`use-ixora`, `build-ibmi-agent`, under the same names), and their text says `ixora`.
- Workspace resource files import `@ibm/ixora/infra`, which resolves to the released package; this build's library is `@ibm/ixora-v1/infra`.
- `IXORA_V1_COMPOSE_PROJECT` overrides the compose project name. The released CLI's `IXORA_COMPOSE_PROJECT` is ignored.

## Cutover

At the 1.0 release, the values in `src/lib/flavor.ts` are renamed back to the released ones (`ixora`, `@ibm/ixora`, `~/.ixora`, compose project `ixora`, `IXORA_COMPOSE_PROJECT`, keyring `ixora`, ports 18000 / 15432 / 13000; its header lists the other files the cutover edits), the release replaces 0.7.9 as `@ibm/ixora`, and this page is removed. The released CLI reads `~/.ixora`, not `~/.ixora-v1`.
