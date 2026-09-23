# Access: `login`, `logout`, `whoami`, `ui`, `users`, `service-accounts`

Two kinds of callers reach an instance:

- **People** sign in with a password or a one-time code. A person has a role: `admin` or `member`. Connections, secrets, and bindings belong to people.
- **Service accounts** are machine identities: a product, a client application, a CI job, or a business process that calls the agents API. A person mints one with scopes they hold. It runs as `sa:<name>`, with its own sessions, memories, and traces. Its IBM i tools use its owner's connections.

```bash
ixora login [--invite <code>] [--user <name>] [--password-stdin] [--label <label>]
ixora logout
ixora whoami
ixora ui [--ui-url <url>]

ixora users list
ixora users invite <name> [--role member|admin] [--expires-in-hours <n>]
ixora users role <name> <member|admin>
ixora users disable <name> [--yes]
ixora users enable <name>
ixora users reset <name> [--expires-in-hours <n>]

ixora service-accounts scopes            # alias: ixora sa
ixora sa create <name> [--scope <scope>]... [--allow-privileged] [--expires-in-days <n> | --never-expires] [--yes]
ixora sa list [--all] [--mine]
ixora sa revoke <name|id>
ixora sa rotate <name>
```

`users` needs the admin role. Every other command works for members too.

---

## Credentials

| Credential | Looks like | Lifetime | What it is for |
|---|---|---|---|
| Sign-in key | `ixp_…` | CLI: 90 days. Browser: 7 days. Bootstrap: never | Kept by the CLI or the browser; exchanged for access tokens |
| One-time code | `ixc_…` | Invite: 72 h. Reset: 24 h. `ixora ui` link: 60 s | Redeemed once: an invite or reset code sets a password |
| Access token | a JWT | 15 minutes | Sent on every request; the CLI handles it |
| Service-account token | `agno_pat_…` | 90 days by default, 1 to 3650 days, or never | Sent as is by a machine |

The CLI authenticates with `--key` when given, else with the instance's `SYSTEM_<ID>_AGENTOS_KEY` in `~/.ixora/.env`:

- A sign-in key (`ixp_…`) is never sent to an agent route. The CLI exchanges it at `POST /auth/token` for a 15-minute access token, caches that token in `~/.ixora/cache/jwt/` (mode `0600`), and reuses it until 60 seconds before it expires. When a request with the cached token gets a 401, the CLI exchanges the key once more and retries the request once. When the exchange itself gets a 401, the key is revoked or expired, or its user is disabled: the CLI says `Your sign-in on <instance> is no longer valid. Sign in again: ixora login -i <instance>`.
- Any other value, such as a service-account token, is sent as the bearer as is.

`ixora stack install` generates the bootstrap sign-in key for the `admin` user of a local stack, so a laptop needs no sign-in. The API receives only its SHA-256.

On an instance started with authentication off (`IXORA_AUTH=none`, local development only), every request acts as the built-in admin `local`, and the commands that issue or check credentials answer `409 auth_disabled`.

---

## Who am I signed in as

In a terminal, every command that talks to an instance ends with one dim line on stderr with the instance, the user, and the role. `admin` shows in bold yellow:

```
$ ixora agents list -i prod
ID               NAME             DESCRIPTION
───────────────────────────────────────────────
order-holds      Order Holds      Finds orders on hold …
prod · devuser · member
```

`ixora instances` shows the same thing for every instance in its `USER` column:

| `USER` | The line | Meaning |
|---|---|---|
| `devuser · member`, `admin · admin` | `prod · devuser · member` | Signed in with a sign-in key as that user and role |
| `sa token` | `prod · service account token` | The credential is a service-account token |
| `signed in` | `prod · signed in` | A credential whose user the CLI does not know yet: a sign-in key with no cached access token, or another kind of key |
| `not signed in` | `prod · not signed in` | The instance has no credential |

The line comes last, after the output or the error, so a command that fails still says who ran it. The CLI reads the user and role from the access token cached for the sign-in key, including one the command just fetched, without a request of its own and without checking the token. `ixora whoami` asks the instance itself.

The line is not printed with `-o json`, `-o compact`, or piped output, or when stderr is not a terminal. `whoami`, `login`, `logout`, `chat`, `sessions browse`, and `traces browse` skip it: they show the identity themselves or draw their own screen. `IXORA_NO_IDENTITY=1` turns it off.

---

## `login`

```bash
ixora login -i prod                                   # prompts for the user and password
ixora login -i prod --invite ixc_4GkT0vR8…            # redeem an invite or reset code
printf '%s\n' "$PASSWORD" | ixora login -i prod --user bob --password-stdin
```

