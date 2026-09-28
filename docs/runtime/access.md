# Access: `login`, `logout`, `whoami`, `ui`, `users`, `service-accounts`

Two kinds of callers reach an instance:

- **People** sign in with a password or a one-time code. Each person has a role, `admin` or `member`. People own connections and bindings.
- **Service accounts** are machine identities for a product, a client application, a CI job, or a business process that calls the agents API. A person mints one with scopes they hold. It runs as `sa:<name>` with its own sessions, memories, and traces. Its IBM i tools use its owner's connections.

```bash
ixora login [--invite [code] | --invite-stdin] [--user <name>] [--password-stdin] [--label <label>]
ixora logout
ixora whoami
ixora ui [--ui-url <url>] [--print-url]

ixora users list
ixora users invite [name] [--role member|admin] [--expires-in-hours <n>]
ixora users role [name] [member|admin]
ixora users disable [name] [--yes]
ixora users enable [name]
ixora users reset [name] [--expires-in-hours <n>]
ixora users remove [name] [--yes]

ixora service-accounts scopes            # alias: ixora sa
ixora sa create [name] [--scope <scope>]... [--allow-privileged] [--expires-in-days <n> | --never-expires] [--yes]
ixora sa list [--all] [--mine]
ixora sa revoke [name|id]
ixora sa rotate [name]
```

`users` needs the admin role. Members can run every other command.

**Omitted arguments.** In a terminal with table output, omit the name and the CLI asks for it: you type a new name (`users invite`, `sa create`) or choose an existing user or service account from a list. Each command lists only the users or accounts it applies to. Without a terminal, or with `-o json` or `-o compact`, the argument is required and the command fails with `Give <argument>, or run in a terminal to be asked`. Prompts write to stderr.

---

## Credentials

| Credential | Form | Lifetime | Used for |
|---|---|---|---|
| Sign-in key | `ixp_…` | CLI: 90 days. Browser: 7 days. Bootstrap: never | Kept by the CLI or browser; exchanged for access tokens |
| One-time code | `ixc_…` | Invite: 72 h. Reset: 24 h. `ixora ui` link: 60 s | Redeemed once; an invite or reset code sets a password |
| Access token | JWT | 15 minutes | Sent on every request; the CLI manages it |
| Service-account token | `agno_pat_…` | Default 90 days; 1 to 3650 days, or never | Sent as is by a machine |

The CLI sends the `--key` value when you pass one. Otherwise it uses the instance's `SYSTEM_<ID>_AGENTOS_KEY` in `~/.ixora/.env`, whose value the CLI keeps in the OS keyring when one is usable (else as plaintext in `.env`, mode `0600`).

- **Sign-in key (`ixp_…`).** The CLI never sends it to an agent route. It exchanges the key at `POST /auth/token` for a 15-minute access token, caches the token in `~/.ixora/cache/jwt/` (mode `0600`), and reuses it until 60 seconds before it expires. If a request with the cached token gets a 401, the CLI exchanges the key once more and retries once. If the exchange itself gets a 401, the key is revoked or expired, or its user is disabled, and the CLI prints `Your sign-in on <instance> is no longer valid. Sign in again: ixora login -i <instance>`. A 404 means the instance runs a pre-v1 image, which has no `POST /auth/token`; the CLI prints `<instance> runs a pre-v1 image, which this CLI cannot sign in to. See <guide>`.
- **Any other value**, such as a service-account token, is sent as the bearer token unchanged.

On a local stack, `ixora stack install` generates a bootstrap sign-in key for the `admin` user, so the laptop needs no sign-in. The API receives only the key's SHA-256.

An instance started with `IXORA_AUTH=none` (local development only) runs every request as the built-in admin `local`. On such an instance, `login`, `logout`, `users`, `sa create`, `sa revoke`, and `sa rotate` fail with `409 auth_disabled`, and `ixora ui` opens the UI without a sign-in code.

---

## Who am I signed in as

In a terminal, every command that talks to an instance ends with a dim line on stderr: the instance, the user, and the role. `admin` shows in bold yellow.

