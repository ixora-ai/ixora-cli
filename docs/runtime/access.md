# Access: `login`, `logout`, `whoami`, `ui`, `users`, `service-accounts`

Two kinds of callers reach an instance:

- **People** sign in with a password or a one-time code. Each person holds one [role](roles.md): `admin`, `member`, or a role an admin defines. People own connections and bindings.
- **Service accounts** are machine identities for a product, a client application, a CI job, an MCP client, or a business process that calls the agents API. A person mints one that holds a role their own role covers. It runs as `sa:<name>` with its own sessions, memories, and traces. Its IBM i tools use its owner's connections. It reaches the agents, teams, and workflows its role allows, its owner's included.

A role is a named set of scopes. An admin defines roles with [`ixora roles`](roles.md), and what a person or a service account may do follows from the role it holds.

```bash
ixora login [--invite [code] | --invite-stdin] [--user <name>] [--password-stdin] [--label <label>]
ixora logout
ixora whoami
ixora ui [--ui-url <url>] [--print-url]

ixora users list
ixora users invite [name-or-email] [--role <role>] [--email <email>] [--expires-in-hours <n>]
ixora users role [name] [role]
ixora users edit <name> [--email <email> | --no-email] [--allow-control-plane | --no-allow-control-plane]
ixora users disable [name] [--yes]
ixora users enable [name]
ixora users reset [name] [--expires-in-hours <n>]
ixora users remove [name] [--yes]

# service-accounts has the alias sa
ixora sa create [name] [--role <role>] [--allow-privileged] [--expires-in-days <n> | --never-expires]
ixora sa role [name] [role] [--allow-privileged]
ixora sa list [--all] [--mine]
ixora sa revoke [name|id]
ixora sa rotate [name]
```

`users` needs the admin role. Members can run every other command here. [`roles`](roles.md), [`control-plane`](control-plane.md), [`mcp`](mcp.md), and [`audit`](audit.md) have their own pages.

**Omitted arguments.** In a terminal with table output, omit the name and the CLI asks for it: you type a new name (`users invite`, `sa create`) or choose an existing user or service account from a list. Each command lists only the users or accounts it applies to. `users role`, `sa create`, and `sa role` also ask for a role when you leave it out, and list the roles. `users invite` asks for one only when you leave out the name as well; with a name and no `--role`, the user gets the default role. Without a terminal, or with `-o json` or `-o compact`, the argument is required and the command fails with `Give <argument>, or run in a terminal to be asked`. Prompts write to stderr.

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
- **Access token.** An admin's access token carries the `agent_os:admin` scope. Every other access token carries no scopes: the instance reads the holder's role on each request, so a change to a role applies on the holder's next request, with no new sign-in. Each access token has an ID (`jti`) that [`ixora audit decisions`](audit.md#decisions) shows.
- **Any other value**, such as a service-account token, is sent as the bearer token unchanged. The instance reads the scopes stored on the account: its role's scopes, narrowed to what its owner's role grants.

