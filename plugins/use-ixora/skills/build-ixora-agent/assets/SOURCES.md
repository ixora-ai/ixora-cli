# Vendored assets: provenance and sync

`sql-tools-config.schema.json` is a snapshot copied from the Ixora server repository. It documents the exact shape of an `ibmi-sql` tool (field names, types, bounds, `confirm`) so you can write valid IBM i tools by hand. This skill does not execute it: the instance validates each tool on `ixora agents diff` and `apply`. Because it duplicates a contract the server owns, it can drift, so re-sync it on each release.

| File | Upstream source | Last synced |
|------|-----------------|-------------|
| `sql-tools-config.schema.json` | `ixora/tools/sql-tools-config.schema.json` | ixora @ `bef5582a` |

Tools of the other source types (`postgres-sql`, `mysql-sql`, `sqlite-sql`, and the rest) follow MCP Toolbox's own tool schema, which has no snapshot here; `ixora explore tool` is their check.

The manifest's own JSON Schema (`ixora/docs/schemas/agent-manifest.v3.schema.json`) is vendored into the CLI by `scripts/sync-manifest-schema.mjs`, and every instance serves it at `GET /manifests/schema`.

## Sync check

```bash
diff sql-tools-config.schema.json /path/to/ixora/tools/sql-tools-config.schema.json
```

If an `ibmi-sql` tool is rejected at `ixora agents diff` with a shape error this snapshot does not explain, the snapshot has drifted from the platform: re-sync it.
