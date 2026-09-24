# Vendored assets — provenance & sync

`sql-tools-config.schema.json` is a **snapshot** copied out of the Ixora platform repo. It's a hand-authoring aid: it documents the exact shape of a custom SQL tool (field names, types, bounds, `profile`) so you can write valid `tools.ibmi` / `tools.ibmi_files` YAML. It is **not executed by this skill** — the instance validates each tool on `ixora agents diff` and `apply`. Because it duplicates a contract the Ixora app owns, it can drift; re-sync on release.

| File | Upstream source | Last synced |
|------|-----------------|-------------|
| `sql-tools-config.schema.json` | `ixora/tools/sql-tools-config.schema.json` | ixora @ `023a82f` |

The agent-config contract (the IBM i toolkit, agent profiles, the compiled component config, the server-managed keys `tools`/`dependencies`/`db`) lives **entirely server-side** in the manifest compiler behind `POST /manifests:apply` and `POST /manifests:diff` (`ixora`, `app/manifest/`); the CLI only ships the manifest, the files it references, and the git source. The manifest's own JSON Schema (`ixora/docs/schemas/agent-manifest.v2.schema.json`) is vendored into the CLI by `scripts/sync-manifest-schema.mjs`, so the only snapshots to re-sync are that schema and the one above.

## Sync check

To confirm the schema snapshot is current:

```bash
diff sql-tools-config.schema.json /path/to/ixora/tools/sql-tools-config.schema.json
```

If a custom-tool agent is rejected at `ixora agents diff` with a shape error this snapshot doesn't explain, the snapshot has drifted from the platform — re-sync it.
