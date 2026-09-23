# Global Options

All flags listed here are accepted at the top level (before the subcommand). They split into two groups:

- **Stack-targeting flags** — consumed by `ixora stack ...` commands.
- **AgentOS-targeting flags** — consumed by every top-level runtime group (`ixora agents`, `ixora traces`, …).

Most flags can be set once globally and reused.

---

## Version & help

```bash
ixora --cli-version          # or: -V
ixora --help
ixora agents --help          # group-level help
ixora agents run --help      # subcommand help
```

---

## Stack shape & install-time flags

| Flag | Default | Purpose |
|---|---|---|
| `--profile <name>` | `full` | Stack shape: `full` (DB + API + UI), `headless` (DB + API, no UI). See [`stack/profiles.md`](stack/profiles.md). |
| `--packs <ids>` | (interactive picker) | Which packs to enable at install: comma-separated pack ids, or `all`. Omit for the interactive pack picker. Used at install time; change later with `ixora stack packs select`. |
| `--image-version <tag>` | latest registry tag | Pin a specific image version, e.g. `v0.1.2`. |
| `--no-pull` | off | Skip `docker pull` on `stack start`/`upgrade`. Useful in CI/offline scenarios. |
| `--purge` | off | Used with `stack uninstall` to remove volumes too. |
| `--runtime <name>` | stored `IXORA_RUNTIME`, else auto-detect | Force `docker` or `podman`. `install`/`start`/`restart`/`upgrade` record the runtime in `.env`; every other command reuses it instead of re-detecting. |

Example:

```bash
ixora stack start --profile headless --image-version v0.1.2 --no-pull
ixora stack uninstall --purge --runtime docker
```

---

## AgentOS targeting flags

These select which AgentOS instance the runtime commands talk to.

| Flag | Purpose |
|---|---|
| `-i, --instance <name>` | Target a specific configured instance by its ID. Wins over the configured default. Implicit when only one instance is currently running. |
| `--url <url>` | Override the AgentOS endpoint entirely. Skips instance resolution — useful for ad-hoc targets. |
| `--key <key>` | The credential for this invocation, instead of the instance's `SYSTEM_<ID>_AGENTOS_KEY`: a service-account token (`agno_pat_…`), sent as is, or a sign-in key (`ixp_…`), which the CLI exchanges for a short-lived access token. See [`runtime/access.md`](runtime/access.md#credentials). |
| `--timeout <seconds>` | Request timeout. Floating-point seconds. |

Resolution order when running `ixora agents list`:

1. `--url` set → use it directly (instance lookup skipped).
2. `--instance <name>` set → resolve that instance from `~/.ixora/ixora-systems.yaml`.
3. Configured default (`ixora instances default <id>`) is set **and** in the running set → use it.
4. Exactly one available instance → use it.
5. Otherwise → error asking for `--instance` or `IXORA_DEFAULT_INSTANCE`.

Externals always count as "available" (no container check), so the rules above include them naturally.

Commands that change the instance (`agents apply|bind|rollback|set-model`, `connections add|update|remove|default`, `users invite`, `login`, `logout`, `secrets set|remove`) name it in their human output (`… on <instance>`): the resolved instance id, or the `host:port` of `--url`. JSON output does not change.

[`ixora chat`](runtime/chat.md) follows the same order with one difference at step 5: instead of erroring, it **prompts you to pick an instance** (the configured default listed first). The stack flags above (`--profile`, `--packs`, …) do not apply to `chat` — like every runtime command, it consumes only the AgentOS-targeting flags.

Examples:

```bash
ixora --instance prod agents list
ixora --url http://localhost:8081 agents list      # ad-hoc target
ixora --url https://ixora-api.example.com --key "$IXORA_SA_TOKEN" agents list   # a service account's token
ixora --timeout 60 traces get abc123               # longer timeout for slow traces
```

---

## Output flags

| Flag | Behavior |
|---|---|
| `--no-color` | Disable ANSI colors in output. |
| `--json [fields]` | Emit JSON instead of a table. Pass a comma list (e.g. `--json id,name`) to project a subset of fields. |
| `-o, --output <format>` | Output format: `json`, `table`, `wide`, or `compact`. Auto-detects from TTY when omitted (TTY → `table`, non-TTY → `json`). `wide` is a table with every column, untruncated. `compact` applies to `agents run` / `agents continue`. |

See [`output-formats.md`](output-formats.md) for examples and the full auto-detect matrix.

---

## Combining global flags

Global flags can be combined freely:

```bash
ixora --instance prod -o json agents list
ixora --instance prod --no-color knowledge search "indexing"
ixora --url http://localhost:8081 --timeout 120 --json id,name agents list
```

---

## Environment variables

| Variable | Effect |
|---|---|
| `IXORA_DEFAULT_INSTANCE` | Acts like a persistent `--instance <id>` when set. `ixora instances default <id>` is the canonical way to set this. |
| `IXORA_COMPOSE_PROJECT` | Compose project name for `stack` commands (default `ixora`) — the prefix on every container, network, and volume the stack creates. Set it, together with a separate `HOME`, to run a second isolated stack on the same engine; see [`configuration.md`](configuration.md#running-a-second-isolated-stack). |
| `NO_COLOR` | Honored alongside `--no-color`. |
| `IXORA_NO_IDENTITY` | Set (e.g. `IXORA_NO_IDENTITY=1`) to stop commands printing the `<instance> · <user> · <role>` line on stderr in a terminal. See [Who am I signed in as](runtime/access.md#who-am-i-signed-in-as). |

The per-instance credential in `~/.ixora/.env` (`SYSTEM_<ID>_AGENTOS_KEY`) is managed by the relevant command, not set by hand: `ixora stack install` / `ixora stack add` generate a stack instance's bootstrap sign-in key, `ixora login` (or `ixora instances add`) stores the sign-in key you get when you sign in, and `ixora logout` removes it. IBM i sign-ons live on the instance (`ixora connections add`), not in `.env`. See [`configuration.md`](configuration.md).
