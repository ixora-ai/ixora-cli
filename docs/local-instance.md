# Run Ixora locally

At the end of this page you have an Ixora instance running on your machine and the `ixora` CLI signed in to it as admin. A coding agent or the release's install script does this for you. The manual steps below them do the same in two parts: start the instance with Docker or Podman, then register it with the CLI.

The CLI does not start, stop or configure a local instance. Each Ixora release ships a `compose.yaml` and an `example.env`, and you run them with your container tool. Every command on this page works with both Docker and Podman: where they differ, both are shown.

> **Ran the 0.x preview?** Read the [preview-to-v1 cutover guide](https://github.com/ixora-ai/ixora/blob/main/docs/release-notes/v1.md) before you start. There is no in-place upgrade. Stop the preview stack, as the guide shows, before you start v1.

## Install with a coding agent

Paste this prompt into a coding agent, such as Claude Code, IBM Bob or Cursor:

```text
Set up Ixora on this machine. Download
https://github.com/ixora-ai/ixora/releases/latest/download/setup.md
with curl, read the whole file, and follow it exactly.
```

The agent follows [`setup.md`](https://github.com/ixora-ai/ixora/blob/main/deploy/setup.md): it installs this CLI, downloads the latest stable release into `~/ixora` and starts the instance. It then gives you the commands that create the admin and sign the CLI in. You type the admin password yourself.

## Install with one command

You need Docker Desktop or Podman Desktop, installed and running, and Node.js 22 or later. On Linux, Docker Engine with the Compose plugin or Podman with `docker-compose` also works.

Run the install script. It installs the latest stable release. To install another release, such as a prerelease, see [Ixora's configuration reference](https://github.com/ixora-ai/ixora/blob/main/docs/config.md#install-script).

macOS and Linux:

```bash
curl -fsSL https://github.com/ixora-ai/ixora/releases/latest/download/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://github.com/ixora-ai/ixora/releases/latest/download/install.ps1 | iex
```

The script asks for one thing: a password for the admin user, of at least 12 characters. It checks the container tool and the ports, installs this CLI with npm, downloads the release's `compose.yaml` and `example.env` into `~/ixora`, writes `.env` with a random database password, starts the instance, creates the admin and signs the CLI in. It does not install Docker or Podman, and it never overwrites an existing `.env`.

When it finishes, go to [Check it works](#check-it-works).

The same script upgrades the instance (`--upgrade`) and removes it (`--uninstall`, with `--purge` to also delete the data). Every flag is in [Ixora's configuration reference](https://github.com/ixora-ai/ixora/blob/main/docs/config.md#install-script).

## Manual setup

The install script runs the steps below for you. Use them to run each step yourself.

### What you need

- **Docker or Podman, with Compose.** Check with `docker compose version`, or `podman compose version`.
  - Podman needs the `docker-compose` binary as its compose provider. On macOS: `brew install docker-compose`. On Linux, install the release binary and enable the Podman socket:

    ```bash
    sudo curl -SL "https://github.com/docker/compose/releases/latest/download/docker-compose-linux-$(uname -m)" \
      -o /usr/local/bin/docker-compose
    sudo chmod +x /usr/local/bin/docker-compose
    systemctl --user enable --now podman.socket
    ```

  - On macOS, Podman runs in a VM. Create it once with `podman machine init`, then start it with `podman machine start`.
- **The GitHub CLI, signed in**, to download the release. Check with `gh auth status`; sign in with `gh auth login`.
- **The `ixora` CLI.** Check with `ixora --cli-version`. See [getting-started.md](getting-started.md#1-install-the-cli).
- **Free ports 18000, 13000 and 15432** on `127.0.0.1`, or other ports you choose in step 2.

## Part 1: start the instance

### 1. Download the release

List the releases, newest first:

```bash
gh release list -R ixora-ai/ixora --limit 5
```

Download the two files of the one you want into a new folder (here `v1.0.0`):

```bash
mkdir -p ~/ixora && cd ~/ixora
gh release download v1.0.0 -R ixora-ai/ixora -p compose.yaml -p example.env
```

The folder now holds `compose.yaml`, with that release's image tag already filled in, and `example.env`.

### 2. Set the database password

Copy the example settings file and set `DB_PASS`, the only required value:

```bash
cp example.env .env
sed -i.bak "s/^DB_PASS=$/DB_PASS=$(openssl rand -hex 24)/" .env && rm .env.bak
```

Check that the password is set:

```bash
grep '^DB_PASS=.' .env
```

The command prints the `DB_PASS` line. `.env` now holds a random Postgres password.

> **IBM Power (ppc64le):** the default Postgres image has no ppc64le build. Before the first start, add `IXORA_DB_IMAGE=ghcr.io/ixora-ai/ixora-db:<release tag>` to `.env`, for example `ghcr.io/ixora-ai/ixora-db:v1.0.0`. `example.env` has this line commented out.

To use other host ports, uncomment `IXORA_API_PORT`, `IXORA_UI_PORT` or `IXORA_DB_PORT` in the same file. Every other setting is listed in [Ixora's configuration reference](https://github.com/ixora-ai/ixora/blob/main/docs/config.md#release-compose).

### 3. Start it

Start the database, the API and the web UI:

```bash
docker compose up -d        # or: podman compose up -d
```

Wait until the `api` service shows `healthy`. The first start takes up to a minute:

```bash
docker compose ps           # or: podman compose ps
```

```text
NAME             SERVICE   STATUS
ixora-api-1      api       Up 40 seconds (healthy)
ixora-db-1       db        Up 50 seconds (healthy)
ixora-ui-1       ui        Up 10 seconds
```

The API now answers at `http://127.0.0.1:18000` and the web UI at `http://127.0.0.1:13000`.

## Part 2: connect the CLI

### 4. Create the first admin

Ask the API container for a one-time invite code:

```bash
docker compose exec api python -m auth invite admin --role admin
```

With Podman, run `podman compose exec api python -m auth invite admin --role admin`. The command prints a code that starts with `ixc_`. It expires in 72 hours.

### 5. Register the instance

Register the instance and redeem the code in one step:

```bash
ixora instances add --id local --agentos-url http://127.0.0.1:18000 --invite
```

Paste the code, then choose a password of at least 12 characters. The CLI stores your sign-in key, in the OS keyring when one is available.

## Check it works

List your instances:

```bash
ixora instances list
```

`local` shows `LOCATION` `local` and `USER` `admin · admin`. Then check the server:

```bash
ixora status
```

It reports the server healthy and you as `admin`. Next, give the instance a model and a database connection: [getting-started.md](getting-started.md#3-choose-a-model).

## Everyday commands

Run these in the folder that holds `compose.yaml`. With Podman, replace `docker compose` with `podman compose`.

| Task | Command |
|---|---|
| Status | `docker compose ps` |
| API logs | `docker compose logs -f api` |
| Stop | `docker compose down` |
| Start again | `docker compose up -d` |
| Restart the API after editing `.env` | `docker compose up -d api` |

`docker compose restart` keeps the old environment, so use `up -d` after a change to `.env`.

## Upgrade

1. Back up both volumes first ([Back up and restore](#back-up-and-restore)). The API migrates the database when it starts, and an older image may not read a migrated database.
2. Download the next release's `compose.yaml` over the old one, then pull and start:

   ```bash
   gh release download v1.1.0 -R ixora-ai/ixora -p compose.yaml --clobber
   docker compose pull && docker compose up -d
   ```

Keep your `.env`.

## Back up and restore

The instance keeps its data in two volumes: `db-data` (the database) and `ixora-data` (the vault key, generated on first start). Docker and Podman prefix each with the project name, so their full names are `ixora_db-data` and `ixora_ixora-data`; `docker volume ls` (or `podman volume ls`) lists them. Stored connection passwords, model keys and secrets cannot be read without the vault key, so back up and restore both volumes together.

Back up, with the instance stopped. Each command writes one archive to the current folder:

```bash
docker compose stop
docker run --rm -v ixora_db-data:/v -v "$PWD":/b alpine tar czf /b/db-data.tgz -C /v .
docker run --rm -v ixora_ixora-data:/v -v "$PWD":/b alpine tar czf /b/ixora-data.tgz -C /v .
docker compose start
```

Restore both archives from the same backup, with the instance stopped. Each command empties the volume, then unpacks the archive into it:

```bash
docker compose stop
docker run --rm -v ixora_db-data:/v -v "$PWD":/b alpine sh -c 'find /v -mindepth 1 -delete && tar xzf /b/db-data.tgz -C /v'
docker run --rm -v ixora_ixora-data:/v -v "$PWD":/b alpine sh -c 'find /v -mindepth 1 -delete && tar xzf /b/ixora-data.tgz -C /v'
docker compose up -d
```

With Podman, write `podman compose` and `podman run`, and use the full image name `docker.io/library/alpine`. On a Linux host with SELinux enforcing, write the folder mount as `"$PWD":/b:z`.

> **Warning:** `docker compose down -v` (or `podman compose down -v`) deletes both volumes: every session, connection and stored secret.

To forget the instance in the CLI, run `ixora instances remove local`.

## Next steps

- Add a model and a database connection, then apply and run an agent: [getting-started.md](getting-started.md#3-choose-a-model)
- Every instance command: [runtime/README.md](runtime/README.md)
- Something failed: [troubleshooting.md](troubleshooting.md#local-instance)