```text
$ ixora agents list -i prod
  ID            NAME          DESCRIPTION
 ────────────────────────────────────────────────────
  order-holds   Order Holds   Finds orders on hold …
prod · devuser · member
```

`ixora instances` shows the same identity in its `USER` column:

| `USER` column | Identity line | Meaning |
|---|---|---|
| `devuser · member` | `prod · devuser · member` | Signed in with a sign-in key as that user and role |
| `sa token` | `prod · service account token` | The credential is a service-account token |
| `signed in` | `prod · signed in` | The CLI does not know the user yet: a sign-in key with no cached access token, or another kind of key |
| `not signed in` | `prod · not signed in` | The instance has no credential |

- The line prints last, after the output or the error, so a failed command still shows who ran it.
- The CLI reads the user and role from the cached access token, without a request and without verifying the token. `ixora whoami` asks the instance.
- The line is skipped for JSON and compact output, for piped output, when stderr is not a terminal, and for `whoami`, `login`, `logout`, `chat`, `sessions browse`, and `traces browse`.
- `IXORA_NO_IDENTITY=1` turns it off.

---

## `login`

Signs in to a configured instance and stores the new sign-in key as its `SYSTEM_<ID>_AGENTOS_KEY`: in the OS keyring, with a reference in `~/.ixora/.env`. Without a usable keyring the key is stored in `.env` as plaintext, and the message says so.

```bash
ixora login -i prod                                   # prompts for the user and password
ixora login -i prod --invite                          # redeems an invite or reset code, typed at a masked prompt
printf '%s\n' "$PASSWORD" | ixora login -i prod --user bob --password-stdin
```

```text
Invited as bob (member) on prod.
? Choose a password (12+ characters): ************
? Confirm password: ************
Success: Signed in to prod as bob (member). Sign-in key SYSTEM_PROD_AGENTOS_KEY (expires 2026-12-22) stored in the OS keyring.
```

| Flag | Purpose |
|---|---|
| `--invite [code]` | Redeem a one-time invite or reset code (`ixc_…`) and set a new password. Without a value, a terminal prompts for the code, masked |
| `--invite-stdin` | Read the code from stdin. With `--password-stdin`, stdin carries the code, a newline, then the new password |
| `--user <name>` | User to sign in as; prompted in a terminal |
| `--password-stdin` | Read the password from stdin (all of it, minus one trailing newline). With `--invite` or `--invite-stdin`, it is the new password |
| `--label <label>` | Name of the sign-in key, 1 to 64 characters; default: the host name |

- With `--invite`, the CLI first sends only the code. The instance answers that a new password is needed, and the CLI prompts for one. The code stays unused until the password is set.
- Without `--invite`, the CLI signs in with a user name and password.
- Passwords are 12 to 1024 characters.
- `--url` is refused: the key must be stored under a configured instance. Register one with `ixora instances add`, which can also sign you in (below).
- A used, expired, or unknown code fails with `The code is invalid, used, or expired. Ask an admin for a new one. (400 invalid_code)`.
- `-o json` prints `{instance, user, sign_in_key_id, sign_in_key_expires_at, env_key}`. It never prints the key.

### Signing in when you add an instance

```bash
ixora instances add --id prod --name Prod --agentos-url https://ixora-api.example.com
printf '%s\n%s\n' "$CODE" "$PASSWORD" | ixora instances add --id prod --name Prod \
    --agentos-url https://ixora-api.example.com --invite-stdin --password-stdin
```

- In a terminal, `instances add` asks `Sign in now?`, then asks for an invite code at a masked prompt. Leave the code blank to sign in with a user name and password.
- `--invite` or `--invite-stdin` signs in without asking. `--password-stdin` works only with one of them.
- `--agentos-key` (or `--agentos-key-stdin`) stores a credential instead, such as a service-account token.