Signs in to a configured instance and stores the new sign-in key as its `SYSTEM_<ID>_AGENTOS_KEY`:

```
Invited as bob (member) on prod.
? Choose a password (12+ characters): ************
? Confirm password: ************
Success: Signed in to prod as bob (member). Sign-in key stored as SYSTEM_PROD_AGENTOS_KEY in ~/.ixora/.env (expires 2026-12-22).
```

- With `--invite`, the first request sends only the code. An invite or reset code answers that it needs a new password, and the CLI prompts for one; the code stays unused until the password is set. With `--password-stdin`, the piped value is the new password and one request does it all.
- Without `--invite`, the CLI signs in by user name and password.
- Passwords are 12 to 1024 characters.
- `--label` names the sign-in key; the default is the host name.
- `--url` targets are refused: the key needs an instance to be stored under. Register one first with `ixora instances add`, which can also sign in (below).

A used, expired, or unknown code prints `The code is invalid, used, or expired. Ask an admin for a new one. (400 invalid_code)`.

`-o json` prints `{instance, user, sign_in_key_id, sign_in_key_expires_at, env_key}`, never the key.

### Signing in when you add an instance

```bash
ixora instances add --id prod --name Prod --agentos-url https://ixora-api.example.com
printf '%s\n' "$PASSWORD" | ixora instances add --id prod --name Prod \
    --agentos-url https://ixora-api.example.com --invite ixc_9Hs1… --password-stdin
```

