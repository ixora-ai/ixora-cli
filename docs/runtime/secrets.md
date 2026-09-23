# `ixora secrets`

Instance secrets are values the instance needs in its environment, such as model provider API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `WATSONX_APIKEY`). They are stored encrypted in the instance's vault, so an admin can set them on a remote instance without shell access to it. At startup the instance exports each one as an environment variable, unless that variable is already set in its environment: an explicit variable always wins.

Values are write-only. Nothing reads one back: `list` shows names and dates, and no command or API returns a value.

All `secrets` commands need an admin token.

> Not to be confused with [`ixora stack secrets`](../stack/secrets.md), which manages the OS keyring on the machine running the CLI. IBM i passwords are neither: they belong to [connections](connections.md).

```bash
ixora secrets set <NAME> [--value-stdin]
ixora secrets list
ixora secrets remove <NAME>
```

`<NAME>` is an environment variable name: upper-case letters, digits, and underscores, starting with a letter (`ANTHROPIC_API_KEY`).

**Changes apply when the instance restarts** (`ixora stack restart` for a local stack; the operator's restart for a remote one).

---

## `set <NAME>`

```bash
ixora secrets set ANTHROPIC_API_KEY                          # masked prompt
printf '%s' "$OPENAI_API_KEY" | ixora secrets set OPENAI_API_KEY --value-stdin
```

Stores the value, replacing any earlier one. Without a terminal, pipe the value with `--value-stdin`: the CLI reads all of stdin and drops one trailing newline. There is no flag that takes the value on the command line, where it would end up in shell history.

---

## `list`

```bash
$ ixora secrets list
┌───────────────────┬──────────────────────┬──────────────────────┐
│ NAME              │ CREATED              │ UPDATED              │
├───────────────────┼──────────────────────┼──────────────────────┤
│ ANTHROPIC_API_KEY │ 2026-09-20T09:00:00Z │ 2026-09-23T10:22:05Z │
└───────────────────┴──────────────────────┴──────────────────────┘
```

---

## `remove <NAME>`

```bash
ixora secrets remove OPENAI_API_KEY
```

Deletes the secret from the vault. The running instance keeps the value in its environment until it restarts.