See [`instances add`](../stack/systems.md#ixora-instances-add--register-an-external-agentos).

---

## `logout`

Revokes the sign-in key on the instance, removes it from `~/.ixora/.env`, and deletes its cached access token.

```bash
ixora logout -i prod
```

```text
Success: Signed out of prod: sign-in key revoked and removed.
```

- A service-account token is refused. Revoke it with `ixora sa revoke`.
- `logout` removes the `.env` line and its OS keyring entry. A key passed with `--key`, `--key-stdin` or `IXORA_KEY` is revoked but not removed.
- On a stack instance, the `admin` user has no password, so `ixora login` cannot sign it in again. Run `ixora stack restart` to generate a new bootstrap sign-in key. `logout` prints this hint on a stack instance.

---

## `whoami`

Shows who the instance thinks you are, your scopes, and your [default connection](connections.md#default-name----clear).

```text
$ ixora whoami -i prod
User:                bob
Kind:                user
Role:                member
Scopes:              36 (config:read agents:read agents:run … toolkits:write toolkits:delete; `--json` lists all)
Default connection:  bob@acmedev
Signed in with:      cli key ixp_2mWc… (bob-laptop), expires 2026-12-22
```

With a service-account token:

```text
$ printf '%s' "$IXORA_SA_TOKEN" | ixora --url https://ixora-api.example.com --key-stdin whoami
User:                sa:ci-nightly
Kind:                service account (owner bob)
Scopes:              agents:run, sessions:read
Default connection:  bob@acmedev (bob's)
Signed in with:      agno_pat_… (ci-nightly), expires 2026-10-23
```

- An admin's scopes show as `agent_os:admin`.
- A service account shows its owner's default connection, because its IBM i tools run on its owner's connections.
- A stack's bootstrap key shows as `bootstrap key (ixp_…), never expires`.
- A service-account token shows as its `agno_pat_` prefix and the service account's name, never any part of the secret.
- `-o json` prints the `/auth/me` payload with every scope.

---

## `ui`

Opens the web UI signed in as you.

```bash
ixora ui                                   # a stack instance
ixora ui -i prod --ui-url https://ixora.example.com
```

```text
Success: Opened http://localhost:13000/login#code=ixc_…&endpoint=http%3A%2F%2Flocalhost%3A18000 (single use, expires in 60 s)
```

- The CLI asks the instance for a single-use sign-in code, valid for 60 seconds, and opens the UI with it.
- The browser gets a 7-day browser sign-in key. After 7 days, run `ixora ui` again.
- A stack instance's UI is `http://localhost:13000`. Any other instance needs `--ui-url`, over `https://` unless it is on this machine ([Transport security](../global-options.md#transport-security)).
- If no browser opens, the command prints the URL.
- `--print-url` prints the URL, code included, instead of opening a browser. Without it, `-o json` shows the URL with the code replaced by `ixc_…`: `{url, expires_at, opened}`.
- Only people get codes. A service-account token is refused with `403 people_only`.

---

## `users`

Admins invite people and manage their access.

- A user's status is `invited` until they redeem their code, then `active`, or `disabled`.
- A user name is up to 64 lowercase letters, digits, `.`, `_`, or `-`, starting with a letter or digit.
- The last active admin cannot be demoted or disabled (`409 last_admin`).

### `users invite [name]`

```bash
ixora users invite bob -i prod
ixora users invite alice --role admin --expires-in-hours 24 -i prod
ixora users invite -i prod                 # type the name, choose the role
```

```text
Success: Invited bob (member) to prod. One-time code, expires 2026-09-26 14:05 UTC:
    ixc_4GkT0vR8yM2nQ6wZ1sD5fH9jL3pX7bC0eA4uI8oK2tQ2Hs7Dm1
  Send bob the code and the API URL (https://ixora-api.example.com). bob redeems it with
    ixora instances add --id prod --agentos-url https://ixora-api.example.com --invite   (asks for the code)
  or on the UI sign-in page under "Have an invite code?".
```

- The code goes to stdout alone; everything else goes to stderr.
- `--role` defaults to `member`. With no name, a terminal asks for the name, then the role, unless `--role` is given.
- `--expires-in-hours` is 1 to 720; the default is 72.
- An existing name fails with `409 user_exists`. Use `users reset`, or `users enable` for a disabled user.

**Lockout recovery.** When no admin can sign in, the API logs a warning at boot that says to run `python -m auth invite <name> --role admin` in the API container. The command creates the user, or re-enables an existing one, sets the role, and prints a new code.

### `users list`

```text
  NAME    ROLE     STATUS    LAST SIGN-IN   SERVICE ACCOUNTS   INVITED BY
 ─────────────────────────────────────────────────────────────────────────
  admin   admin    active    2m ago         0                  -
  bob     member   invited   -              0                  admin
```

`SERVICE ACCOUNTS` counts the user's active service accounts.

### `users role [name] [role]`

```text
Success: alice is now member. Revoked 1 service account whose scopes exceed the member role: deploy-bot.
  alice's open sessions pick up the new scopes on their next request.
```

- A demotion to `member` revokes the user's service accounts that hold scopes the member role does not.
- With no name, a terminal lists every user with their role and status. With no role, it lists the roles and shows the current one, disabled.

### `users disable [name]`

```text
Disable bob on prod? This will:
  - sign bob out everywhere
  - revoke bob's 1 active service account: ci-nightly
  - make 1 binding on bob's connections refuse at the next tool call: order-holds → bob/bob@acmedev
  - refuse schedules owned by bob or sa:ci-nightly when they fire
Continue? (y/N) y
Success: Disabled bob.
  Sign-in keys:      2 revoked
  Service accounts:  revoked ci-nightly
  Bindings:          order-holds/default (bob/bob@acmedev) refuses with connection_owner_disabled.
                     Rebind: ixora agents bind order-holds default=<connection>
  Schedules:         owners bob, sa:ci-nightly are refused when they fire
  Kept:              bob's connections bob@acmedev and their sealed passwords.
                     Remove them with: ixora connections remove bob/bob@acmedev
```

- Revokes every sign-in key and service account the user owns.
- The user's next request, from an open CLI or UI, fails with ``Your sign-in on prod was revoked. Sign in again with `ixora login -i prod`. (401 session_revoked)``.
- The user's connections and passwords stay. A binding on one of them refuses until the agent is bound to another connection.
- The user's personal toolkits and header values stay, but the toolkits stop working: agents run without them, and `ixora toolkits test` fails with `409 toolkit_owner_disabled`. Instance toolkits the user added keep working. See [Whose credentials a run uses](toolkits.md#whose-credentials-a-run-uses).
- The confirmation lists what will change. `--yes` skips it and is required without a terminal.
- With no name, a terminal lists the users not yet disabled, except you, then confirms as above. To disable yourself, give your name.

### `users enable [name]` and `users reset [name]`

```bash
ixora users enable bob -i prod && ixora users reset bob -i prod
```

```text
Success: Enabled bob.
Success: Reset code for bob, expires 2026-09-24 15:20 UTC:
    ixc_…
```

- `enable` restores the account, not its credentials. Follow it with `reset`.
- `reset` issues a new one-time code and voids the user's unused codes. A user who never signed in gets an invite code (72 h); anyone else gets a reset code (24 h), which also revokes the user's sign-in keys when redeemed.
- `--expires-in-hours` overrides the lifetime (1 to 720).
- A disabled user fails with `409 user_disabled`.
- With no name, a terminal lists the disabled users for `enable` and the other users for `reset`.

### `users remove [name]`

```text
Remove bob (member, active) from prod? This deletes, for good:
  Connections:       bob@acmedev
  Service accounts:  ci-nightly
  Toolkits:          github
  Agents:            order-holds
  Bindings:          order-holds/default (bob@acmedev)
  Rows:              41 rows in 11 tables
    ai.agno_memories          6
    ai.agno_runs              12
    ai.agno_service_accounts  1
    ai.agno_sessions          12
    …
Continue? (y/N) y
Success: Removed bob. The name is free for a new invite.
  …
```

- Deletes the user and everything stored for them. This cannot be undone. To keep their data, disable them instead.
- What goes:
  - their sign-in keys, one-time codes, and service accounts;
  - their connections, their default among them, and the sealed passwords;
  - their personal toolkits and header values;
  - the agents, teams, and workflows they or their service accounts own;
  - everything stored under their name or `sa:<account>`: sessions, runs, memories, learnings, traces, schedules, approvals, personal skills, and knowledge they added.
- Bindings on their connections are deleted: those agents' slots become unbound until someone binds them again. Other users' schedules aimed at the removed agents are disabled.
- What stays:
  - instance toolkits they added, which become yours (their header values are sealed again under you);
  - instance skills they pushed;
  - the vault audit trail.
- The preview is a dry run of the same removal. `--yes` skips it and is required without a terminal. `-o json` prints the result.
- With no name, a terminal lists every user except you.
- Refusals:
  - yourself: `409 cannot_remove_self`;
  - the last active admin: `409 last_admin`;
  - `admin` while the stack's bootstrap key is configured (`IXORA_ADMIN_TOKEN_SHA256`): `409 bootstrap_admin`, because the next start would re-create it. Unset the variable and restart first.

---

## `service-accounts` (`sa`)

### `sa scopes`

Shows the scopes you can grant. A member sees:

```text
RESOURCE          READ  WRITE  DELETE  RUN
agents            ✓     ·      ·       ✓
approvals         ✓     ✓      ·       -
components        ✓     ✓      ·       -
config            ✓     ·      -       -
…
connections       ✓     ✓      ✓       ✓
skills            ✓     ✓      ✓       -
toolkits          ✓     ✓      ✓       -
users             ·     ·      ·       -
vault             ·     ·      ·       -
✓ you can grant   · you cannot grant   - not a scope
WRITE, DELETE and every service_accounts scope are privileged: grant them with --allow-privileged.
One agent: agents:<agent-id>:run or agents:<agent-id>:read (teams and workflows take the same form).
```

- A scope is `<resource>:<action>`. You can grant only scopes you hold. An admin holds every scope.
- `agents:<agent-id>:run` grants one agent only. `teams:<team-id>:run`, `workflows:<workflow-id>:run`, and the `:read` forms work the same way.
- `-o json` prints the `/auth/scopes` payload.

### `sa create [name]`

```bash
ixora sa create ci-nightly --scope agents:run --scope sessions:read --expires-in-days 30 -i prod
```

```text
Success: Created service account ci-nightly (principal sa:ci-nightly, owner bob), expires 2026-10-23 14:10 UTC.
Token (shown once; put it in your CI secret store now):
  agno_pat_5vNq3XkR9tLm2WcY7bP0dJ4hF8sA1gE6uZ3iO5nK7qT
Scopes: agents:run, sessions:read
Runs as sa:ci-nightly. IBM i tools use bob's connections: the agent's bindings, or bob's
default connection for agents bob applied.
```

| Flag | Purpose |
|---|---|
| `--scope <scope>` | Scope to grant; repeatable. Checked against `sa scopes` before the request |
| `--allow-privileged` | Required to grant a write, delete, or `service_accounts` scope |
| `--expires-in-days <n>` | Lifetime, 1 to 3650 days; default 90 |
| `--never-expires` | The token never expires |
| `--yes` | Without `--scope`, grant the default scopes instead of prompting |

- The name is a lowercase slug: up to 63 letters, digits, `_`, or `-`, starting with a letter or digit. With no name, a terminal asks for it.
- A name belongs to the first person who used it, including after revocation (`409 service_account_name_taken`).
- Only people mint service accounts.
- Without `--scope`, a terminal shows the scopes you can grant as a checklist. Privileged scopes appear only with `--allow-privileged`.
- With `--yes`, or without a terminal, the account gets the default scopes: `agents:run`, `teams:run`, `workflows:run`, `sessions:read`, `config:read`.
- The token goes to stdout alone; everything else goes to stderr. `-o json` prints the whole response, including the token. No later response shows the token.

Refusals:

```text
Error: Unknown scope 'agnets:run'. List the scopes you can grant with: ixora sa scopes
Error: Privileged scope(s) require allow_privileged_scopes=true: connections:write. Privileged tokens must be deliberate, never accidental. (400)
  Re-run with --allow-privileged.
Error: Cannot grant scope(s) you do not hold: config:write (403)
Error: The name 'ci' belongs to another user's service account. Choose another name. (409 service_account_name_taken)
```

### `sa list`

```text
  NAME         TOKEN              ACCOUNT-ID   CREATED AT   LAST USED   EXPIRES
 ───────────────────────────────────────────────────────────────────────────────
  ci-nightly   agno_pat_5vNq3Xk   3f0c2b1e     2m ago       just now    in 29d
```

- Lists your active service accounts.
- An admin sees every owner's accounts, with an `OWNER` column. `--mine` limits the list to the admin's own.
- `--all` adds revoked and expired accounts, with a `STATUS` column.
- `TOKEN` is the token's first 16 characters. Tokens are never listed.
- `-o wide` shows full IDs and timestamps.

### `sa revoke [name|id]`

```text
Success: Revoked ci-nightly (sa:ci-nightly). Its token is refused from now on; schedules it created stop firing.
```

- The next call with the token fails with `Invalid or expired service account token (401)`. The account's sessions, memories, and traces stay under `sa:ci-nightly`.
- With no name, a terminal lists the active accounts you can see, with their owner and expiry, and asks `Revoke ci-nightly (sa:ci-nightly)? Its token stops working.` (default no). Revoking by name does not ask.

### `sa rotate [name]`

```text
Success: Rotated ci-nightly (still sa:ci-nightly, owner bob), expires 2026-10-23 15:02 UTC.
Token (shown once):
  agno_pat_…
```

- Revokes the account, then mints it again with the same name, scopes, and lifetime.
- The new account keeps the identity `sa:ci-nightly` and its history.
- Only the owner can rotate an account, because a re-minted account belongs to whoever mints it. An admin can revoke it instead.
- If the re-mint fails after the revoke, the CLI prints the `ixora sa create` command that restores it.
- With no name, a terminal lists your own active accounts.

---

## Give each product its own service account

Mint one service account per product, client application, or business process that calls the agents API. Each one gets its own sessions, memories, and traces, so an admin can follow each product separately.

1. Mint the account with only the scope it needs:

   ```bash
   ixora sa create orders-portal --scope agents:order-holds:run
   ```

2. Configure the product to send the token as its bearer token.
3. Follow its activity (admin only):

   ```bash
   ixora sessions list --user-id sa:orders-portal
   ixora traces list --user-id sa:orders-portal
   ```

For a member, the instance ignores `--user-id` and lists the member's own sessions and traces.

The product's runs use your connections: the agent's bindings, or your default connection for built-in agents and agents you applied.

---

## Errors

| Message | Status and id | Fix |
|---|---|---|
| ``Your sign-in on <instance> was revoked. Sign in again with `ixora login -i <instance>`.`` | `401 session_revoked` | You signed out, an admin disabled you, or your key expired. Sign in again |
| `Your sign-in on <instance> is no longer valid. Sign in again: ixora login -i <instance>` | 401 from the key exchange | Same as above |
| `<instance> runs a pre-v1 image, which this CLI cannot sign in to. See <guide>` | 404 from the key exchange | Move the instance to v1 with the linked cutover guide |
| ``Authorization header missing. Sign in with `ixora login -i <instance>`, or pass a service-account token with --key-stdin or IXORA_KEY.`` | `401` | The CLI has no credential for the instance. Sign in, or pass a token |
| `Insufficient permissions. Required scope(s): …` | `403` | Your role or the token's scopes lack that scope |
| `Invalid or expired service account token` | `401` | The token was revoked or expired, or its owner was disabled |
| `… (401 service_account_exceeds_owner)` | `401` | The token holds a scope its owner's role no longer has. Mint a narrower one |
| `… (409 last_admin)` | `409` | Promote another user first |
| `… (429 rate_limited)` | `429` | Too many sign-in attempts. Wait, then try again |
