import { MigrationFailedError, type MigrateResult } from "@ibm/agentos-sdk";
import { Command } from "commander";
import { getClient, urlContext } from "../lib/agentos-client.js";
import { handleError } from "../lib/agentos-errors.js";
import {
  reportMutation,
  writeError,
  writeWarning,
} from "../lib/agentos-output.js";

export const databasesCommand = new Command("databases").description(
  "Manage databases",
);

/** agno's route segment for "every database" — `migrate all` means `--all`. */
const ALL = "all";

function formatSkipped(skipped: string[] | undefined): string | null {
  if (!skipped || skipped.length === 0) return null;
  return `Skipped remote databases (migrate them on the AgentOS that owns them): ${skipped.join(", ")}`;
}

databasesCommand
  .command("migrate")
  .argument("[db_id]", "Database ID (see `ixora status`)")
  .description(
    "Re-run schema migrations on one database or on every database the instance owns. " +
      "The API migrates its databases to the new version at boot after an upgrade, so this " +
      "is for re-running after a failed boot migration. It is not a way back to an older " +
      "image: restore the backup you took before the upgrade. Covers the agentos-db table set; " +
      "knowledge contents tables are migrated at boot only.",
  )
  .option("--all", "Migrate every local database the AgentOS owns")
  .option(
    "--target-version <version>",
    "Migrate to this agno schema version instead of the latest",
  )
  .action(async (dbId: string | undefined, _options, cmd) => {
    const opts = cmd.optsWithGlobals();
    const all = Boolean(opts.all) || dbId === ALL;
    if (!all && !dbId) {
      writeError(
        "Pass a database ID or --all. Database IDs are listed by `ixora status`.",
      );
      process.exitCode = 1;
      return;
    }
    if (opts.all && dbId && dbId !== ALL) {
      writeError(`--all migrates every database; drop --all or the '${dbId}' argument.`);
      process.exitCode = 1;
      return;
    }

    try {
      const client = getClient(cmd);
      const migrateOpts = { targetVersion: opts.targetVersion };
      let result: MigrateResult;
      try {
        result = all
          ? await client.database.migrateAll(migrateOpts)
          : await client.database.migrate(dbId as string, migrateOpts);
      } catch (err) {
        // 207 Multi-Status: agno migrated what it could and names the rest.
        if (err instanceof MigrationFailedError) {
          const failed = Object.entries(err.failed).map(
            ([id, reason]) => `  ${id}: ${reason}`,
          );
          const skipped = formatSkipped(err.skipped);
          writeError(
            [err.message, ...failed, ...(skipped ? [skipped] : [])].join("\n"),
          );
          process.exitCode = 1;
          return;
        }
        throw err;
      }

      const skipped = formatSkipped(result.skipped);
      reportMutation(
        cmd,
        {
          action: "migrated",
          ...(all ? { all: true } : { db_id: dbId }),
          message: result.message,
          ...(result.skipped?.length ? { skipped: result.skipped } : {}),
        },
        result.message,
      );
      if (skipped) writeWarning(skipped);
    } catch (err) {
      handleError(err, {
        resource: "Database",
        identifier: dbId,
        listCommand: "ixora status",
        ...urlContext(cmd),
      });
    }
  });
