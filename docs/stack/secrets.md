# `ixora stack secrets`

Keeps `~/.ixora/.env` values in the operating system's credential store (macOS Keychain, Windows Credential Manager, Linux Secret Service) instead of plaintext.

```bash
ixora stack secrets            # same as `stack secrets status`
ixora stack secrets status
```

Four different places hold secrets:

| What | Where it lives | Command |
|---|---|---|
| `.env` values on the machine running the CLI | OS keyring, referenced from `.env` | `ixora stack config set <KEY> --secret` (this page) |
| Instance secrets, such as integration API keys | The instance's vault, encrypted | `ixora secrets set` ([`../runtime/secrets.md`](../runtime/secrets.md)) |
| Model provider keys stored on the instance | The instance's vault, with the provider | `ixora models providers add` ([`../runtime/models.md`](../runtime/models.md#model-providers)) |
| IBM i passwords | The instance's vault, with the connection | `ixora connections add` ([`../runtime/connections.md`](../runtime/connections.md)) |

---

## How references work

A `.env` value can be a **secret reference** instead of the value itself:

```env
MY_SERVICE_TOKEN='ref+keyring://MY_SERVICE_TOKEN'
```

On `stack start`, `restart`, and `upgrade`, the CLI resolves each reference in memory and passes the value to the containers through the compose process environment. The value never reaches a file, including the generated `api.env`.

If a reference cannot be resolved:

- A command that starts containers stops before any container starts. It names the key and the cause, and suggests `ixora stack secrets status`.
- Other commands (`stop`, `logs`, `status`) print a warning and continue.

Two backends:

| Backend | Form | Resolves by |
|---|---|---|
| `keyring` | `ref+keyring://<account>` | Reading the OS credential store, service `ixora` |
| `cmd` | `ref+cmd://<command>` | Running `<command>` in your shell; its output, without trailing newlines, is the value |

`ref+cmd://` works with any secret manager that prints a value, such as `op read …` or `vault kv get …`. When the command fails, the CLI reports only its exit code (`the command exited 1; run it yourself to see why`), never its output. The CLI never writes one; add it with `ixora stack config set` or `ixora stack config edit`.

### What the CLI stores in the keyring

- The registry token from `ixora stack register` ([`register.md`](register.md)).
- Each instance's credential, `SYSTEM_<ID>_AGENTOS_KEY`: the bootstrap sign-in key a stack instance gets on its first start, the sign-in key from `ixora login` or `ixora instances add`, and a token stored with `ixora instances add --agentos-key`. `ixora logout` and `ixora instances remove` delete the keyring entry with the `.env` line.
- Any key you set with `ixora stack config set <KEY> --secret`.

These go to the keyring when it is available. Without one, the CLI stores the value in `.env` as plaintext and says so (`… stored in ~/.ixora/.env (plaintext, mode 0600: no OS keyring is usable)`). A credential stored in plaintext before this stays there until it is written again (the next `ixora login`, for example).

Everything else stays in `.env` as plaintext, including provider API keys. `.env` has mode `0600`.

---

## `secrets status`

Shows whether the keyring works on this machine (and why not, if it does not), and which `.env` keys are references.

```text
$ ixora stack secrets status

  ── Keyring backend ──────────────────────────────────
  ● available (OS credential store, service "ixora")

  ── Secret references in .env ────────────────────────
  MY_SERVICE_TOKEN  ref+keyring
```

The check writes, reads, and deletes a probe entry (`__ixora_probe__`) in the keyring.

References are tied to this machine and OS user. Copying `~/.ixora` to another machine copies the references, not the values. Store the values again there with `config set --secret`.

---

## Without a keyring

Headless Linux servers often have no Secret Service daemon, and some platforms have no prebuilt keyring module. In both cases:

- `stack register` stores the registry token as plaintext in `.env`.
- `config set --secret` fails and suggests the plaintext form.
- `secrets status` shows the reason.
- To undo a reference that no longer resolves, set the key back to a plain value: `ixora stack config set <KEY>` (prompts for it).

---

## See also

- [`config.md`](config.md#config-set-key-value): `config set --secret`
- [`../configuration.md`](../configuration.md): `.env` and how settings reach the containers
- [`../runtime/secrets.md`](../runtime/secrets.md): instance secrets in the vault
