# `ixora connections`

A connection is a database sign-on stored on the instance. Each one has a type (`ibmi`, `postgres`, `mysql`, `sqlite`, or another [MCP Toolbox](https://github.com/googleapis/genai-toolbox) source type) and a source document that says where the database is and which login to use. The document names its secrets as `${NAME}` references, such as `password: ${PASSWORD}`, and the instance keeps their values in its vault. An IBM i connection also pins the TLS certificate of the system's Mapepire daemon (the IBM i database server the API connects to, port `8076` by default).

A connection has one of two scopes:

- A **personal** connection belongs to the user who added it. Only its owner reads, changes, checks and removes it, and an admin can read it.
- An **instance** connection is added and changed by an admin. Every member sees it in `list`, reads it and checks it. It keeps working after the admin who added it is disabled.

An agent's inline source (`sources:` in an `ixora/v3` manifest) is stored as an **agent-owned** connection. It shows in `list --all` for admins, is named by its ID, and changes only through `ixora agents apply` and `ixora agents delete`.

Rules that apply to every command:

- `<name>` also accepts the connection's ID. A name means your personal connection, else the instance one; `--scope personal` or `--scope instance` picks one when both exist. An admin reaches another user's personal connection as `<owner>/<name>`.
- The CLI never writes a secret to disk and no command prints one. `${PASSWORD}` comes from `--password-stdin` or a masked prompt. Every other `${NAME}` comes from the environment (a `ref+keyring://` or `ref+cmd://` value is resolved), else a masked prompt.
- "Stored password" means the copy on the instance. No command changes a password on the database.
- Give each login only the grants your agents need. Ixora does not check statements on a Toolbox type. `access: read_only` sets the session default on `postgres` and `mysql` and opens `sqlite` with `mode=ro`, and on every other type only the login's or identity's grants, or the type's own read-only field, limit the connection. Either way the grants are the real limit.

```bash
ixora connections add <name> --type <type> [--host <host>] [--port <port>] [--user <user>] [--database <db>]
                             [--database-url <url>] [--set key=value]... [--access read_only|read_write]
                             [--option key=value]... [--scope personal|instance]
                             [--password-stdin] [--trust <sha256:…> | --yes]
ixora connections add <name> -f <document.yaml> [--scope personal|instance] [--password-stdin] [--trust <sha256:…> | --yes]
ixora connections list [--all] [--type <type>] [--scope personal|instance]
ixora connections get [name] [--scope …]
ixora connections check [name] [--scope …]
ixora connections update [name] [-f <file> | --set key=value… --unset key… --option key=value… --unset-option key…]
                                [--secret NAME]... [--password-stdin] [--trust-new-certificate [--trust <sha256:…> | --yes]] [--scope …]
ixora connections remove [name...] [--scope …]
```

To read a database as one of your connections while you build an agent, see [`ixora explore`](explore.md).

---

## In a terminal

With a terminal and table output, `get`, `check`, `update` and `remove` without a name let you choose one of the connections you can see. A picked removal asks for confirmation (default no).

Without a terminal, or with `-o json`, nothing is asked: a missing name exits `1` with an error that names it.

---

## `add <name>`

`add` builds the document, signs on with it, and stores the connection only if the sign-on succeeds.

```bash
printf '%s' "$CRM_PASSWORD" | ixora connections add crm_ro --type postgres \
  --host db.example.com --port 5432 --database crm --user crm_ro --scope instance --password-stdin
```

```text
Added connection crm_ro (postgres, instance).
Give this login only the grants your agents need.
```

The server's check of the document can return warnings, which `add` and `update` print on stderr as `agents apply` does for an inline source, for example that `access: read_only` is not enforced for the type, or that the document writes a credential as literal text. With `-o json` they are in the response's `warnings` field.

### The document

Without `-f`, `--type` is required and the CLI builds the document from the flags:

| Flag | Purpose |
|---|---|
| `--type <type>` | `ibmi`, `postgres`, `mysql`, `sqlite`, or another Toolbox source type |
| `--host`, `--port`, `--user`, `--database` | Write exactly the keys `host`, `port`, `user` and `database`, and `--user` adds `password: ${PASSWORD}`. For `sqlite`, `--database` is the file. A type whose keys have other names, such as falkordb's `username`, takes them through `--set`, and so does an IAM login without a password (`--set user=<name>`) |
| `--database-url <url>` | `postgres` and `mysql` only: `postgres://user@host:5432/database` is split into host, port, user and database. A URL with a password, a query string or a fragment is refused before any request; pass other keys with `--set` |
| `--set key=value` | Any other document key, repeatable. A value that parses as JSON is sent as that value: a number, `true`, `false`, `null`, a list such as `--set addresses='["https://es:9200"]'` or a mapping such as `--set queryParams='{"sslmode":"require"}'`; anything else is text. A text or a number at a credential key (a password, secret, token, API key and the like), at any depth, takes only a reference; only `true` and `false` are let through, and so does the password of a URL: `--set apiKey='${API_KEY}'` with `API_KEY` exported or typed at the masked prompt, or `${PASSWORD}` with `--password-stdin`. The CLI refuses a literal one by its path, such as `headers.Authorization`, without printing the value. A key that matches the name rule but is not a secret goes in a document passed with `-f` |
| `--access <level>` | `read_only` (the default) or `read_write`. `read_only` sets the session default on `postgres` and `mysql` and opens `sqlite` read-only; on any other type the instance warns that it is not enforced. Not for `ibmi`, whose access is the JDBC option `access` |
| `--option key=value` | `ibmi` only: a JDBC option, repeatable ([below](#jdbc-options)) |

The document holds exactly the keys the flags name. The CLI adds `password: ${PASSWORD}` only when the flags ask for a login: when you give a user (`--user`, or one inside `--database-url`), or when you pass `--password-stdin` and no `--set` value references `${PASSWORD}` already. It reads the value from `--password-stdin` or a masked prompt. A type that takes a password without a user, such as `redis`, writes `--set password='${PASSWORD}'`, and a login without a password, such as a Cloud SQL or AlloyDB IAM sign-in, writes `--set user=<name>` in place of `--user`. The flag is `--database-url` because the global `--url` names the instance.

With `-f <file>`, the file is the whole document, in YAML or JSON, and the type flags are refused beside it:

```yaml
type: mysql
host: db.example.com
port: 3306
database: support
user: support_ro
password: ${SUPPORT_RO_PASSWORD}
```

The CLI resolves each `${NAME}` from the environment or a prompt. Without a terminal, it lists every name it could not resolve and sends nothing. `--password-stdin` with `-f` supplies `${PASSWORD}` and is refused when the file does not reference it.

### Scope and who may add

`--scope instance` needs an admin (`403 admin_required`). A `sqlite` connection is admin only on every surface (`403 sqlite_admin_only`), because SQL on a SQLite file can write any file the instance can write. A connection whose type signs in as the instance's own cloud identity, such as `bigquery`, `spanner` or `cloud-sql-postgres`, is admin only in the same way (`403 source_admin_only`), because its login is the instance's and not one the document names. So is a `redis` or `valkey` connection with `useGCPIAM` set to anything but `false`, because its driver then sends a token from the instance's cloud identity as the password. A personal or agent-owned connection of either kind runs only while its owner is an admin: when the owner is made a member, no Toolbox process starts on it, so its agents and `explore` fail on it until the owner is an admin again. A member's document may not point at the instance's own addresses, such as `127.0.0.1`, link-local and metadata addresses, or the stack's services (`400 source_host_refused`). The same check applies to an admin's instance connection.

### An IBM i connection

```bash
ixora connections add devuser@acmedev --type ibmi --host acmedev.example.com --user DEVUSER
```

```text
Certificate presented by acmedev.example.com:8076
  Subject      CN=acmedev.example.com
  Issuer       CN=acmedev.example.com (self-signed)
  Expires      2030-01-01T00:00:00Z
  Fingerprint  sha256:3f9c2e1d…
? Trust this certificate for acmedev.example.com? Yes
? PASSWORD (connection devuser@acmedev): ********
Added connection devuser@acmedev (ibmi, personal).
  System               ACMEDEV (7.5)
  Special authorities  *ALLOBJ *JOBCTL
  Group profile        (none)
Give this login only the grants your agents need.
```

1. The instance fetches the certificate the Mapepire daemon at `host:port` presents, and the CLI shows it.
2. You trust it at the prompt, or with `--trust <fingerprint>` (which must match) or `--yes`. A document from `-f` that already has `fingerprint:` is not probed.
3. The instance signs on as the user profile, reads the system name, release, special authorities and group profile, and stores the connection with the certificate pinned. Every later sign-on checks the pin.

Without a terminal, the password must come from `--password-stdin` and the certificate needs `--trust` (or `--yes`). Get the fingerprint out of band and pin exactly that certificate:

```bash
openssl s_client -connect acmedev.example.com:8076 </dev/null 2>/dev/null \
  | openssl x509 -noout -fingerprint -sha256

printf '%s' "$DEVUSER_PASSWORD" | ixora connections add devuser@acmedev --type ibmi \
  --host acmedev.example.com --user DEVUSER --password-stdin --trust sha256:3f9c2e1d…
```

A failed IBM i sign-on stores nothing. Its message says only whether the IBM i rejected the sign-on, the sign-on query failed, or the host could not be reached; the IBM i's own reason goes to the instance's log. The instance looks a host name up with a 3-second limit, so add a host with slow DNS by its IP address.

### JDBC options

Options apply to every IBM i job opened through the connection. Keys and values cannot contain `;` or `=`. Common options:

| Key | Values |
|---|---|
| `access` | `read only` (SELECT only), `read call` (SELECT and CALL; the default), `all` (read and write) |
| `libraries` | Library list, comma-separated: `libraries=ORDLIB,QGPL` |
| `naming` | `system` or `sql` |
| `date format` | For example `iso`. Quote keys with spaces: `--option 'date format=iso'` |

`access` sets the connection's read-only floor, and the connection's `access` shows `read_write` only for `all`. `access=all` opens writes, limited only by the user profile's authority, and the CLI warns when you set it.

Piped or with `-o json`, `add` prints the stored connection as JSON on stdout. Certificate details and prompts go to stderr.

---

## `list`

```bash
ixora connections list
ixora connections list --type postgres --scope instance
ixora connections list --all          # every owner's connections, agent-owned ones too (admin only)
```

```text
  NAME              TYPE       SCOPE      OWNER     ACCESS      TARGET                        USED BY
 ─────────────────────────────────────────────────────────────────────────────────────────────────────
  crm_ro            postgres   instance   admin     read_only   crm_ro@db.example.com/crm     revenue-analyst
  devuser@acmedev   ibmi       personal   devuser   read_only   DEVUSER@acmedev.example.com
```

- `TARGET` is `user@endpoint/database`, and the CLI builds it only from separate fields that are not credentials, so it never parses or prints a URL or a connection string. The user comes from `user` or `username` when that is a number or plain text without a `:`. The endpoint is the first of these fields the document has: `host`, the first entry of `addresses` or `hosts` (with an optional `:port`), or `project` followed by `/instance` (a BigQuery connection shows its project, a Cloud SQL one `user@project/instance/database`). A host shows as written when it is a hostname, an IPv4 or IPv6 address, or hostname text with `${NAME}` references such as `db-${ENV}.example.com`; any other value shows as the field's name in parentheses, such as `(host)`. A document that names its endpoint only in `uri`, `url`, `connectionString`, `baseUrl`, `base_url`, `apiEndpoint` or `dgraphUrl` shows that field's name, such as `(uri)` or `scott@(connectionString)`, and nothing from its value. The database follows when it is a plain name or a `${NAME}` reference. It is `USER@host` for `ibmi` and the file for `sqlite`.
- `USED BY` lists the agents whose sources use the connection, among the agents you may read.
- An agent-owned row shows as `<name> (agent <id>)`.
- `--all` needs an admin (`403 admin_required`).
- `-o json` prints `{data}` with each connection as the instance returns it.

---

## `get [name]`

```bash
ixora connections get crm_ro
```

```text
Name:          crm_ro
ID:            6f0c2b1e-…
Type:          postgres
Scope:         instance
Owner:         admin
Access:        read_only
Secrets:       PASSWORD
Used by:       revenue-analyst
Created:       2026-12-09T10:00:00Z
Updated:       2026-12-09T10:00:00Z
Last checked:  never
Last used:     never
Document:
  type: postgres
  host: db.example.com
  port: 5432
  database: crm
  user: crm_ro
  password: ${PASSWORD}
  access: read_only
```

An IBM i connection adds its system, release, special authorities and group profile. A credential written as literal text in a document is shown only to the connection's owner (an admin for an instance connection); everyone else sees `***`.

---

## `check [name]`

Signs on again with the stored values. On an IBM i it also refreshes the release, special authorities and group profile.

```bash
ixora connections check crm_ro
```

```text
crm_ro: signed on (postgres).
```

- Exits `1` when the sign-on fails.
- A personal connection is checked by its owner; an instance connection by every member; a `sqlite` one by an admin only.
- If an IBM i daemon now presents a different certificate, `check` fails with `certificate_mismatch` and prints the command that pins the new one.

---

## `update [name]`

`update` reads the current document, applies the flags, and sends the whole document. A changed document must come with every secret it references, so the CLI asks for each one it was not given. A stored value never follows a document that moved.

```bash
ixora connections update crm_ro --set host=db2.example.com           # asks for ${PASSWORD} again
ixora connections update crm_ro -f crm.yaml                          # a whole new document
printf '%s' "$NEW" | ixora connections update crm_ro --password-stdin  # rotate the password only
ixora connections update crm_ro --secret PASSWORD                    # rotate from the environment or a prompt
ixora connections update crm_ro                                      # in a terminal: a new value for every secret
ixora connections update devuser@acmedev --option libraries=ORDLIB,QGPL --unset-option naming
ixora connections update devuser@acmedev --trust-new-certificate     # show the new certificate, confirm, pin it
```

```text
Updated crm_ro. Restarted 2 Toolbox processes (agents: revenue-analyst).
revenue-analyst keeps read_only access until it is applied again.
```

The count is of the Toolbox processes the update replaced. A call in flight finishes on its old process, which stops when its runs end, and the next run starts a new one. When only an explore process held the connection, the line names no agents.

| Flag | Purpose |
|---|---|
| `-f <file>` | A whole new document. Its type must be the connection's |
| `--set key=value`, `--unset <key>` | Set or remove a document key (repeatable) |
| `--option key=value`, `--unset-option <key>` | `ibmi` only: set or remove a JDBC option. Removing `access` restores `read call` |
| `--password-stdin` | The new value of `${PASSWORD}` |
| `--secret <NAME>` | Send this secret again, from the environment or a prompt (repeatable) |
| `--trust-new-certificate` | `ibmi` only: fetch the daemon's current certificate, show it, and pin it after you confirm. If it is already pinned, nothing changes |
| `--trust <fingerprint>` / `--yes` | With `--trust-new-certificate`: confirm without a prompt |

- A personal connection is changed by its owner; an instance connection by an admin (`403 admin_required`). An agent-owned connection is refused before anything is asked.
- An IBM i connection counts a change of options or certificate as a changed document, so it needs the password again.
- The instance signs on with the new settings before it stores them. A failed sign-on changes nothing.
- The instance checks the document again on every update, an update that changes only a value included, because a value can be the host. These are the host checks of [Scope and who may add](#scope-and-who-may-add), which also refuse the container host's gateway and Oracle's `tnsAlias`, `tnsAdmin` and `walletLocation` fields. A connection stored before a check that it now fails cannot be updated, not even to rotate a password. Remove it, and have an admin add it again as the admin's own personal connection; an instance connection that fails the host check cannot be stored at all.
- The instance restarts the Toolbox processes of the agents that use the connection. An agent applied with narrower access keeps it until it is applied again.
- When the flags leave the document as it was and name no secret, `update` sends nothing.

---

## `remove [name...]`

```bash
ixora connections remove crm_ro
```

```text
Removed crm_ro.
```

- Removes each connection and its stored secrets.
- A connection an agent uses is not removed. The command names the agents, continues with the rest, and exits `1`.
- `-o json` prints `{"removed": [...], "failed": [{"name", "error", "agents"}]}`.

---

## Sign-on limits

`add`, `update` and `check` sign on, whatever the type, and the instance limits sign-ons per person with `429 rate_limited`: one of your sign-ons at a time, and a pause after too many rejected ones in a short window. A Toolbox sign-on the database rejects (`toolbox_rejected`) counts as a rejected one.

An IBM i also disables a user profile after a few rejected sign-ons in a row (`QMAXSIGN`, 3 as shipped), so after 2 rejected sign-ons as one user profile on one IBM i, the instance holds further sign-ons as it for everyone. The hold ends when a sign-on as that profile succeeds through Ixora, 24 hours after the last rejection, or when the instance restarts. After a password changes on the IBM i, run `update` with the new password: two rejected `check`s first hold `update` too.

---

## Errors

| Error id | Status | Meaning |
|---|---|---|
| `toolbox_rejected` | 422 | MCP Toolbox refused the document or could not sign on with it. A missing SQLite file is refused here too |
| `toolbox_not_installed` | 501 | The instance's image has no MCP Toolbox binary; only `ibmi` connections work on it |
| `signon_failed` | 400 | An IBM i sign-on failed: the IBM i rejected it, the sign-on query failed, or the host could not be reached |
| `source_host_refused` | 400 | The document points at the instance's own addresses |
| `secret_missing` | 400 | A referenced secret has no value. A changed document needs every value again |
| `secret_invalid` | 400 | A value is empty or has a control character |
| `admin_required` | 403 | An instance connection, or `list --all`, needs an admin |
| `sqlite_admin_only` | 403 | Only an admin adds, changes, checks or explores a SQLite connection |
| `source_admin_only` | 403 | Only an admin adds, changes, checks or explores a connection whose type signs in as the instance's cloud identity, or a `redis` or `valkey` connection with `useGCPIAM` set to anything but `false` |
| `connection_not_owned` | 403 | Another owner's personal connection, where only the owner may act |
| `rate_limited` | 429 | A sign-on was held: see [Sign-on limits](#sign-on-limits) |
| `certificate_mismatch` | 400 | The IBM i daemon presents a certificate other than the pinned one. If the change is expected, run `update <name> --trust-new-certificate` |
| `invalid_connection` | 422 | The document, name, scope or a JDBC option is not acceptable, or the type would change |
| `connection_not_found` | 404 | No connection you can reach has that name or ID |
| `connection_name_taken` | 409 | A connection with that name already exists in that scope |
| `connection_managed` | 409 | The connection belongs to an agent. Change it with `ixora agents apply`, or remove it with `ixora agents delete` |
| `connection_in_use` | 409 | Agents use the connection |
| `credential_unreadable` | 409 | A stored secret no longer decrypts (the row was edited outside Ixora, or its vault key is gone). Remove the connection and add it again |
| `vault_unavailable` | 503 | The instance has no usable vault key file |