The first admin of a new instance signs in with an invite code from the API container: `python -m auth invite admin --role admin`, then `ixora instances add … --invite` ([local-instance.md](../local-instance.md#4-create-the-first-admin)).

An instance started with `IXORA_AUTH=none` (local development only) runs every request as the built-in admin `local`. On such an instance, `login`, `logout`, `users`, `sa`, `mcp add`, and `roles` (except a plain `roles scopes`) fail with `409 auth_disabled`, `audit` reports that the trail is not available, and `ixora ui` opens the UI without a sign-in code.

---

## Who am I signed in as

In a terminal, every command that talks to an instance ends with a dim line on stderr: the instance, the user, and the role. `admin` shows in bold yellow.

```text
$ ixora agents list -i prod
  ID            RUNS AS                          MODEL                         APPROVALS   STATE
 ────────────────────────────────────────────────────────────────────────────────────────────────
  order-holds   devuser@acmedev (your default)   anthropic:claude-sonnet-4-6   confirm     ready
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
printf '%s\n' "$PASSWORD" | ixora login -i prod --user devuser --password-stdin
```

```text
Invited as devuser (member) on prod.
? Choose a password (12+ characters): ************
? Confirm password: ************
Success: Signed in to prod as devuser (member). Sign-in key SYSTEM_PROD_AGENTOS_KEY (expires 2026-12-22) stored in the OS keyring.
```

| Flag | Purpose |
|---|---|
| `--invite [code]` | Redeem a one-time invite or reset code (`ixc_…`) and set a new password. Without a value, a terminal prompts for the code, masked |
| `--invite-stdin` | Read the code from stdin. With `--password-stdin`, stdin carries the code, a newline, then the new password |
| `--user <name>` | User to sign in as; prompted in a terminal |
| `--password-stdin` | Read the password from stdin (all of it, minus one trailing newline). With `--invite` or `--invite-stdin`, it is the new password |
| `--label <label>` | Name of the sign-in key, 1 to 64 characters with no control characters; default: the host name |

- With `--invite`, the CLI first sends only the code. The instance answers that a new password is needed, and the CLI prompts for one. The code stays unused until the password is set. Setting the password takes a password check slot, so a busy instance can answer `429 rate_limited`; the code stays unused, so try again.
- Without `--invite`, the CLI signs in with a user name and password.
- A user name that no user can have, such as one with a capital letter, is refused with `422 invalid_request` before any password check. User names are lower case.
- The instance checks at most 4 passwords at once. A password sign-in waits up to 15 seconds for a turn, then fails with `429 rate_limited`. Try again.
- Passwords are 12 to 1024 characters.
- The sign-in request may hold 16 KiB. A larger one is refused with `413 request_too_large` before it is read.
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

See [`instances add`](../instances.md#ixora-instances-add--register-an-instance).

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
- To sign in again, run `ixora login -i <instance>`. An admin who lost their password gets a reset code with `python -m auth invite <name> --role admin` in the API container.

---

## `whoami`

Shows who the instance thinks you are, your role, your scopes, and your [default connection](connections.md#default-name----clear).

```text
$ ixora whoami -i prod
User:                devuser
Kind:                user
Role:                analyst
Scopes:              agents:read, agents:run, config:read, sessions:read
Default connection:  devuser@acmedev
Signed in with:      cli key ixp_2mWc… (devuser-laptop), expires 2026-12-22
```

With a service-account token:

```text
$ printf '%s' "$IXORA_SA_TOKEN" | ixora --url https://ixora-api.example.com --key-stdin whoami
User:                sa:ci-nightly
Kind:                service account (owner devuser)
Role:                ops
Owner role:          analyst
Scopes:              agents:read, agents:run
Default connection:  devuser@acmedev (devuser's)
Signed in with:      agno_pat_… (ci-nightly), expires 2026-10-23
```

- `Role` is the role you hold. A service account shows two: its own `Role`, and the `Owner role` its scopes may never exceed. An account minted before roles shows `Role: (none: minted before roles)`.
- `Scopes` are what you may do now: the scopes of your role. A role with more than five scopes shows its count and the first and last few. An admin's scopes show as `agent_os:admin`. A service account shows the scopes stored on the account, which are its role's scopes within its owner's role.
- A service account shows its owner's default connection, because its IBM i tools run on its owner's connections.
- A bootstrap key (set with `IXORA_ADMIN_TOKEN_SHA256`) shows as `bootstrap key (ixp_…), never expires`.
- A service-account token shows as its `agno_pat_` prefix and the service account's name, never any part of the secret.
- `-o json` prints the `/auth/me` payload with every scope.

---

## `ui`

Opens the web UI signed in as you.

```bash
ixora ui                                   # a local instance
ixora ui -i prod --ui-url https://ixora.example.com
```

```text
Success: Opened http://localhost:13000/login#code=ixc_…&endpoint=http%3A%2F%2F127.0.0.1%3A18000 (single use, expires in 60 s)
```

- The CLI asks the instance for a single-use sign-in code, valid for 60 seconds, and opens the UI with it.
- The browser gets a 7-day browser sign-in key. After 7 days, run `ixora ui` again.
- A local instance's UI is taken to be `http://localhost:13000`, the release compose file's default; pass `--ui-url` if you changed `IXORA_UI_PORT`. A remote instance needs `--ui-url`, over `https://` unless it is on this machine ([Transport security](../global-options.md#transport-security)).
- If no browser opens, the command prints the URL.
- `--print-url` prints the URL, code included, instead of opening a browser. Without it, `-o json` shows the URL with the code replaced by `ixc_…`: `{url, expires_at, opened}`.
- Only people get codes. A service-account token is refused with `403 people_only`.

---

## `users`

Admins invite people and manage their access.

- A user's status is `invited` until they redeem their code, then `active`, or `disabled`.
- A user name is up to 64 lowercase letters, digits, `.`, `_`, or `-`, starting with a letter or digit.
- A user holds one role, any role on the instance ([`roles list`](roles.md#list)). A user with no role cannot sign in: `403 no_role`. An admin gives one with `users role`.
- The last active admin cannot be demoted or disabled (`409 last_admin`).

### `users invite [name-or-email]`

```bash
ixora users invite devuser -i prod                                     # the default role
ixora users invite william.smith@ibm.com -i prod                       # named william.smith; can also sign in from os.agno.com
ixora users invite bill --email william.smith@ibm.com -i prod          # choose the name yourself
ixora users invite devuser --role admin --expires-in-hours 24 -i prod  # another role, a 24-hour code
ixora users invite devuser --role analyst -i prod                      # a role an admin defined
ixora users invite -i prod                                             # type the name, choose the role
```

```text
Success: Invited devuser (member) to prod. One-time code, expires 2026-09-26 14:05 UTC:
    ixc_4GkT0vR8yM2nQ6wZ1sD5fH9jL3pX7bC0eA4uI8oK2tQ2Hs7Dm1
  Send devuser the code and the API URL (https://ixora-api.example.com). devuser redeems it with
    ixora instances add --id prod --agentos-url https://ixora-api.example.com --invite   (asks for the code)
  or on the UI sign-in page under "Have an invite code?".
```

- The code goes to stdout alone; everything else goes to stderr.
- `--role` takes any role on the instance. Without it, the user gets the instance's default role, `member` unless an admin changed it with `roles edit <role> --default`. With no name, a terminal asks for the name, then the role, with the default role first and selected, unless `--role` is given.
- A role that does not exist fails with `404 role_not_found`.
- `--expires-in-hours` is 1 to 720; the default is 72.
- An existing name fails with `409 user_exists`. Use `users reset`, or `users enable` for a disabled user.
- An email, as the argument or with `--email`, is the os.agno.com account the user signs in as once the instance is [connected](control-plane.md). Given as the argument, the server names the user from the part before the `@`, lowercase, adding `-2`, `-3` and so on when the name is taken. Another user with the same email fails with `409 email_taken`.

**Lockout recovery.** When no admin can sign in, the API logs a warning at boot that says to run `python -m auth invite <name> --role admin` in the API container. The command creates the user, or re-enables an existing one, sets the role, and prints a new code.

### `users list`

```text
  NAME      ROLE     STATUS    LAST SIGN-IN   SERVICE ACCOUNTS   INVITED BY
 ───────────────────────────────────────────────────────────────────────────
  admin     admin    active    2m ago         0                  -
  devuser   member   invited   -              0                  admin
```

- `SERVICE ACCOUNTS` counts the user's active service accounts.
- `ROLE` is `-` for a user who holds no role.
- `-o wide` adds `EMAIL` and `OS.AGNO.COM`. `OS.AGNO.COM` shows the user's last sign-in from os.agno.com, `not seen yet` when they have an email and have not signed in there, and `not allowed (admin)` for an admin without the allowance.

### `users edit <name>`

```bash
ixora users edit devuser --email dev.user@ibm.com -i prod   # devuser signs in from os.agno.com as dev.user@ibm.com
ixora users edit admin --email me@ibm.com --allow-control-plane -i prod
ixora users edit devuser --no-email -i prod                 # no more os.agno.com sign-in
```

- `--email` sets the os.agno.com account the user signs in as ([`control-plane`](control-plane.md)). A changed email, `--no-email`, and `--no-allow-control-plane` sign the user out of os.agno.com at their next request.
- An admin signs in from os.agno.com only with `--allow-control-plane`, because whoever controls that os.agno.com account controls the instance. Members need no allowance.
- `409 email_taken` when another user has the email.

### `users role [name] [role]`

```bash
ixora users role devuser analyst -i prod
```

```text
Success: devuser is now analyst.
  Re-scoped 1 service account to devuser's new role: deploy-bot.
  devuser's open sessions pick up the new role on their next request.
```

- `role` is any role on the instance. A role that does not exist fails with `404 role_not_found`.
- The change applies on devuser's next request, in the CLI and the UI, with no new sign-in.
- **Service accounts follow the owner.** Every service account devuser owns that holds a role is re-scoped to that role's scopes within devuser's new role. A narrower role narrows them and a wider one widens them. None is revoked. The line `Re-scoped …` names them.
- An account minted before roles is not re-scoped. If devuser's new role no longer covers its scopes, its token is refused (`401 service_account_exceeds_role`) until `ixora sa role` gives it a role.
- The last active admin cannot be moved to another role (`409 last_admin`).
- With no name, a terminal lists every user with their role and status. With no role, it lists the roles, default first, and shows the current one disabled.

### `users disable [name]`

```text
Disable devuser on prod? This will:
  - sign devuser out everywhere
  - revoke devuser's 1 active service account: ci-nightly
  - make 1 binding on devuser's connections refuse at the next tool call: order-holds → devuser/devuser@acmedev
  - refuse schedules owned by devuser or sa:ci-nightly when they fire
Continue? (y/N) y
Success: Disabled devuser.
  Sign-in keys:      2 revoked
  Service accounts:  revoked ci-nightly
  Bindings:          order-holds/default (devuser/devuser@acmedev) refuses with connection_owner_disabled.
                     Rebind: ixora agents bind order-holds default=<connection>
  Schedules:         owners devuser, sa:ci-nightly are refused when they fire
  Kept:              devuser's connections devuser@acmedev and their sealed passwords.
                     Remove them with: ixora connections remove devuser/devuser@acmedev
```

- Revokes every sign-in key and service account the user owns.
- The user's next request, from an open CLI or UI, fails with ``Your sign-in on prod was revoked. Sign in again with `ixora login -i prod`. (401 session_revoked)``.
- The user's connections and passwords stay. A binding on one of them refuses until the agent is bound to another connection.
- The user's personal toolkits and header values stay, but the toolkits stop working: agents run without them, and `ixora toolkits test` fails with `409 toolkit_owner_disabled`. Instance toolkits the user added keep working. See [Whose credentials a run uses](toolkits.md#whose-credentials-a-run-uses).
- The confirmation lists what will change. `--yes` skips it and is required without a terminal.
- With no name, a terminal lists the users not yet disabled, except you, then confirms as above. To disable yourself, give your name.

### `users enable [name]` and `users reset [name]`

```bash
ixora users enable devuser -i prod && ixora users reset devuser -i prod
```

```text
Success: Enabled devuser.
Success: Reset code for devuser, expires 2026-09-24 15:20 UTC:
    ixc_…
```

- `enable` restores the account, not its credentials. Follow it with `reset`.
- `reset` issues a new one-time code and voids the user's unused codes. A user who never signed in gets an invite code (72 h); anyone else gets a reset code (24 h), which also revokes the user's sign-in keys when redeemed.
- `--expires-in-hours` overrides the lifetime (1 to 720).
- A disabled user fails with `409 user_disabled`.
- With no name, a terminal lists the disabled users for `enable` and the other users for `reset`.

### `users remove [name]`

```text
Remove devuser (member, active) from prod? This deletes, for good:
  Connections:       devuser@acmedev
  Service accounts:  ci-nightly
  Toolkits:          github
  Agents:            order-holds
  Bindings:          order-holds/default (devuser@acmedev)
  Rows:              41 rows in 11 tables
    ai.agno_memories          6
    ai.agno_runs              12
    ai.agno_service_accounts  1
    ai.agno_sessions          12
    …
Continue? (y/N) y
Success: Removed devuser. The name is free for a new invite.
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
  - `admin` while a bootstrap key is configured (`IXORA_ADMIN_TOKEN_SHA256`): `409 bootstrap_admin`, because the next start would re-create it. Unset the variable and restart first.

---

## `service-accounts` (`sa`)

A service account holds one [role](roles.md), and its token carries that role's scopes.

- **Minting.** `sa create --role <role>` gives the account the role. `sa role` changes it later. The role must be within your own: you can give an account only a role whose scopes your role holds.
- **Its scopes.** The account's scopes are its role's scopes, narrowed to what its owner's role grants. `sa list` marks a narrowed account `(clamped)`.
- **What it reaches.** Within its role, the account sees and runs every published agent, team, and workflow, its owner's and the instance's included, as `sa:<name>`. A role with `agents:<agent-id>:read` and `agents:<agent-id>:run` reaches that agent, over REST and over [MCP](mcp.md), and nothing else. Listing it with `get_agentos_config` also needs `config:read`.
- **What it changes.** Only the components it created, which it owns as `sa:<name>`. A write to its owner's agent, team, or workflow is `403`. Its owner's drafts stay the owner's: the account gets `404`, as every other caller does.
- **Its own history.** Its sessions, memories, and traces are stored under `sa:<name>`, apart from its owner's. The account cannot read its owner's. An admin follows the account with `--user-id sa:<name>`.
- **Following the role.** When an admin edits the role, or the owner's role changes, the instance re-scopes the account at once. A re-scope narrows or widens the account and never revokes it.
- **Before roles.** An account minted before roles shows `-` as its role. It keeps its stored scopes, is not re-scoped, and is refused with `401 service_account_exceeds_role` if its owner's role stops covering them. `sa role` gives it a role. `sa rotate` refuses it until then.
- **The system account.** The instance has one service account of its own, `scheduler-worker`, which holds the locked [`scheduler` role](roles.md#built-in-roles) and fires every schedule and Routine. Nobody owns it, and nobody can mint its name, give it another role, rotate it or revoke it (`403 system_service_account`). Nobody else can be given the `scheduler` role (`409 role_reserved`).
- **Who.** Only people mint service accounts: a service-account token gets `403 people_only`. A role is the only way to give an account scopes. There is no per-account scope flag: for one agent, an admin creates a role with `agents:<agent-id>:read` and `agents:<agent-id>:run` ([example](#give-each-product-its-own-service-account)).

### `sa create [name]`

```bash
ixora sa create ci-nightly --role ops --expires-in-days 30 -i prod
```

```text
Success: Created service account ci-nightly (principal sa:ci-nightly, owner devuser), expires 2026-10-23 14:10 UTC.
Token (shown once; put it in your CI secret store now):
  agno_pat_5vNq3XkR9tLm2WcY7bP0dJ4hF8sA1gE6uZ3iO5nK7qT
Role: ops (2 scopes)
Runs as sa:ci-nightly. IBM i tools use devuser's connections: the agent's bindings, or devuser's
default connection for agents devuser applied.
```

| Flag | Purpose |
|---|---|
| `--role <role>` | The role the account holds. See [`roles list`](roles.md#list) |
| `--allow-privileged` | Required for a role that grants a write, delete, or `service_accounts` scope |
| `--expires-in-days <n>` | Lifetime, 1 to 3650 days; default 90 |
| `--never-expires` | The token never expires |

- The name is a lowercase slug: up to 63 letters, digits, `_`, or `-`, starting with a letter or digit. With no name, a terminal asks for it.
- A name belongs to the first person who used it, including after revocation (`409 service_account_name_taken`). An active account of the same name fails with `409 service_account_exists`: rotate or revoke it.
- Without `--role`, a terminal shows the roles with the default first. A role beyond yours is disabled: `exceeds your role`. Choosing a privileged role asks `Role <role> grants write or delete scopes (<n>). Grant them to <account>?`, and a no prints `Nothing changed.` Without a terminal, the command fails before any request: ``Pass --role <role>. List roles with `ixora roles list`.``
- A privileged role given with `--role` and no `--allow-privileged` is refused by the instance, and the CLI adds `Re-run with --allow-privileged.` to the message.
- A member's account expires within 90 days. Only an admin mints a longer-lived or a never-expiring one (`403 service_account_lifetime`).
- The token goes to stdout alone; everything else goes to stderr. `-o json` prints the whole response, including the token. No later response shows the token.
- For an MCP client, [`ixora mcp add`](mcp.md) mints the account and prints the client's configuration.

Refusals:

```text
Error: No role 'analyts'. List roles with `ixora roles list`. (404 role_not_found)
Error: Role 'member' grants privileged scope(s): agents:delete, approvals:write, components:delete, … (400 privileged_scopes)
  Re-run with --allow-privileged.
Error: Role 'admin' grants scopes devuser's role does not: agent_os:admin. (403 role_exceeds_owner)
Error: An active service account named 'ci-nightly' exists. Rotate it with `ixora sa rotate ci-nightly`, or revoke it first. (409 service_account_exists)
Error: The name 'ci' belongs to another user's service account. Choose another name. (409 service_account_name_taken)
```

### `sa role [name] [role]`

```bash
ixora sa role legacy-bot ops -i prod
```

```text
Success: legacy-bot now holds role ops: 2 scopes.
```

- Sets the role an account holds, in place. The token does not change. The account's scopes become the new role's, within its owner's role, from its next request.
- Use it to give an account minted before roles a role, or to move an account to another role.
- You can set the role of your own accounts. An admin can set anyone's. The role must be within the owner's role (`403 role_exceeds_owner`), and a privileged role needs `--allow-privileged` (`400 privileged_scopes`).
- With no name, a terminal lists your active accounts (an admin's list holds everyone's). With no role, it lists the roles as `sa create` does, including the privileged confirmation. Without a terminal, give both.
- An account that is not yours, revoked, or expired fails with `404 service_account_not_found`.
- `-o json` prints the account.

### `sa list`

```text
  NAME         ROLE         SCOPES   TOKEN              ACCOUNT-ID   CREATED AT   LAST USED   EXPIRES
 ───────────────────────────────────────────────────────────────────────────────────────────────────
  ci-nightly   ops          2        agno_pat_5vNq3Xk   3f0c2b1e     2m ago       just now    in 29d
  legacy-bot   -            1        agno_pat_9xYzAbC   1a7f0000     20d ago      -           in 70d
```

- Lists your active service accounts.
- An admin sees every owner's accounts, with an `OWNER` column. `--mine` limits the list to the admin's own.
- The instance's system account shows as `scheduler-worker (system)`, with role `scheduler` and owner `-`. `-o json` marks it `system: true`.
- `--all` adds revoked and expired accounts, with a `STATUS` column.
- `ROLE` is the role the account holds: `-` for an account minted before roles, and `ops (clamped)` when its owner's role narrows what the role grants. `SCOPES` counts the scopes the account holds now.
- `TOKEN` is the token's first 16 characters. Tokens are never listed.
- `-o wide` shows full IDs and timestamps.

### `sa revoke [name|id]`

```text
Success: Revoked ci-nightly (sa:ci-nightly). Its token is refused from now on; schedules it created stop firing.
```

- The next call with the token fails with `Invalid or expired service account token (401)`. The account's sessions, memories, and traces stay under `sa:ci-nightly`.
- With no name, a terminal lists the active accounts you can see, with their owner and expiry, and asks `Revoke ci-nightly (sa:ci-nightly)? Its token stops working.` (default no). Revoking by name does not ask.
- The instance refuses to revoke the system account `scheduler-worker` (`403 system_service_account`).
- An expired account can be revoked by name or ID, though the terminal list shows only active accounts. A role is not deleted while an unrevoked account holds it, expired or not, so revoke it to free the role.

### `sa rotate [name]`

```text
Success: Rotated ci-nightly (still sa:ci-nightly, owner devuser), expires 2026-10-23 15:02 UTC.
Token (shown once):
  agno_pat_…
```

- Revokes the account, then mints it again with the same name, role, and lifetime. The scopes follow the role.
- The new account keeps the identity `sa:ci-nightly` and its history.
- Only the owner can rotate an account, because a re-minted account belongs to whoever mints it. An admin can revoke it instead.
- The system account cannot be rotated. The CLI looks the account up and refuses before it sends the revoke, so nothing changes. An admin sees `scheduler-worker is a system account: the instance manages it, so its token cannot be rotated.` A member does not see the system account in their list of service accounts, so a member gets `No active service account 'scheduler-worker'.` instead. With no name, a terminal never offers it.
- Both refusals below come before the revoke, so a refused rotation leaves the old token working:
  - An account minted before roles: ``ci-bot has no role (minted before roles). Set one first: `ixora sa role ci-bot <role>`.``
  - A role your own role no longer covers: ``Your role no longer covers role ops, so a new token cannot be minted. Pick another: `ixora sa role ci-nightly <role>`.``
- If the re-mint fails after the revoke, the CLI prints the `ixora sa create <name> --role <role>` command that restores it.
- With no name, a terminal lists your own active accounts.

---

## Give each product its own service account

Mint one service account per product, client application, or business process that calls the agents API. Each one gets its own sessions, memories, and traces, so an admin can follow each product separately.

1. An admin creates a role that grants only what the product needs, once:

   ```bash
   ixora roles create orders-portal --scope agents:order-holds:read --scope agents:order-holds:run
   ```

2. Mint the account with that role. The person who mints it must hold the role's scopes. An admin holds every scope:

   ```bash
   ixora sa create orders-portal --role orders-portal
   ```

3. Configure the product to send the token as its bearer token.
4. Follow its activity (admin only):

   ```bash
   ixora sessions list --user-id sa:orders-portal
   ixora traces list --user-id sa:orders-portal
   ixora audit decisions --search sa:orders-portal
   ```

For a member, the instance ignores `--user-id` and lists the member's own sessions and traces.

To widen or narrow what the product may do later, edit the role: `ixora roles edit orders-portal --add agents:read`. The account follows at once, with no new token.

The product runs `order-holds` whoever applied it, because the role grants it and the agent is published. If you applied it, you stay its owner: the account can run it but not change it.

The product's runs use your connections: the agent's bindings, or your default connection for built-in agents and agents you applied.

---

## Errors

| Message | Status and id | Fix |
|---|---|---|
| ``Your sign-in on <instance> was revoked. Sign in again with `ixora login -i <instance>`.`` | `401 session_revoked` | You signed out, an admin disabled you, or your key expired. Sign in again |
| `Your sign-in on <instance> is no longer valid. Sign in again: ixora login -i <instance>` | 401 from the key exchange | Same as above |
| `<instance> runs a pre-v1 image, which this CLI cannot sign in to. See <guide>` | 404 from the key exchange | Move the instance to v1 with the [preview-to-v1 cutover guide](https://github.com/ixora-ai/ixora/blob/main/docs/release-notes/v1.md) |
| ``Authorization header missing. Sign in with `ixora login -i <instance>`, or pass a service-account token with --key-stdin or IXORA_KEY.`` | `401` | The CLI has no credential for the instance. Sign in, or pass a token |
| `Insufficient permissions. Required scope(s): …` | `403` | Your role or the token's scopes lack that scope |
| `Invalid or expired service account token` | `401` | The token was revoked or expired, or its owner was disabled |
| `… (401 service_account_exceeds_role)` | `401` | The account holds a scope its owner's role or its own role no longer grants. Set its role again: `ixora sa role <name> <role>` |
| `… (401 session_stale)` | `401` | Your role changed under an open access token. The CLI exchanges the key for a new token and retries once, so you rarely see it |
| `… (403 no_role)` | `403` | The user, or a service account's owner, holds no role. An admin sets one: `ixora users role <name> <role>` |
| `… (403 role_exceeds_owner)` | `403` | The role grants a scope your role does not. Choose a role within yours (`ixora roles list` marks them `GRANTABLE`) |
| `… (400 privileged_scopes)` | `400` | The role grants write, delete, or `service_accounts` scopes. Re-run with `--allow-privileged` |
| `… (403 service_account_lifetime)` | `403` | A member's service account expires within 90 days. Lower `--expires-in-days`, or ask an admin |
| `… (403 service_account_mint_moved)` | `403` | The instance mints service accounts only with a role. Use `ixora sa create --role` |
| `… (403 system_service_account)` | `403` | `scheduler-worker` is the instance's own account: it cannot be minted, given another role, rotated or revoked. Leave it alone |
| `… (409 role_reserved)` | `409` | Only `scheduler-worker` holds the `scheduler` role. Give the user or account another role |
| `… (403 schedule_owner_denied)` | `403` | A schedule's owner no longer holds a scope its run needs. Give the owner's role that scope, or move the schedule |
| `… (403 authz_read_only)` | `403` | The instance's `/authz` API is read-only. Change roles with `ixora roles` |
| `… (403 people_only)` | `403` | A service account tried something only a person may do, such as minting an account or changing a role |
| `… (409 last_admin)` | `409` | Promote another user first |
| `… (429 rate_limited)` | `429` | Signing in: too many attempts, or no password check was free for 15 seconds. `connections add`, `check`, or `update`: a [sign-on limit](connections.md#sign-on-limits). `explore`: you have 4 requests open. Wait, then try again |

Role refusals (`role_not_found`, `role_in_use`, and the rest) are in [`roles`](roles.md#errors). The audit trail's are in [`audit`](audit.md#errors).
