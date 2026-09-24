# `ixora secrets`

Instance secrets are environment variables the instance needs, such as integration keys (`PARALLEL_API_KEY`, `SLACK_TOKEN`). The instance stores them encrypted in its vault, so an admin can set them on a remote instance without shell access.

Model provider keys are not secrets. Store them with [`ixora models providers add`](models.md#model-providers), which tests the key and applies it with no restart.

- All `secrets` commands need the admin role.
- Values are write-only. `list` shows names and dates; no command or API returns a value.
- **Changes apply when the instance restarts**: `ixora stack restart` for a local stack, or the operator's restart for a remote one.
- At startup, the instance exports each secret as an environment variable unless that variable is already set and non-empty. An explicit variable always wins.
- On a local stack, a key in `~/.ixora/.env` (set by `ixora stack install` or `ixora stack config set`) is already in the container's environment, so it wins over a secret with the same name.

Related commands:

- [`ixora stack secrets`](../stack/secrets.md) manages the OS keyring on the machine that runs the CLI.
- IBM i passwords belong to [connections](connections.md), not to secrets.

```bash
ixora secrets set <NAME> [--value-stdin]
ixora secrets list
ixora secrets remove <NAME>
```

`<NAME>` is an environment variable name: 2 to 64 upper-case letters, digits, and underscores, starting with a letter. The instance refuses names that configure Ixora itself, authentication, model providers or the network (`422 invalid_secret_name`):

- names starting with `IXORA_`, `DB_`, or `DATABASE_`;
- `JWT_VERIFICATION_KEY`, `JWT_JWKS_FILE`, and `OS_SECURITY_KEY`;
- model provider settings: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_ORG_ID`, `OPENAI_PROJECT_ID`, `GOOGLE_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_GENAI_USE_VERTEXAI` and `GOOGLE_GEMINI_BASE_URL`. The CLI refuses these before it prompts, with the `ixora models providers add` command to run instead;
- network settings, which change where the instance sends requests: `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`, `SSL_CERT_DIR` and `REQUESTS_CA_BUNDLE`. Set them in the instance environment.

---

## `set <NAME>`

```bash
ixora secrets set PARALLEL_API_KEY -i prod                           # masked prompt
printf '%s' "$SLACK_TOKEN" | ixora secrets set SLACK_TOKEN --value-stdin -i prod
```

```text
Success: Stored PARALLEL_API_KEY on prod. Restart the instance to apply it; a variable already set in the instance's environment takes precedence.
```

- Stores the value, replacing any earlier one.
- Without a terminal, pipe the value with `--value-stdin`. The CLI reads all of stdin and drops one trailing newline.
- No flag takes the value on the command line, where it would end up in shell history.
- A model provider setting is refused before the prompt:

  ```text
  Error: ANTHROPIC_API_KEY is a model provider setting and cannot be an instance secret. Add the provider with: ixora models providers add anthropic
  ```

---

## `list`

```text
$ ixora secrets list -i prod
  NAME                CREATED                UPDATED
 ─────────────────────────────────────────────────────────────────
  PARALLEL_API_KEY    2026-09-20T09:00:00Z   2026-09-23T10:22:05Z
```

`-o json` prints `{data: [{name, created_at, updated_at}]}`.

---

## `remove <NAME>`

```bash
ixora secrets remove SLACK_TOKEN -i prod
```

```text
Success: Removed SLACK_TOKEN on prod. Restart the instance to apply it.
```

- Deletes the secret from the vault.
- The running instance keeps the value in its environment until it restarts.
- An unknown name fails with `404 secret_not_found`.

---

## The vault key

The instance encrypts secrets, connection passwords and model provider keys with the key in its vault key file (`IXORA_VAULT_KEY_FILE`). A local stack keeps it at `~/.ixora/secrets/<id>.vault.key`, or `~/.ixora/secrets/shared.vault.key` when its instances share one database.

Back the file up. If it is missing while the vault holds secrets, the instance refuses to start. Ixora never generates a new key while secrets exist.
