# `ixora secrets`

Instance secrets are environment variables the instance needs, such as model provider API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `WATSONX_APIKEY`). The instance stores them encrypted in its vault, so an admin can set them on a remote instance without shell access.

- All `secrets` commands need the admin role.
- Values are write-only. `list` shows names and dates; no command or API returns a value.
- **Changes apply when the instance restarts**: `ixora stack restart` for a local stack, or the operator's restart for a remote one.
- At startup, the instance exports each secret as an environment variable unless that variable is already set and non-empty. An explicit variable always wins.
- On a local stack, a provider key in `~/.ixora/.env` (set by `ixora stack install` or `ixora stack config set`) is already in the container's environment, so it wins over a secret with the same name.

Related commands:

- [`ixora stack secrets`](../stack/secrets.md) manages the OS keyring on the machine that runs the CLI.
- IBM i passwords belong to [connections](connections.md), not to secrets.

```bash
ixora secrets set <NAME> [--value-stdin]
ixora secrets list
ixora secrets remove <NAME>
```

`<NAME>` is an environment variable name: 2 to 64 upper-case letters, digits, and underscores, starting with a letter. The instance refuses names that configure Ixora itself or authentication (`422 invalid_secret_name`):

- names starting with `IXORA_`, `DB_`, or `DATABASE_`;
- `JWT_VERIFICATION_KEY`, `JWT_JWKS_FILE`, and `OS_SECURITY_KEY`.

---

## `set <NAME>`

```bash
ixora secrets set ANTHROPIC_API_KEY -i prod                          # masked prompt
printf '%s' "$OPENAI_API_KEY" | ixora secrets set OPENAI_API_KEY --value-stdin -i prod
```

```text
Success: Stored ANTHROPIC_API_KEY on prod. Restart the instance to apply it; a variable already set in the instance's environment takes precedence.
```

- Stores the value, replacing any earlier one.
- Without a terminal, pipe the value with `--value-stdin`. The CLI reads all of stdin and drops one trailing newline.
- No flag takes the value on the command line, where it would end up in shell history.

---

## `list`

```text
$ ixora secrets list -i prod
  NAME                CREATED                UPDATED
 ─────────────────────────────────────────────────────────────────
  ANTHROPIC_API_KEY   2026-09-20T09:00:00Z   2026-09-23T10:22:05Z
```

`-o json` prints `{data: [{name, created_at, updated_at}]}`.

---

## `remove <NAME>`

```bash
ixora secrets remove OPENAI_API_KEY -i prod
```

```text
Success: Removed OPENAI_API_KEY on prod. Restart the instance to apply it.
```

- Deletes the secret from the vault.
- The running instance keeps the value in its environment until it restarts.
- An unknown name fails with `404 secret_not_found`.

---

## The vault key

The instance encrypts secrets and connection passwords with the key in its vault key file (`IXORA_VAULT_KEY_FILE`). A local stack keeps it at `~/.ixora/secrets/<id>.vault.key`, or `~/.ixora/secrets/shared.vault.key` when its instances share one database.

Back the file up. If it is missing while the vault holds secrets, the instance refuses to start. Ixora never generates a new key while secrets exist.
