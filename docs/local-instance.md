# Run Ixora locally

At the end of this page you have an Ixora instance running on your machine and the `ixora` CLI signed in to it as admin. We do it in two parts: start the instance with Docker or Podman, then register it with the CLI.

The CLI does not start, stop or configure a local instance. Each Ixora release ships a `compose.yaml` and an `example.env`, and you run them with your container tool. Every command on this page works with both Docker and Podman: where they differ, both are shown.

## What you need

- **Docker or Podman, with Compose.** Check with `docker compose version`, or `podman compose version`.
  - Podman needs a compose provider: `brew install podman-compose` on macOS, or `pip install podman-compose`.
  - On macOS, Podman runs in a VM. Create it once with `podman machine init`, then start it with `podman machine start`.
- **The GitHub CLI, signed in**, to download the release. Check with `gh auth status`; sign in with `gh auth login`.
- **The `ixora` CLI.** Check with `ixora --cli-version`. See [getting-started.md](getting-started.md#1-install-the-cli).
- **Free ports 8000, 3000 and 5432** on `127.0.0.1`, or other ports you choose in step 2.

## Part 1: start the instance

### 1. Download the release

List the releases, newest first:

```bash
gh release list -R ibmi-agi/ixora --limit 5
```

Download the two files of the one you want into a new folder (here `v1.0.0`):

```bash
mkdir -p ~/ixora && cd ~/ixora
gh release download v1.0.0 -R ibmi-agi/ixora -p compose.yaml -p example.env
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

The command prints the `DB_PASS` line. `.env` now holds a random Postgres password. To use other host ports, uncomment `IXORA_API_PORT`, `IXORA_UI_PORT` or `IXORA_DB_PORT` in the same file. Every other setting is listed in [Ixora's configuration reference](https://github.com/ibmi-agi/ixora/blob/main/docs/config.md#release-compose).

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

The API now answers at `http://127.0.0.1:8000` and the web UI at `http://127.0.0.1:3000`.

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
ixora instances add --id local --agentos-url http://127.0.0.1:8000 --invite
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

It reports the server healthy and you as `admin`. Next, give the instance a model and an IBM i connection: [getting-started.md](getting-started.md#3-choose-a-model).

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

Download the next release's `compose.yaml` over the old one, then pull and start:

```bash
gh release download v1.1.0 -R ibmi-agi/ixora -p compose.yaml --clobber
docker compose pull && docker compose up -d
```

The API migrates the database when it starts. Keep your `.env`.

## Back up and remove

The instance keeps its data in two volumes: `pgdata` (the database) and `ixora-data` (the vault key, generated on first start). Stored IBM i passwords, model keys and secrets cannot be read without the vault key, so back up both volumes together.

> **Warning:** `docker compose down -v` (or `podman compose down -v`) deletes both volumes: every session, connection and stored secret.

To forget the instance in the CLI, run `ixora instances remove local`.

## Next steps

- Add a model and an IBM i connection, then run an agent: [getting-started.md](getting-started.md#3-choose-a-model)
- Every instance command: [runtime/README.md](runtime/README.md)
- Something failed: [troubleshooting.md](troubleshooting.md#local-instance)
