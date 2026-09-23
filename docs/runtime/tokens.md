# `ixora tokens` and `ixora whoami`

Every request to an instance carries an access token (`Authorization: Bearer ixp_…`). A token authenticates as a **user**: a name (`alice`, `ci.bot`) with a role, `admin` or `member`. Admins manage tokens, users, and instance secrets; members run agents and manage their own connections. Connections belong to the user, not the token, so revoking or replacing a token never touches the user's connections.

The instance stores only a hash of each token. A new token is shown once, when it is created.

```bash
ixora whoami
ixora tokens create --user <name> [--role member|admin] [--label <label>] [--expires-in-days <n> | --no-expiry]
ixora tokens list [--user <name>]
ixora tokens revoke <id>
```

`tokens create` and `tokens list` need an admin token. `tokens revoke` works for admins on any token and for a user on their own.

The CLI sends the token configured for the targeted instance: the admin token `ixora stack install` / `ixora stack add` generate for a local stack, or the key entered at `ixora instances add` for a remote one (both kept as `SYSTEM_<ID>_AGENTOS_KEY`). `--key` overrides it for a single command.

---

## `whoami`

```bash
$ ixora whoami
User:                admin
Role:                admin
Default connection:  devuser@acmedev
Token:               cli (ixp_4Fz9Exam…)
Token ID:            7c9e6679-7425-40de-944b-e07fc1f90ae7
Expires:             2026-12-22T10:22:05Z
```

Shows who the instance thinks you are, and your [default connection](connections.md#default-name----clear) on it. On an instance started with authentication off (`IXORA_AUTH=none`, local development only), every request acts as the built-in admin `local` and `Token` reads `(none: the instance does not require tokens)`. `-o json` emits the `/auth/me` payload.

---

## `tokens create`

```bash
ixora tokens create --user alice
ixora tokens create --user ops --role admin --label laptop --expires-in-days 30
ixora tokens create --user ci.bot --label nightly --no-expiry
```

Creates a token for the user, and the user itself when the name is new. The token is printed alone on stdout; the details go to stderr:

```
ixp_4Fz9…
Success: Created token 0f8fad5b-d9cb-469f-a165-70867728950e for alice (member) on prod, expires 2026-12-22T10:22:05Z. It is shown only once: store it now.
```

| Flag | Required | Purpose |
|---|---|---|
| `--user <name>` | yes | User name: up to 64 lowercase letters, digits, `.`, `_`, `-` |
| `--role member\|admin` | no | Role for a new user; default `member`. A role that differs from an existing user's role is refused |
| `--label <label>` | no | What the token is for; default `cli` |
| `--expires-in-days <n>` | no | Lifetime in days, 1 to 3650; default `90` |
| `--no-expiry` | no | The token never expires |

Give the token to its user over a channel you trust. They register the instance with `ixora instances add` (it prompts for the access token; paste it there rather than on the command line) and check it with `ixora whoami`.

`-o json` prints `{token, id, user, role, prefix, expires_at}` on stdout, the only time the token appears in any response.

---

## `tokens list`

```bash
ixora tokens list
ixora tokens list --user alice
```

Output columns: `ID`, `USER`, `ROLE`, `LABEL`, `PREFIX` (the token's first 12 characters, enough to recognize it), `STATUS` (`active`, `expired`, or `revoked`), `EXPIRES`, `LAST USED`. Tokens themselves are never listed.

---

## `tokens revoke <id>`

```bash
ixora tokens revoke 0f8fad5b-d9cb-469f-a165-70867728950e
```

Revokes the token with that ID (from `tokens list`, or `Token ID` in `whoami` for your own). Requests with it fail from then on. Revoking the token the CLI is using locks this CLI out of the instance until it has another.
