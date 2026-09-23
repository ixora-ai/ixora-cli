# `ixora connections`

A connection is a sign-on stored on the instance: one IBM i system, one user profile, that profile's password, JDBC options, and the pinned TLS certificate of the system's Mapepire daemon. Agents run under connections. Each profile slot an agent declares runs on:

1. the connection **bound** to it with [`ixora agents bind`](agents.md#bind-agent_id-slotconnection), for everyone; else
2. your **default connection** ([`default`](#default-name----clear)), for your own runs of a built-in agent or of an agent you applied; else
3. nothing: the run is refused and names the fix.

Working alone, you need no bindings: your first connection becomes your default, and the built-in agents and the agents you apply run on it. Bind when other users run the agent, when a slot must run under a specific (service) profile, and for [schedules](schedules.md), which never use a default.

The same commands work against a laptop instance and a remote one; only the targeted instance differs. Defaults are per user and per instance: nothing syncs between instances, so a user of both sets one on each (`-i/--instance`). Commands that change something name the instance in their output (`… on <instance>`).

A connection belongs to the user who added it (the owner of the token the CLI sent). Names are unique per owner, and only the owner can bind a connection to an agent or make it their default.

The password goes from your prompt, or stdin, to the instance, which stores it encrypted in its vault. The CLI never writes it to disk and no command prints it. Commands that replace it say **stored password**: they never change the password on the IBM i.

```bash
ixora connections add --host <host> --user <USER> [--port 8076] [--name <name>] [--option key=value]... [--password-stdin] [--trust <sha256:…> | --yes]
ixora connections list [--all]
ixora connections get <name>
ixora connections check <name>
ixora connections update <name> [--option key=value]... [--unset-option key]... [--password-stdin] [--trust-new-certificate [--trust <sha256:…> | --yes]]
ixora connections remove <name>...
ixora connections default [<name> | --clear]
```

`<name>` also accepts the connection's ID. An admin reaches another user's connection as `<owner>/<name>`.

To read the IBM i as one of your connections while building an agent, see [`ixora explore`](explore.md).

---

## `add`

```bash
ixora connections add --host acmedev.example.com --user DEVUSER
```

```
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
Added connection devuser@acmedev on local
Default connection: devuser@acmedev
```

What happens, in order:

1. The instance fetches the certificate the Mapepire daemon at `host:port` presents. The CLI shows its subject, issuer, expiry, and SHA-256 fingerprint.
2. You trust it: answer the prompt, or pass `--trust <fingerprint>` (must match, no prompt) or `--yes`. A certificate you do not trust stores nothing.
3. You give the password: a masked prompt, or `--password-stdin`.
4. The instance signs on as the user profile, reads the system name, release, effective special authorities, and group profile, then stores the connection with the certificate pinned. Every later sign-on checks the pin; a changed certificate fails until you re-pin it with `update --trust-new-certificate`.
5. If you had no default connection, this one becomes it, and the output ends with `Default connection: <name>`.

A failed sign-on (wrong password, disabled profile, unreachable host) prints the reason from the IBM i and stores nothing.

| Flag | Required | Purpose |
|---|---|---|
| `--host <host>` | yes | Host running the Mapepire daemon |
| `--user <USER>` | yes | IBM i user profile to sign on as (case-insensitive) |
| `--port <port>` | no | Mapepire daemon port; default `8076` |
| `--name <name>` | no | Connection name; default `<user>@<system>` in lower case, using the name the IBM i reports (`devuser@acmedev`) |
| `--option key=value` | no | JDBC option, repeatable (see below) |
| `--password-stdin` | no | Read the password from stdin: all of it, minus one trailing newline |
| `--trust <fingerprint>` | no | Trust the certificate only if its fingerprint matches; no prompt |
| `--yes` | no | Trust whatever certificate is presented; no prompt |

There is no `--password` flag: a password on the command line ends up in shell history.

### Scripts and CI

Without a terminal, the password must come from `--password-stdin`, and the certificate needs `--trust` or `--yes` (stdin cannot answer a prompt once it carries the password). Without either, `add` prints the certificate to stderr, stores nothing, and exits 1 with the exact `--trust sha256:…` value to pass. Prefer `--trust`: get the fingerprint out of band and pin exactly that.

```bash
# The fingerprint, from a machine you trust. --trust accepts this AB:CD:… form too.
openssl s_client -connect acmeprod.example.com:8076 </dev/null 2>/dev/null \
  | openssl x509 -noout -fingerprint -sha256

printf '%s' "$OHINSPECT_PASSWORD" | ixora connections add \
  --host acmeprod.example.com --user OHINSPECT \
  --password-stdin --trust sha256:3f9c2e1d…
```

Piped or with `-o json`, `add` prints the stored connection as JSON on stdout; the certificate details and any prompts go to stderr.

### JDBC options

Options apply to every IBM i job opened through the connection. Any option the IBM i JDBC driver accepts is passed through as-is; common ones:

| Key | Values |
|---|---|
| `access` | `read only` (SELECT only), `read call` (SELECT and CALL; the default), `all` (read and write) |
| `libraries` | Library list, comma-separated: `libraries=ORDLIB,QGPL` |
| `naming` | `system` or `sql` |
| `date format` | e.g. `iso` (quote keys with spaces: `--option 'date format=iso'`) |

`access` is the read-only floor for the connection, and the agent toolkit's statement check follows it. `access=all` opens writes, limited only by the user profile's authority; the CLI warns when you set it. Prefer write tools that call SQL procedures under `read call`.

---

## `list`

```bash
ixora connections list
ixora connections list --all          # every owner's connections (admin only)
ixora connections list --json name,user,special_authorities
```

Output columns: `NAME`, `SYSTEM`, `HOST` (with `:port` when not 8076), `USER`, `SPECIAL` (special authorities), `ACCESS`, `AGENTS` (agents bound to it), `DEFAULT` (`*` on the owner's default). `--all` adds `OWNER`. `-o json` emits the full `{data}` payload; each row carries `is_default`.

---

## `get <name>`

```bash
ixora connections get devuser@acmedev
ixora connections get alice/alice@acmedev     # admin: another user's connection
```

```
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

## `check <name>`

Signs on again as the connection's user and refreshes the release, special authorities, and group profile. Prints the same summary as `add`, and exits `1` when the sign-on fails. Use it after a change on the IBM i (a grant, a new group profile) or to confirm a stored password still works.

```bash
ixora connections check ohrelease@acmeprod
```

When the daemon now presents a different certificate, `check` says so and prints the command that re-pins it.

---

## `update <name>`

```bash
ixora connections update ohinspect@acmeprod                        # prompt for the new stored password
printf '%s' "$NEW" | ixora connections update ohinspect@acmeprod --password-stdin
ixora connections update devuser@acmedev --option libraries=ORDLIB,QGPL --unset-option naming
ixora connections update devuser@acmedev --trust-new-certificate      # show the new certificate, confirm, pin it
```

With no flags, `update` prompts for a new stored password: the step after the password changes on the IBM i. With flags, it changes only what they name and asks for no password.

| Flag | Purpose |
|---|---|
| `--option key=value` | Set a JDBC option (repeatable) |
| `--unset-option <key>` | Remove a JDBC option (repeatable); removing `access` restores the default `read call` |
| `--password-stdin` | Read the new stored password from stdin |
| `--trust-new-certificate` | Fetch the daemon's current certificate, show it, and pin it after you confirm. Reports "unchanged" and pins nothing when the certificate is the one already pinned |
| `--trust <fingerprint>` / `--yes` | With `--trust-new-certificate`, confirm without a prompt (required without a terminal) |

A new stored password or certificate takes effect on the next IBM i job; agents pick it up without a restart.

---

## `remove <name>...`

```bash
ixora connections remove ohinspect@acmeprod ohrelease@acmeprod
```

Removes each connection and its stored password. A connection an agent is bound to is not removed: the command names the agents, carries on with the rest, and exits `1`. Bind those agents' profiles to another connection (`ixora agents bind`) or delete the agents first. Removing your default connection leaves you without one until you set another.

With `-o json`, the result is `{"removed": [...], "failed": [{"name", "error", "agents"}]}`.

---

## `default [<name>] | --clear`

Your default connection runs the profile slots that have no binding, when you run a built-in agent or an agent you applied (the version that runs was applied by you). It never runs another user's agent, an agent built in Studio, or a scheduled run: those need a binding.

```bash
ixora connections default                  # show it
ixora connections default devuser@acmedev     # set it
ixora connections default --clear          # remove it
```

```
Default connection on local: devuser@acmedev (DEVUSER on ACMEDEV)
```

You can make only your own connection your default. With no default, `default` exits `1` and says how to set one. `set` and `--clear` print what changed on stderr. With `-o json`, show and set print the connection (`is_default: true`) and `--clear` prints `{"default_connection": null}`. [`ixora whoami`](access.md#whoami) also shows your default.
