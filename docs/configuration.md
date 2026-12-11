# Configuration

The CLI keeps its state in `~/.ixora/`, a directory only you can read (mode `0700`; the CLI tightens an older, wider one on its next run). Files that hold secrets are written whole, with mode `0600` from the first byte. You change it through commands; two files are safe to read and edit by hand, `.env` and `ixora-systems.yaml`.

```text
~/.ixora/
  .env                     # each instance's credential and the default instance (mode 0600)
  ixora-systems.yaml       # the instances the CLI knows (mode 0600)
  config.yaml              # CLI feature flags, written by `ixora features`
  cache/jwt/               # cached access tokens (mode 0600)
  agentos-background-runs/ # background runs this CLI started (kept 7 days)
  agentos-paused-runs/     # runs paused for approval (kept 24 hours)
```

The CLI holds no settings for an instance itself. A local instance's settings are in the `.env` next to its `compose.yaml` ([`local-instance.md`](local-instance.md)). Database connections, users, model providers and instance secrets live in each instance's database: see [`runtime/connections.md`](runtime/connections.md), [`runtime/access.md`](runtime/access.md), [`runtime/models.md`](runtime/models.md) and [`runtime/secrets.md`](runtime/secrets.md).

---

## `~/.ixora/.env`

`KEY='value'` lines.

| Key | Meaning | Written by |
|---|---|---|
| `SYSTEM_<ID>_AGENTOS_KEY` | The credential the CLI uses for instance `<id>` | `instances add`, `login` |
| `IXORA_DEFAULT_INSTANCE` | The default target | `instances default` |

### Instance credentials

Each instance has one `.env` key, `SYSTEM_<ID>_AGENTOS_KEY`. `<ID>` is the instance ID in upper case with `-` changed to `_`. The CLI stores the credential itself in the OS keyring, so the `.env` line holds a reference such as `ref+keyring://SYSTEM_PROD_AGENTOS_KEY`. On a machine without a usable keyring, the value is in `.env` as plaintext, and the command that stored it says so.

```env
# The sign-in key from `ixora login` or `ixora instances add --invite`
SYSTEM_LOCAL_AGENTOS_KEY='ref+keyring://SYSTEM_LOCAL_AGENTOS_KEY'

# No keyring: a service-account token stored with `ixora instances add --agentos-key`
SYSTEM_CI_AGENTOS_KEY='agno_pat_…'
```

The CLI exchanges a sign-in key for short-lived access tokens and caches them in `~/.ixora/cache/jwt/` ([`runtime/access.md`](runtime/access.md#credentials)). `ixora logout` and `ixora instances remove <id>` delete the key and its keyring entry.

A value can also be `ref+cmd://<command>`: the CLI runs the command and uses its output, so the credential can come from a password manager.

---

## `~/.ixora/ixora-systems.yaml`

The instances the CLI knows. `ixora instances add` adds entries; `ixora instances remove` removes them.

```yaml
# Ixora Systems Configuration
systems:
  - id: local
    name: 'Local'
    url: 'http://127.0.0.1:18000'
  - id: prod
    name: 'Production'
    url: 'https://ixora-api.example.com'
```

| Field | Meaning |
|---|---|
| `id` | Lowercase letters, digits, and hyphens. Names the credential key (`SYSTEM_<ID>_AGENTOS_KEY`). |
| `name` | Display name. |
| `url` | The AgentOS URL. Whether the instance is local or remote follows from its host ([`instances.md`](instances.md#ixora-instances-list)). |

An entry without `url` (a `kind: stack` or `kind: workspace` entry from a 0.x CLI) is skipped, and `ixora instances list` names it. Remove it with `ixora instances remove <id>`.

---

## See also

- [`instances.md`](instances.md): add and target instances
- [`local-instance.md`](local-instance.md): run an instance on this machine
- [`global-options.md`](global-options.md): environment variables the CLI reads
