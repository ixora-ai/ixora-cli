# Vendored assets — provenance & sync

`sql-tools-config.schema.json` is a **snapshot** copied out of the Ixora platform repo. It's a hand-authoring aid: it documents the exact shape of a custom SQL tool (field names, types, bounds) so you can write valid `tools.ibmi` / `--ibmi-tools` YAML. It is **not executed by this skill** — the platform validates each tool server-side when you run `ixora agents create`. Because it duplicates a contract the Ixora app owns, it can drift; re-sync on release.

| File | Upstream source | Last synced |
|------|-----------------|-------------|
| `sql-tools-config.schema.json` | `ixora/tools/sql-tools-config.schema.json` | ixora @ `1b9a350` |

The agent-config contract (the IBM i toolkit, the compiled component config, the protected keys `tools`/`dependencies`/`db`) lives **entirely server-side** in the manifest compiler behind `POST /components:compile` (`ixora`, `app/manifest/`); the CLI only ships the manifest and writes the compiled result through AgentOS's native `/components` routes. The manifest's own JSON Schema (`ixora/docs/schemas/agent-manifest.v1.schema.json`) is vendored into the CLI by `scripts/sync-manifest-schema.mjs`, so the only snapshots to re-sync are that schema and the one above.

## Sync check

To confirm the schema snapshot is current:

```bash
diff sql-tools-config.schema.json /path/to/ixora/tools/sql-tools-config.schema.json
```

If a custom-tool agent is rejected at `ixora agents create` with a shape error this snapshot doesn't explain, the snapshot has drifted from the platform — re-sync it.