In a terminal, `instances add` asks `Sign in now?`, then asks for an invite code (blank signs in with a user name and password). `--invite` signs in without asking. `--agentos-key` stores a credential instead, such as a service-account token. See [`instances add`](../stack/systems.md#ixora-instances-add--register-an-external-agentos).

---

## `logout`

```bash
ixora logout -i prod
```

```
Success: Signed out of prod: sign-in key revoked and removed from ~/.ixora/.env.
```

Revokes the sign-in key on the instance, removes it from `~/.ixora/.env`, and drops its cached access token. A service-account token is refused: revoke that with `ixora sa revoke`.

On a stack instance, the `admin` user has no password, so `ixora login` cannot sign it in again after `logout`. Run `ixora stack restart`: it generates a new bootstrap sign-in key. `logout` on a stack instance prints this hint.

---

## `whoami`

```bash
$ ixora whoami -i prod
User:               bob
Kind:               user
Role:               member
Scopes:             33 (config:read agents:read agents:run … skills:write skills:delete; `--json` lists all)
Default connection: (none: set one with `ixora connections default <name>`)
Signed in with:     cli key ixp_2mWc… (bob-thinkpad), expires 2026-12-22
```

With a service-account token:

```bash
$ ixora --url https://ixora-api.example.com --key "$IXORA_SA_TOKEN" whoami
User:               sa:ci-nightly
Kind:               service account (owner bob)
Scopes:             agents:run, sessions:read
Default connection: devuser@acmedev (bob's)
Signed in with:     agno_pat_5vNq3Xk…, expires 2026-10-23
```

Shows who the instance thinks you are, your scopes, and your [default connection](connections.md#default-name----clear). A service account shows its owner's default connection, because its IBM i tools run on its owner's connections. `-o json` emits the `/auth/me` payload, with every scope.

---

## `ui`

```bash
ixora ui                                   # a stack instance
ixora ui -i prod --ui-url https://ixora.example.com
```

```
Success: Opened http://localhost:13000/login#code=ixc_…&endpoint=http%3A%2F%2Flocalhost%3A8000 (single use, expires in 60 s)
```

Asks the instance for a single-use sign-in code, valid for 60 seconds, and opens the web UI with it. The browser lands signed in as you with a 7-day browser sign-in key; after 7 days, run `ixora ui` again. A stack instance's UI is `http://localhost:13000`; any other instance needs `--ui-url`. When no browser opens, the command prints the URL. Only people get codes: a service-account token is refused with `people_only`.

---

## `users`

Admins invite people and manage their access. A user's status is `invited` until they redeem their code, then `active`, or `disabled`. The last active admin cannot be demoted or disabled (`409 last_admin`).

### `users invite <name>`

```bash
ixora users invite bob -i prod
ixora users invite carol --role admin --expires-in-hours 24 -i prod
```

```
Success: Invited bob (member) to prod. One-time code, expires 2026-09-26 14:05 UTC:
    ixc_4GkT0vR8yM2nQ6wZ1sD5fH9jL3pX7bC0eA4uI8oK2tQ2Hs7Dm1
  Send bob the code and the API URL (https://ixora-api.example.com). bob redeems it with
    ixora instances add --id prod --agentos-url https://ixora-api.example.com --invite <code>
  or on the UI sign-in page under "Have an invite code?".
```

The code goes alone to stdout; the rest goes to stderr. `--role` defaults to `member`. `--expires-in-hours` is 1 to 720; the default is 72. A name that exists is refused with `409 user_exists`: use `users reset`, or `users enable` for a disabled user.

When no admin can sign in to a remote instance, its API logs a warning at boot that says to run `python -m auth invite <name> --role admin` in the API container. The same command is the lockout recovery: for an existing name, it issues a new code.

### `users list`

```
NAME   ROLE    STATUS   LAST SIGN-IN      SERVICE ACCOUNTS  INVITED BY
admin  admin   active   2026-09-23 14:03  0                 -
bob    member  invited  -                 0                 admin
```

`SERVICE ACCOUNTS` counts the user's active service accounts.

### `users role <name> <role>`

```
Success: carol is now member. Revoked 1 service account whose scopes exceed the member role: deploy-bot.
  carol's open sessions pick up the new scopes on their next request.
```

A demotion to `member` revokes the user's service accounts whose scopes the member role does not hold.

### `users disable <name>`

```
Disable bob on prod? This will:
  - sign bob out everywhere
  - revoke bob's 1 active service account: ci-nightly
  - make 1 binding on bob's connections refuse at the next tool call: order-holds → bob/prod-ro
  - refuse schedules owned by bob or sa:ci-nightly when they fire
Continue? (y/N) y
Success: Disabled bob.
  Sign-in keys:      2 revoked
  Service accounts:  revoked ci-nightly
  Bindings:          order-holds/default (bob/prod-ro) refuses with connection_owner_disabled.
                     Rebind (owner or admin): ixora agents bind order-holds default=<connection>
  Schedules:         owners bob, sa:ci-nightly are refused when they fire
  Kept:              bob's connections prod-ro, dev and their sealed passwords.
                     Remove them with: ixora connections remove bob/prod-ro
```

Revokes every sign-in key and service account the user owns. The user's next request, from an open CLI or UI, gets ``Your sign-in on prod was revoked. Sign in again with `ixora login -i prod`. (401 session_revoked)``. Their connections stay, with their passwords; a binding on one of them refuses until the agent is bound to another connection. The confirmation lists the cascade from a read of the users, service accounts, and connections. `--yes` skips it; without a terminal, `--yes` is required.

### `users enable <name>` and `users reset <name>`

```bash
ixora users enable bob -i prod && ixora users reset bob -i prod
```

```
Success: Enabled bob.
Success: Reset code for bob, expires 2026-09-24 15:20 UTC:
    ixc_…
```

`enable` restores the account only, not its credentials. `reset` issues a new one-time code and voids the previous one: an invite code (72 h) for a user who never signed in, else a reset code (24 h) that also revokes the user's sign-in keys when redeemed. `--expires-in-hours` overrides the lifetime (1 to 720). A disabled user gets `409 user_disabled`.

---

## `service-accounts` (`sa`)

### `sa scopes`

```
RESOURCE          READ  WRITE  DELETE  RUN
agents            ✓     ·      ·       ✓
approvals         ✓     ✓      ·       -
components        ✓     ✓      ·       -
config            ✓     ·      -       -
…
connections       ✓     ✓      ✓       ✓
skills            ✓     ✓      ✓       -
users             ·     ·      -       -
vault             ·     ·      ·       -
✓ you can grant   · you cannot grant   - not a scope
WRITE, DELETE and every service_accounts scope are privileged: grant them with --allow-privileged.
One agent: agents:<agent-id>:run or agents:<agent-id>:read (teams and workflows take the same form).
```

A scope is `<resource>:<action>`. You can grant only scopes you hold: an admin holds every scope. The per-agent form `agents:<agent-id>:run` grants one agent only; `teams:<team-id>:run` and `workflows:<workflow-id>:run` work the same way, as do the `:read` forms. `-o json` prints the `/auth/scopes` payload.

### `sa create <name>`

```bash
ixora sa create ci-nightly --scope agents:run --scope sessions:read --expires-in-days 30 -i prod
```

```
Success: Created service account ci-nightly (principal sa:ci-nightly, owner bob), expires 2026-10-23 14:10 UTC.
Token (shown once; put it in your CI secret store now):
  agno_pat_5vNq3XkR9tLm2WcY7bP0dJ4hF8sA1gE6uZ3iO5nK7qT
Scopes: agents:run, sessions:read
Runs as sa:ci-nightly. IBM i tools use bob's connections: the agent's bindings, or bob's
default connection for agents bob applied.
```

| Flag | Purpose |
|---|---|
| `--scope <scope>` | A scope to grant; repeatable. Checked against `sa scopes` before the request |
| `--allow-privileged` | Required to grant a write, delete, or `service_accounts` scope |
| `--expires-in-days <n>` | Lifetime, 1 to 3650 days; default 90 |
| `--never-expires` | The token never expires |
| `--yes` | Without `--scope`, grant the default scopes instead of prompting |

The name is a lowercase slug: up to 63 letters, digits, `_`, or `-`, starting with a letter or digit. A name belongs forever to the first person who used it, revoked accounts included (`409 service_account_name_taken`). Only people mint service accounts.

Without `--scope`, a terminal shows the scopes you can grant as a checklist; privileged scopes appear only with `--allow-privileged`. With `--yes`, or without a terminal, the account gets the default scopes: `agents:run`, `teams:run`, `workflows:run`, `sessions:read`, `config:read`.

The token goes alone to stdout; the rest goes to stderr. `-o json` prints the whole response, token included; no later response shows the token.

Refusals:

```
Error: Unknown scope 'agnets:run'. List the scopes you can grant with: ixora sa scopes
Error: Privileged scope(s) require allow_privileged_scopes=true: connections:write. Privileged tokens must be deliberate, never accidental. (400)
  Re-run with --allow-privileged.
Error: Cannot grant scope(s) you do not hold: config:write (403)
Error: The name 'ci' belongs to another user's service account. Choose another name. (409 service_account_name_taken)
```

### `sa list`

```
NAME        TOKEN             ACCOUNT-ID                            CREATED AT        LAST USED         EXPIRES
ci-nightly  agno_pat_5vNq3Xk  3f0c2b1e-8a4d-4c7e-9b1f-2d6e0a7c5b90  2026-09-23 14:10  2026-09-23 14:12  2026-10-23 14:10
```

Lists your active service accounts. An admin sees every owner's accounts, with an `OWNER` column; `--mine` limits the list to the admin's own. `--all` adds revoked and expired accounts, with a `STATUS` column. `TOKEN` is the token's first 16 characters, enough to recognize it; tokens themselves are never listed.

### `sa revoke <name|id>`

```
Success: Revoked ci-nightly (sa:ci-nightly). Its token is refused from now on; schedules it created stop firing.
```

The next call with the token gets `Invalid or expired service account token (401)`. The account's sessions, memories, and traces stay under `sa:ci-nightly`.

### `sa rotate <name>`

```
Success: Rotated ci-nightly (still sa:ci-nightly, owner bob), expires 2026-10-23 15:02 UTC.
Token (shown once):
  agno_pat_…
```

Revokes the account, then mints it again with the same name, scopes, and lifetime. The new account keeps the identity `sa:ci-nightly` and its history. Only the account's owner can rotate it, because a re-minted account belongs to whoever mints it.

---

## Recipe: one service account per product

Mint one service account for each product, client application, or business process that calls the agents API. Each one gets its own sessions, memories, and traces, so an admin can follow each product separately.

```bash
# The order-status portal may run one agent, nothing else.
ixora sa create orders-portal --scope agents:order-status:run

# The portal calls the API with the token as its bearer. Then follow it:
ixora sessions list --user-id sa:orders-portal
ixora traces list --user-id sa:orders-portal
```

Following a service account's sessions and traces takes an admin. For a member, the instance ignores `--user-id` and lists the member's own sessions and traces.

The portal's runs use your connections: the agent's bindings, or your default connection for agents you applied.

---

## Refusals

| Message | Status and id | What to do |
|---|---|---|
| ``Your sign-in on <instance> was revoked. Sign in again with `ixora login -i <instance>`.`` | `401 session_revoked` | You signed out, an admin disabled you, or your key expired. Sign in again |
| `Your sign-in on <instance> is no longer valid. Sign in again: ixora login -i <instance>` | (the exchange's 401) | Same as above |
| ``Authorization header missing. Sign in with `ixora login -i <instance>`, or pass a service-account token with --key.`` | `401` | The CLI has no credential for the instance. Sign in, or pass a token |
| `Insufficient permissions. Required scope(s): …` | `403` | Your role or the token's scopes do not include that scope |
| `Invalid or expired service account token` | `401` | The token was revoked, expired, or its owner was disabled |
| `… (401 service_account_exceeds_owner)` | `401` | The token holds a scope its owner's role no longer has; mint a narrower one |
| `… (409 last_admin)` | `409` | Promote another user first |
| `… (429 rate_limited)` | `429` | Too many sign-in attempts; wait, then try again |
