# Stack profile vs pack selection

> Canonical reference: [`../docs/stack/profiles.md`](../docs/stack/profiles.md). This page covers the **disambiguation** and the common mix-ups — load it whenever the user says "profile" without qualification.

`ixora` has two independent knobs for what an instance deploys. Most user confusion comes from picking the wrong one.

| Concept | Controls | Where it lives | Valid values | Set / changed by |
|---|---|---|---|---|
| **Stack profile** | Which *containers* run on the host | `IXORA_PROFILE` in `~/.ixora/.env` | `full` / `mcp` / `cli` | `--profile <name>` on `stack start\|stop\|restart\|status\|logs\|upgrade` |
| **Pack selection** | Which *packs* (bundles of agents / teams / workflows / knowledge) an instance's API container loads | absence/presence of `~/.ixora/profiles/<id>.yaml` (a `packs:` list) | all packs, or a subset of pack ids | `--packs <ids>` at install; `ixora stack packs select <id>` |

`full` is a **stack profile** value (a container set) — it is not a pack-selection value. An instance deploys **all packs** by default (no profile file) or a **subset** (a `packs:` list). Read carefully.

> **Named agent profiles are gone.** Older versions had a third "agent profile" (`sql-services` / `security` / `knowledge`) selected with `--agent-profile`. That concept was removed — per-system component selection is now **pack selection**. A stale `IXORA_PROFILE=sql-services|security|knowledge` in `.env` is coerced to the default stack profile `full`.

---

## When the user says "profile," which one do they mean?

Match against the user's verbs and adjacent terms:

| User says | Probably means |
|---|---|
| "switch to CLI profile", "no UI", "no MCP container" | **Stack profile** = `cli` |
| "headless", "API + MCP only", "drop the UI" | **Stack profile** = `mcp` |
| "pick which agents/packs are enabled", "load only some components", "trim the footprint" | **Pack selection** = a subset |
| "load every agent", "the full set" | **Pack selection** = all packs |
| "what profile is this instance on?" | Ambiguous — show both `IXORA_PROFILE` and the instance's packs (`ixora stack packs list <id>`) |

If unsure, run `ixora stack config show` for `IXORA_PROFILE`, and `ixora stack packs list <id>` for which packs an instance deploys.

---

## Stack profile — `--profile full | mcp`

| Profile | Containers | When to use |
|---|---|---|
| `full` (default) | `agentos-db`, `api-<id>`, `mcp-<id>`, `ui` | Local dev with the bundled UI |
| `mcp` | `agentos-db`, `api-<id>`, `mcp-<id>` | Backend-only (no UI). `--profile api` is accepted as a deprecated alias. |

```bash
ixora stack start --profile mcp                 # no UI; API on :18000
ixora stack config show | grep IXORA_PROFILE    # what's currently persisted
```

Stack profile is **sticky**: once written to `IXORA_PROFILE`, subsequent `stop|status|logs|restart|upgrade` calls without `--profile` keep the same shape. Pass `--profile` again to switch.

The removed `--profile cli` (old CLI mode) is coerced to `mcp` with a one-line warning — agents now always reach IBM i through the MCP server. A leftover `IXORA_CLI_MODE` in `~/.ixora/.env` no longer does anything; remove it.

Source: [`../docs/stack/profiles.md`](../docs/stack/profiles.md).

---

## Pack selection — all packs vs a subset (per instance)

Chosen at install (`ixora stack install` / `ixora stack add`) via a multi-select pack picker. The `ixora-systems.yaml` entry carries **no** pack field:

```yaml
systems:
  - id: default
    name: 'Development'
    kind: stack
```

| Selection | Effect |
|---|---|
| All packs (default) | No profile file; the instance deploys every pack the image declares, and picks up new packs on upgrade. |
| A subset | A hand-picked list of pack ids, stored in `~/.ixora/profiles/<id>.yaml` as a `packs:` list. |

A subset is for "I want most packs but not the knowledge pack" — pick packs a la carte.

### Changing an instance's packs

```bash
ixora stack packs list <system>              # list packs; mark which are enabled (● / ○)
ixora stack packs select <system>            # pack picker, pre-checked from the current selection
ixora stack packs select <system> --packs ibmi-core   # non-interactive subset
ixora stack packs select <system> --packs all         # every pack (removes the profile file)
```

After any of these: `ixora stack restart` (or `ixora stack restart <id>`) for the API container to pick up changes.

`ixora stack packs select <id>` only works on **stack**-kind instances. External instances are configured at their AgentOS source.

Source: [`../docs/stack/config.md`](../docs/stack/config.md#stack-packs).

---

## Putting it together — example combinations

```bash
# Default local dev: stack=full, all packs
ixora stack install

# Headless service: only DB + API + MCP
ixora stack start --profile mcp

# Per-system pack subset: pick packs on prod
ixora stack packs select prod                # interactive picker; writes profiles/prod.yaml
ixora stack restart prod
```

---

## Gotchas

- **`stack profile != pack selection`.** `IXORA_PROFILE` is the container set (`full` / `mcp` / `cli`); pack selection is the per-system set of packs (all packs, or a subset in `profiles/<id>.yaml`). Setting `IXORA_PROFILE=security` is not valid — `security` was an old agent profile, now removed; newer versions coerce it to `full`.
- **Changing an instance's packs requires a restart.** The API container reads its pack list at startup; in-flight runs are unaffected, new runs use the new set after `ixora stack restart` (or `ixora stack restart <id>`).
- **A pack subset persists across restarts.** The profile file stays until you change it. Run `ixora stack packs select <system> --packs all` to drop the subset and deploy every pack again (removes the profile file).
- **Both `stack list` and `ixora instances` show a pack count for stack instances.** `stack list` shows stack instances only (ID, URL, PACKS columns); the cross-kind directory `ixora instances` shows every instance (stack/external/workspace) with a NOTE column — stack rows show the pack count (`all packs` / `N packs`), externals show `-`.

---

## See also

- [`../docs/stack/profiles.md`](../docs/stack/profiles.md) — full reference for stack profile + pack selection
- [`../docs/stack/config.md`](../docs/stack/config.md) — `config show | set | edit`, `stack packs list | select`
- [`stack-lifecycle.md`](stack-lifecycle.md) — `--profile` on lifecycle commands
- [`systems.md`](systems.md) — the per-system yaml structure
