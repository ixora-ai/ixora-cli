# Register (private preview)

During the private preview the ixora container images on `ghcr.io` are
private. Participants receive an **access token**; registering it once per
machine lets every image pull work.

```bash
ixora stack register                       # prompts for the token (masked)
ixora stack register --with-token < tok    # reads the token from stdin (automation)
```

There is deliberately **no** `register <token>` positional form — a token
pasted into a shell command lands in shell history, and a leaked preview
token is revoked for every participant at once.

## What it does

1. **Verifies** the token against `ghcr.io` (nothing is stored if the
   registry rejects it).
2. **Stores** the token — in the OS keyring when available (`.env` then holds
   only a `ref+keyring://GHCR_TOKEN` reference), otherwise as plaintext in
   `~/.ixora/.env` (mode 0600). The token is CLI-only: it is never passed to
   any container.
3. **Logs the container engine in** to `ghcr.io` so `docker compose pull`
   (and every implicit pull) works. The token is piped via stdin, never
   passed as an argument.
4. Prints where the token was stored and, when known, its expiry date.
   `ixora stack status` warns when the expiry is near.

You normally don't need to run it manually: `ixora stack install` and
`ixora stack upgrade` detect a missing registration and prompt for the token
inline. Run it directly to register before installing, to rotate to a new
token, or to repair a machine whose engine login was lost.

## Where the engine login lives

- **docker** — the standard store (`~/.docker/config.json` or your OS
  credential helper).
- **podman** — the CLI passes `--authfile ~/.docker/config.json` so the
  credential lands in the one file podman (as a documented fallback), the
  docker-compose provider, and podman-compose all read — and which survives
  reboots (podman's default authfile is on tmpfs on Linux). Podman's native
  store is refreshed too, so a stale `podman login ghcr.io` can't shadow the
  registered token.

If a pull still fails with "denied"/"unauthorized" after registering under
podman, log the docker CLI in once too: your compose provider may resolve
credentials on its own.

## Errors

| Symptom | Meaning | Fix |
|---|---|---|
| `ghcr.io rejected the token` at register | Token mistyped, expired, or revoked | Get the current token from your preview contact and re-run `ixora stack register` |
| `Registry denied access` during install/upgrade with a stored token | Token expired or was rotated | Same — re-register with the current token |
| `pulling images requires a registered access token` (no TTY) | Automation hit the gate | Pipe the token: `ixora stack register --with-token < token.txt` |
| Pull works on docker but not `podman compose` | Compose provider reads a different auth store | `docker login ghcr.io` once, or re-run `ixora stack register` |

Registering replaces any existing `ghcr.io` login for this OS user (you are
warned, and asked when interactive). `ixora stack uninstall --purge` removes
the stored token; the engine login is left in place — remove it yourself with
`docker logout ghcr.io` / `podman logout ghcr.io`.

## See also

- [`install.md`](install.md) — the install flow (prompts for registration when needed)
- [`secrets.md`](secrets.md) — how keyring references in `.env` work
