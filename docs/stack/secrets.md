# Secrets Commands

Store `.env` values in the operating system's credential store (macOS
Keychain, Windows Credential Manager, Linux Secret Service) instead of
plaintext in `~/.ixora/.env`.

```bash
ixora stack secrets            # same as `secrets status`
ixora stack secrets status
ixora stack secrets migrate [--yes]
```

## How it works

A `.env` value can be a **secret reference** instead of a literal:

```env
MY_SERVICE_TOKEN='ref+keyring://MY_SERVICE_TOKEN'
```

At `stack start`/`restart`, the CLI resolves references in-process and injects
the values into the compose subprocess environment — they interpolate into the
containers exactly like plaintext values would, but the secret itself never
rests on disk. An unresolvable reference stops `up` **before** any container
starts, with the key name and cause.

**Scope:** the CLI puts only the preview registry token in the keyring on its
own ([`register.md`](register.md)). IBM i passwords never pass through the
CLI's config: they are stored, encrypted, on the instance
(`ixora connections add`). Everything else — provider API keys, model
settings, a stack instance's admin token — stays in `.env` as-is unless you
explicitly opt a key in with [`config set --secret`](config.md#config-set-key-value).

Two reference backends are supported:

| Backend | Form | Resolves via |
|---|---|---|
| `keyring` | `ref+keyring://<account>` | OS credential store (service `ixora`) |
| `cmd` | `ref+cmd://<command>` | Runs `<command>` in your shell; trimmed stdout is the secret |

`ref+cmd://` is the escape hatch for external managers — anything that can
print a secret works (`op read …`, `vault kv get …`, a script). It's never
written by the CLI; add it to `.env` by hand or via `config set`.

## `secrets status`

Shows whether the OS keyring is usable on this machine (and why not, if not),
which `.env` keys are references, and any `SYSTEM_<ID>_PASS` IBM i passwords
an earlier CLI version left in plaintext.

```bash
$ ixora stack secrets status

  Keyring backend
  ● available (OS credential store, service "ixora")

  Secret references in .env
  MY_SERVICE_TOKEN  ref+keyring

  Plaintext IBM i credentials in .env
  SYSTEM_DEV_PASS

  Move them to the OS keyring: ixora stack secrets migrate
```

## `secrets migrate`

Moves plaintext `SYSTEM_<ID>_PASS` values (written by earlier CLI versions,
which kept IBM i passwords in `.env`) into the OS keyring and rewrites each
line as a reference. Confirms per key; `--yes` migrates all
without prompting. Restart afterwards.

```bash
ixora stack secrets migrate
ixora stack secrets migrate --yes
```

References are **machine-bound**: the keyring entry lives in this OS user's
credential store, so copying `~/.ixora` to another machine carries the
references but not the secrets. Re-run `migrate` there after a plaintext
`config set`, or re-add the instance.

## When there is no keyring

Headless Linux servers often have no Secret Service daemon; `npm i` on an
unsupported platform may lack the native prebuild. In both cases the CLI
degrades cleanly:

- `stack register` stores the registry token as plaintext in `.env` (mode
  0600) — fully supported.
- `secrets status` explains exactly why the keyring is unavailable.
- Lifecycle commands that don't start containers (`stop`, `logs`, `ps`) only
  warn about unresolvable references; `up` fails fast.
- Any stuck reference reverts with a plain
  `ixora stack config set <KEY> '<value>'`.

## See also

- [`config.md`](config.md) — `config set --secret`, the generic opt-in for any key
- [`../configuration.md`](../configuration.md) — `.env` format and how settings reach containers
