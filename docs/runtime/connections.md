# `ixora connections`

A connection is an IBM i sign-on stored on the instance: one system, one user profile, that profile's password, JDBC options, and the pinned TLS certificate of the system's Mapepire daemon (the IBM i database server the API connects to, port `8076` by default). Agents run their IBM i tools under connections.

Each profile slot an agent declares runs on the first of these that applies:

1. The connection **bound** to the slot with [`ixora agents bind`](agents.md#bind-agent_id-slotconnection). A binding applies to every user and to schedules. When it allows [override](agents.md#override), you run on your default connection instead, if you have one.
2. Your **default connection** ([`default`](#default-name----clear)), when you run a built-in agent or an agent you applied.
3. Nothing. The run is refused with a message that names the fix.

Working alone, you need no bindings: your first connection becomes your default, and the built-in agents and your own agents run on it. Bind a slot when:

- other users run the agent;
- a slot must run under a specific profile, such as a service profile;
- the agent runs on a [schedule](schedules.md). Schedules never use a default.

Rules that apply to every command:

- A connection belongs to the user who added it. Names are unique per owner.
- Only the owner can bind a connection or make it their default.
- Defaults are per user and per instance. Nothing syncs between instances; pass `-i/--instance` to set one on each.
- `<name>` also accepts the connection's ID. An admin reaches another user's connection as `<owner>/<name>`.
- The password goes from your prompt, or stdin, to the instance, which stores it encrypted in its vault. The CLI never writes it to disk, and no command prints it.
- "Stored password" means the copy on the instance. No command changes the password on the IBM i.
- Commands that change something name the instance in their output (`… on <instance>`).

```bash
ixora connections add [--host <host>] [--user <USER>] [--port 8076] [--name <name>] [--option key=value]... [--password-stdin] [--trust <sha256:…> | --yes]
ixora connections list [--all]
ixora connections get [name]
ixora connections check [name]
ixora connections update [name] [--option key=value]... [--unset-option key]... [--password-stdin] [--trust-new-certificate [--trust <sha256:…> | --yes]]
ixora connections remove [name...]
ixora connections default [name | --clear]
```

To read the IBM i as one of your connections while you build an agent, see [`ixora explore`](explore.md).

---

## In a terminal

With a terminal and table output, you can leave out what a command needs:

| Command | Left out | What happens |
|---|---|---|
| `add` | `--host`, `--user` | Asked for, then the certificate and password steps run as usual |
| `get` | `<name>` | Choose one of your connections |
| `check` | `<name>` | Choose one of your connections |
| `update` | `<name>` | Choose one of your connections. With no flags, then choose what to change: stored password, JDBC options, or pinned certificate |
| `remove` | `<name>...` | Choose one of your connections, then confirm (default no) |
| `default` | `<name>` | Choose one of your connections, or clear the default. Your current default is marked |

- Prompts write to stderr. Ctrl-C stops the command and changes nothing.
- With no connections, the command exits `1` and says to run `ixora connections add` first.
- A removal by an explicit name does not ask for confirmation.
- Without a terminal, or with `-o json` or `-o compact`, nothing is asked. A missing name or `--host`/`--user` exits `1` with an error that names it. `default` without a name shows your default.

---

## `add`

```bash
ixora connections add --host acmedev.example.com --user DEVUSER
```

```text
Certificate presented by acmedev.example.com:8076
  Subject      CN=acmedev.example.com
  Issuer       CN=acmedev.example.com (self-signed)
  Expires      2030-01-01T00:00:00Z
  Fingerprint  sha256:3f9c2e1d…
? Trust this certificate for acmedev.example.com? Yes
? Password for DEVUSER on acmedev.example.com: ********
Signed on to ACMEDEV (7.5) as DEVUSER
  Special authorities  *ALLOBJ *JOBCTL
  Group profile        (none)
Added connection devuser@acmedev on default
Default connection: devuser@acmedev
```

What `add` does:

1. The instance fetches the certificate the Mapepire daemon at `host:port` presents. The CLI shows its subject, issuer, expiry, and SHA-256 fingerprint.
2. You trust the certificate: answer the prompt, or pass `--trust <fingerprint>` (must match) or `--yes`. If you do not trust it, nothing is stored.
3. You enter the password at a masked prompt, or pipe it with `--password-stdin`.
4. The instance signs on as the user profile and reads the system name, release, special authorities, and group profile. It then stores the connection with the certificate pinned. Every later sign-on checks the pin.
5. If you had no default connection, this one becomes your default, and the output ends with `Default connection: <name>`.

A failed sign-on stores nothing. Its message says only whether the IBM i rejected the sign-on, the sign-on query failed, or the host could not be reached ([Errors](#errors)). The IBM i's own reason goes to the instance's log.

The instance looks a host name up with a 3-second limit. A name that takes longer reads as an unreachable host, so add a host with slow DNS by its IP address. When the instance is busy looking up other addresses, `add`, `check`, `update`, and agents' jobs on the connection fail with `the server is busy looking up other addresses; try again in a moment`. Run the command again in a moment.

| Flag | Default | Purpose |
|---|---|---|
| `--host <host>` | required; asked for in a terminal | Host running the Mapepire daemon |
| `--user <USER>` | required; asked for in a terminal | IBM i user profile: up to 10 letters, digits, `$`, `#`, `@`, or `_`, starting with a letter, `$`, `#`, or `@`; upper-cased |
| `--port <port>` | `8076` | Mapepire daemon port |
| `--name <name>` | `<user>@<system>` | Connection name, lower case, from the system name the IBM i reports (`devuser@acmedev`) |
| `--option key=value` | `access=read call` | JDBC option, repeatable ([below](#jdbc-options)) |
| `--password-stdin` | off | Read the password from stdin: all of it, minus one trailing newline |
| `--trust <fingerprint>` | none | Trust the certificate only if its fingerprint matches; no prompt |
| `--yes` | off | Trust the presented certificate; no prompt. A warning on stderr names the fingerprint it pins and the `--trust` value that pins only that one. An expired certificate is refused: pass `--trust` for it |

- A connection name is up to 64 letters, digits, `_`, `$`, `#`, `@`, `.`, or `-`. It cannot contain `/` or be a UUID.
- There is no `--password` flag: a password on the command line ends up in shell history.

### Scripts and CI

Without a terminal:

- `--host` and `--user` are required.
- The password must come from `--password-stdin`.
- The certificate needs `--trust` (or `--yes`), because stdin carries the password and cannot answer a prompt. Prefer `--trust` with the fingerprint you verified: `--yes` pins whatever certificate is presented.
- Without either, `add` prints the certificate to stderr, stores nothing, and exits `1` with the `--trust sha256:…` value to pass.

Prefer `--trust`: get the fingerprint out of band and pin exactly that certificate.

```bash
# Read the fingerprint from a machine you trust. --trust also accepts this AB:CD:… form.
openssl s_client -connect acmedev.example.com:8076 </dev/null 2>/dev/null \
  | openssl x509 -noout -fingerprint -sha256

printf '%s' "$DEVUSER_PASSWORD" | ixora connections add \
  --host acmedev.example.com --user DEVUSER \
  --password-stdin --trust sha256:3f9c2e1d…
```

Piped or with `-o json`, `add` prints the stored connection as JSON on stdout. The certificate details and prompts go to stderr.

### JDBC options

Options apply to every IBM i job opened through the connection. The instance passes any option the IBM i JDBC driver accepts. Keys and values cannot contain `;` or `=`. Common options:

| Key | Values |
|---|---|
| `access` | `read only` (SELECT only), `read call` (SELECT and CALL; the default), `all` (read and write) |
| `libraries` | Library list, comma-separated: `libraries=ORDLIB,QGPL` |
| `naming` | `system` or `sql` |
| `date format` | For example `iso`. Quote keys with spaces: `--option 'date format=iso'` |

`access` sets the connection's read-only floor, and the agent toolkit's statement check follows it for `validate_and_run_sql` and `run_write_tool`. `run_tool` runs only one SELECT, WITH, or VALUES statement, whatever the access. `access=all` opens writes, limited only by the user profile's authority, and the CLI warns when you set it. For writes, prefer SQL procedures called under `read call`.

---

## `list`

```bash
ixora connections list
ixora connections list --all          # every owner's connections (admin only)
ixora connections list --json name,user,special_authorities
```

```text
  NAME              SYSTEM    HOST                  USER      SPECIAL      ACCESS      AGENTS        DEFAULT
 ────────────────────────────────────────────────────────────────────────────────────────────────────────────
  devuser@acmedev   ACMEDEV   acmedev.example.com   DEVUSER   *ALLOBJ +1   read call   order-holds   *
  devuser-ro        ACMEDEV   acmedev.example.com   DEVUSER   *ALLOBJ +1   read only
```

- `HOST` includes `:port` when the port is not `8076`.
- `SPECIAL` is the special authorities, `AGENTS` the agents bound to the connection, and `DEFAULT` marks your default with `*`.
- `--all` adds an `OWNER` column. A member gets `403 admin_required`.
- `-o wide` lists every special authority and agent.
- `-o json` prints the full `{data}` payload. Each row carries `is_default` and `bound_agents`.

---

## `get <name>`

```bash
ixora connections get devuser@acmedev
ixora connections get devuser2/devuser2@acmedev     # admin: another user's connection
```

```text
Name:                 devuser@acmedev
ID:                   5f0b8a52-6a3e-4a0c-9d5e-2f1c0d9e8a71
Owner:                admin
Default:              yes
System:               ACMEDEV
Release:              7.5
Host:                 acmedev.example.com
Port:                 8076
User:                 DEVUSER
Special authorities:  *ALLOBJ *JOBCTL
Group profile:        (none)
JDBC options:         access=read call
Bound agents:         order-holds
TLS fingerprint:      sha256:3f9c2e1d…
Created:              2026-09-23T10:22:05Z
Updated:              2026-09-23T10:22:05Z
Last checked:         2026-09-23T11:00:00Z
Last used:            never
```

---

## `check [name]`

Signs on again with the stored password and refreshes the release, special authorities, and group profile. Run it after a change on the IBM i (a grant, a new group profile) or to confirm the stored password still works.

```bash
ixora connections check devuser@acmedev
ixora connections check                        # in a terminal: choose the connection
```

- Prints the same summary as `add`, then `Checked connection <name>`.
- Exits `1` when the sign-on fails.
- If the daemon now presents a different certificate, `check` fails with `certificate_mismatch` and prints the command that re-pins it.

---

## `update [name]`

Changes the stored password, JDBC options, or pinned certificate.

```bash
ixora connections update devuser@acmedev                          # prompt for the new stored password
printf '%s' "$NEW" | ixora connections update devuser@acmedev --password-stdin
ixora connections update devuser@acmedev --option libraries=ORDLIB,QGPL --unset-option naming
ixora connections update devuser@acmedev --trust-new-certificate  # show the new certificate, confirm, pin it
ixora connections update                                          # in a terminal: choose the connection, then what to change
```

```text
Success: Updated connection devuser@acmedev on default: stored password
```

With no flags, `update` prompts for a new stored password. Run it after the password changes on the IBM i. With flags, it changes only what they name and does not ask for a password.

With no name and no flags, in a terminal, you choose the connection and then what to change:

- **Stored password:** the masked prompt, as with no flags.
- **JDBC options:** type the options to set (`key=value`, separated by `;`) and the keys to remove (separated by `;`). They are checked like `--option` and `--unset-option`.
- **Pinned certificate:** as `--trust-new-certificate`: the certificate is shown and pinned after you confirm.

With no name and flags, you choose only the connection.

| Flag | Purpose |
|---|---|
| `--option key=value` | Set a JDBC option (repeatable) |
| `--unset-option <key>` | Remove a JDBC option (repeatable). Removing `access` restores `read call` |
| `--password-stdin` | Read the new stored password from stdin |
| `--trust-new-certificate` | Fetch the daemon's current certificate, show it, and pin it after you confirm. If it is already pinned, prints that it is unchanged and pins nothing |
| `--trust <fingerprint>` / `--yes` | With `--trust-new-certificate`: confirm without a prompt. Required without a terminal. `--yes` warns with the fingerprint it pins and refuses an expired certificate |

- The instance signs on with the new settings before it stores them. A failed sign-on changes nothing.
- A change takes effect on the next IBM i job. Agents pick it up without a restart.
- When `--option` and `--unset-option` leave the options as they were, `update` prints `The JDBC options are unchanged: <name> already has them.` and no `Updated connection` line. With other changes in the same call, the success line leaves out `JDBC options`.

---

## `remove [name...]`

```bash
ixora connections remove devuser-ro
ixora connections remove                       # in a terminal: choose one, then confirm
```

```text
Success: Removed connection devuser-ro on default
```

- Removes each connection and its stored password.
- A connection an agent is bound to is not removed. The command names the agents, continues with the rest, and exits `1`. Bind those agents' slots to another connection (`ixora agents bind`) or delete the agents first.
- Removing your default connection leaves you without one until you set another.
- `-o json` prints `{"removed": [...], "failed": [{"name", "error", "agents"}]}`.

---

## `default [name] | --clear`

Your default connection runs the unbound profile slots of built-in agents and of agents you applied (the version that runs was applied by you), and any agent's slot whose binding allows [override](agents.md#override). It never runs a scheduled run, and it runs another user's agent or an agent built in Studio only through such a binding.

```bash
ixora connections default                     # in a terminal: choose one, or clear it; otherwise show it
ixora connections default devuser@acmedev     # set it
ixora connections default --clear             # remove it
ixora connections default -o json             # show it
```

```text
Default connection on default: devuser@acmedev (DEVUSER on ACMEDEV)
```

- In a terminal, `default` with no name lists your connections, with the current default marked, and a choice to clear it. Choosing the current default changes nothing.

- Only your own connection can be your default. An admin who names another user's connection gets `403 connection_not_owned`.
- With no default, `default` exits `1` and says how to set one.
- Set and `--clear` print what changed on stderr.
- `-o json`: show and set print the connection (`is_default: true`); `--clear` prints `{"default_connection": null}`.
- [`ixora whoami`](access.md#whoami) also shows your default.

---

## Sign-on limits

The IBM i disables a user profile after a few rejected sign-ons in a row (`QMAXSIGN`, 3 as shipped), whoever signs on. So `add`, `check`, and `update` refuse a sign-on with `429 rate_limited`, without signing on, when:

- 2 sign-ons in a row as that user profile on that IBM i were rejected. This hold applies to everyone. It ends when a sign-on as that profile succeeds through Ixora, 24 hours after the last rejection, or when the instance restarts.
- Another of your sign-ons is still in progress.
- The IBM i rejected 5 of your sign-ons in the last 15 minutes.

A mistyped password costs one rejection and holds nothing. Agents keep running on stored connections during a hold. After the password changes on the IBM i, run `update` with the new password: two rejected `check`s first hold `update` too.

---

## Errors

| Error id | Status | Meaning |
|---|---|---|
| `signon_failed` | 400 | The sign-on failed. The message says which of three: the IBM i rejected it (a wrong or expired password, or an unknown or disabled user profile; it does not say which), the sign-on query failed, or the host could not be reached as a Mapepire daemon within 30 seconds. The IBM i's own reason goes to the instance's log |
| `rate_limited` | 429 | `add`, `check`, or `update` did not sign on: see [Sign-on limits](#sign-on-limits) |
| `certificate_mismatch` | 400 | The daemon presents a certificate other than the pinned one. If the change is expected, run `update <name> --trust-new-certificate` |
| `invalid_connection` | 422 | A host, user, name, fingerprint, or JDBC option is not acceptable |
| `connection_not_found` | 404 | No connection you can reach has that name or ID. A member reaches only their own connections |
| `connection_not_owned` | 403 | An admin named another user's connection where only your own counts: `default` or `explore` |
| `connection_name_taken` | 409 | You already have a connection with that name. Pass `--name` |
| `connection_in_use` | 409 | Agents are bound to the connection. Rebind them first |
| `credential_unreadable` | 409 | The stored password no longer decrypts (the row was edited outside Ixora, or its vault key is gone). Remove the connection and add it again. On `add`, the message can instead say that you already keep 256 stored secrets (connection passwords and toolkit header values), the most one person may: remove a connection or a toolkit first |
| `vault_unavailable` | 503 | The instance has no usable vault key file |
