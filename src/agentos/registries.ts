import { parsePositiveInt } from "../lib/agentos-options.js";
import { Command, InvalidArgumentError } from "commander";
import { getClient, urlContext } from "../lib/agentos-client.js";
import { handleError } from "../lib/agentos-errors.js";
import { outputList } from "../lib/agentos-output.js";

/** `--limit`: the registry route accepts 1 to 100 items per page. */
function parseLimit(value: string): number {
  const n = parsePositiveInt(value);
  if (n > 100) throw new InvalidArgumentError("Must be at most 100.");
  return n;
}

export const registriesCommand = new Command("registries").description(
  "Manage registry",
);

registriesCommand
  .command("list")
  .description("List registry items")
  .option("--type <type>", "Filter by resource type")
  .option("--name <name>", "Filter by name")
  .option(
    "--limit <n>",
    "Results per page (1-100)",
    parseLimit,
    20,
  )
  .option(
    "--page <n>",
    "Page number",
    parsePositiveInt,
    1,
  )
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      const result = await client.registry.list({
        resourceType: opts.type,
        name: opts.name,
        limit: opts.limit,
        page: opts.page,
      });

      const r = result as unknown as Record<string, unknown>;
      const data =
        (r.data as Record<string, unknown>[]) ??
        ((Array.isArray(result) ? result : []) as Record<string, unknown>[]);
      const meta = r.meta as
        | {
            page: number;
            limit: number;
            total_pages: number;
            total_count: number;
          }
        | undefined;

      await outputList(
        cmd,
        (data as Record<string, unknown>[]).map((item) => ({
          id: item.id ?? "",
          name: item.name ?? "",
          type: item.type ?? "",
          description: item.description ?? "",
        })),
        {
          columns: ["ID", "NAME", "TYPE", "DESCRIPTION"],
          keys: ["id", "name", "type", "description"],
          meta,
        },
      );
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });
