# `ixora stack register`

The Ixora images on `ghcr.io` are private. You pull them with a **registry token** from your Ixora contact. Register the token once per machine; every later image pull uses it.

```bash
ixora stack register                       # prompts for the token (masked)
ixora stack register --with-token < tok    # reads the token from stdin
```

The token is never accepted as an argument. A token typed on the command line lands in shell history, and a leaked token is revoked for everyone who uses it.

You rarely need to run this yourself. `ixora stack install` and `ixora stack upgrade` detect a missing registration and ask for the token. Run `register` directly to register before installing, to switch to a new token, or to repair a lost engine login.

## What it does

1. **Verifies** the token against `ghcr.io`. Nothing is stored if the registry rejects it.
2. **Stores** the token in the OS keyring when one is available; `.env` then holds only the reference `ref+keyring://GHCR_TOKEN`. Without a keyring, the token is stored in plain text in `~/.ixora/.env` (mode `0600`). The token is never passed to a container.
3. **Logs the container engine in** to `ghcr.io`, so `compose pull` and every implicit pull work. The token goes to the engine on stdin, never as an argument.
4. **Prints** `Registered the registry token`, then where the token is stored and, when GitHub reports it, the expiry date. `ixora stack status` warns from 14 days before the expiry.

If `ghcr.io` already has a login that `register` did not create, `register` warns that it will replace it and, in a terminal, asks first.

## Where the engine login is stored

- **Docker**: the standard store, `~/.docker/config.json` or your credential helper.
- **Podman**: the CLI writes the login to `~/.docker/config.json` (`--authfile`). Every pull path reads that file: Podman itself, the docker-compose provider, and podman-compose. It also survives a reboot, unlike Podman's default auth file on Linux. Podman's own store is refreshed too, so an old `podman login ghcr.io` cannot override the new token.

If a pull under Podman still fails with `denied` or `unauthorized` after registering, run `docker login ghcr.io` once: your compose provider may read credentials from its own store.

## Errors

| Message | Meaning | Fix |
|---|---|---|
| `ghcr.io rejected the token (HTTP <status>)` | The token is mistyped, expired or revoked | Get the current token and run `ixora stack register` again |
| `Registry denied access — the registry token may have expired or been revoked` (install or upgrade) | The stored token expired or was replaced | Same as above |
| `ghcr.io login failed — the stored registry token may have expired or been revoked` | The engine rejected the stored token | Same as above |
| `The Ixora images are private; a registry token is required to pull them.` | No terminal to prompt in | Pipe the token: `ixora stack register --with-token < token.txt` |
| `Could not reach ghcr.io` | Network problem; nothing was stored (exit `2`) | Check the network and run `ixora stack register` again |
| `docker login ghcr.io failed` or `podman login ghcr.io failed` | The token is stored, but the engine login failed (exit `2`) | Run `ixora stack register` again |
| Pull works with Docker but not with `podman compose` | The compose provider reads another auth store | Run `docker login ghcr.io` once, or `ixora stack register` again |

## Removing the token

`ixora stack uninstall --purge` removes the stored token, with every other keyring entry `.env` refers to. It leaves the engine's `ghcr.io` login in place; remove that with `docker logout ghcr.io` or `podman logout ghcr.io`.

## See also

- [install.md](install.md): the install flow, which asks for the token when needed
- [secrets.md](secrets.md): keyring references in `.env`
