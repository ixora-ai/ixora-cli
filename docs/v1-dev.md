# v1-dev build (internal)

The `v1-dev` branch builds `ixora-v1`, a development build of the Ixora 1.0 CLI for internal testing. It installs beside the released `@ibm/ixora` 0.7.x and shares none of its state:

| | Released 0.7.x | v1-dev |
|---|---|---|
| Command | `ixora` | `ixora-v1` |
| npm package | `@ibm/ixora` | `@ibm/ixora-v1` (private, never published) |
| Config dir | `~/.ixora` | `~/.ixora-v1` |
| Compose project (containers, network, volumes) | `ixora` | `ixora-v1` |
| Host ports: API / DB / UI | 18000 / 15432 / 13000 | 28000 / 25432 / 23000 |
| OS keyring service | `ixora` | `ixora-v1` |

The build's version is `1.0.0-dev.0`. It runs 1.x images and `dev-<sha7>` images, and refuses 0.x images.

## Install

Requirements: Node.js 22 or later, read access to `ibmi-agi/ixora-cli`. A local stack also needs Docker or Podman with Compose.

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

## Join the internal instance

The shared v1 instance runs at `https://ixora-v1.up.railway.app`.

1. An admin of the instance invites you. The code expires in 72 hours; `ixora-v1 users reset alice` issues a new one.

   ```sh
   ixora-v1 users invite alice                # add --role admin for an admin
   ```

   The command prints a one-time code and the `instances add` line that redeems it.

2. Redeem the code. The admin's output prints this line with `ixora`; run it with `ixora-v1`. You choose your password at the prompt (`--password-stdin` reads it from stdin).

   ```sh
   ixora-v1 instances add --id railway --agentos-url https://ixora-v1.up.railway.app --invite <code>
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

The images are private on `ghcr.io`. v1 images are development builds tagged `dev-<sha7>`: the ixora repo's `docker-images.yml` workflow, run on its `v1-dev` branch, builds them. No `v1.x.y` release tag exists yet, so the version picker has nothing to offer; pass the tag.

1. Register a registry token, once. `stack register` also logs your container engine in to `ghcr.io`; the released CLI uses the same login.

   ```sh
   ixora-v1 stack register
   ```

2. Find the newest dev tag:

   ```sh
   gh run list --repo ibmi-agi/ixora --workflow docker-images.yml --branch v1-dev \
     --status success --limit 1 --json headSha --jq '"dev-" + .[0].headSha[:7]'
   ```

3. Install:

   ```sh
   ixora-v1 stack install --image-version dev-<sha7>
   ```

The API listens on `http://localhost:28000`, the UI on `http://localhost:23000`, and Postgres on `127.0.0.1:25432`.

Move to a newer dev build:

```sh
ixora-v1 stack upgrade --image-version dev-<sha7>
```

Remove the v1 stack:

```sh
ixora-v1 stack uninstall --purge
```

This removes the `ixora-v1` containers, volumes and images, `~/.ixora-v1`, and the `ixora-v1` keyring entries. It leaves the released stack and the `ghcr.io` login in place. An image the released stack also uses (the Postgres image) is not removed while a released-stack container uses it.

## Differences from the release

- Most messages the CLI prints name commands as `ixora …` (for example `Run: ixora stack install`). On this build, run them as `ixora-v1 …`. Usage lines and `--help` say `ixora-v1`.
- `ixora-v1 skills install` installs the same skills as the released CLI (`use-ixora`, `build-ibmi-agent`, under the same names), and their text says `ixora`.
- Workspace resource files import `@ibm/ixora/infra`, which resolves to the released package; this build's library is `@ibm/ixora-v1/infra`.
- `IXORA_COMPOSE_PROJECT` still overrides the compose project name.

## Cutover

At the 1.0 release, the values in `src/lib/flavor.ts` are renamed back to the released ones (`ixora`, `@ibm/ixora`, `~/.ixora`, compose project `ixora`, keyring `ixora`, ports 18000 / 15432 / 13000), the release replaces 0.7.9 as `@ibm/ixora`, and this page is removed. The released CLI reads `~/.ixora`, not `~/.ixora-v1`.
