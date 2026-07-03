import { existsSync } from "node:fs";
import { basename } from "node:path";
import { input, password } from "@inquirer/prompts";
import chalk from "chalk";
import type { Command } from "commander";
import {
  readSystems,
  systemCount,
  systemIdExists,
  addSystem,
  DEFAULT_WORKSPACE_PORT,
} from "../lib/systems.js";
import { discoverWorkspaceEndpoint } from "../lib/compose.js";
import { envGet, updateEnvKey } from "../lib/env.js";
import {
  getOutputFormat,
  getJsonFields,
  selectFields,
  printJson,
} from "../lib/agentos-output.js";
import { info, success, die, bold, dim, cyan, warn } from "../lib/ui.js";
import { readUserProfile } from "../lib/profiles.js";
import { urlForSystem } from "./system.js";

export interface AgentosAddOptions {
  /** Pre-fill the system ID. */
  id?: string;
  /** Pre-fill the display name. */
  name?: string;
  /** Pre-fill the AgentOS URL. */
  url?: string;
  /** Pre-fill the AgentOS API key (optional). */
  key?: string;
}

/**
 * Register an external AgentOS endpoint in the systems registry. External
 * entries are AgentOS URLs ixora targets but does not lifecycle-manage
 * (a teammate's lab, a cloud endpoint, another locally-running AgentOS).
 */
export async function cmdAgentosAdd(
  opts: AgentosAddOptions = {},
): Promise<void> {
  info("Register an external AgentOS endpoint");
  console.log(
    `  ${dim("ixora targets this URL but does not lifecycle-manage it.")}`,
  );
  console.log();

  const id =
    opts.id ??
    (await input({
      message: "System ID (used as `ixora --system <id>`)",
      validate: (value) => {
        const cleaned = value.toLowerCase().replace(/[^a-z0-9-]/g, "");
        if (!cleaned) return "System ID must contain alphanumeric characters";
        if (systemIdExists(cleaned)) return `System '${cleaned}' already exists`;
        return true;
      },
      transformer: (value) => value.toLowerCase().replace(/[^a-z0-9-]/g, ""),
    }));

  const cleanId = id.toLowerCase().replace(/[^a-z0-9-]/g, "");
  // The inquirer `validate` above only runs on the prompt path; a bad `--id`
  // flag must be rejected here too (else we'd write a corrupt/duplicate entry
  // and falsely report success).
  if (!cleanId) {
    die("System ID must contain alphanumeric characters");
  }
  if (systemIdExists(cleanId)) {
    die(
      `System '${cleanId}' already exists. Run \`ixora agentos list\` to see configured systems.`,
    );
  }

  const name =
    opts.name ??
    (await input({
      message: "Display name",
      default: cleanId,
    }));

  const url =
    opts.url ??
    (await input({
      message: "AgentOS URL (e.g. http://localhost:8080)",
      validate: validateUrl,
    }));

  if (!validateUrlStrict(url)) {
    die(`Invalid URL: ${url}`);
  }

  const key =
    opts.key ??
    (await password({
      message: "AgentOS API key (optional, leave blank for unauthenticated):",
      mask: "*",
    }));

  addSystem({
    id: cleanId,
    name,
    kind: "external",
    url: url.trim(),
    key: key.trim() || undefined,
  });

  console.log();
  success(`Added external system '${cleanId}' (${url.trim()})`);
  console.log(
    `  ${dim(`Target it with: ${bold(`ixora --system ${cleanId} agents list`)}`)}`,
  );
  console.log(`  Systems: ${systemCount()}`);
  console.log();
}

function validateUrl(value: string): true | string {
  return validateUrlStrict(value)
    ? true
    : "URL must start with http:// or https:// and have a host";
}

function validateUrlStrict(value: string): boolean {
  const v = value.trim();
  if (!v) return false;
  try {
    const u = new URL(v);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * The unified AgentOS directory: every configured system across all three
 * kinds (managed / external / workspace) with a live running indicator and the
 * resolved URL. This is the canonical cross-kind view; `ixora stack system
 * list` shows only the managed stacks.
 */
export async function cmdAgentosList(cmd?: Command): Promise<void> {
  const systems = readSystems();
  const defaultId = (envGet("IXORA_DEFAULT_SYSTEM") ?? "").trim();

  // Probe each workspace once (live URL + running-state). Stays empty
  // when no workspace systems are registered. A null URL means "stopped".
  const templateUrls = new Map<string, string | null>();
  for (const sys of systems) {
    if (sys.kind !== "workspace") continue;
    const ep = existsSync(sys.workspace)
      ? await discoverWorkspaceEndpoint(
          sys.workspace,
          sys.port ?? DEFAULT_WORKSPACE_PORT,
        )
      : null;
    templateUrls.set(sys.id, ep?.baseUrl ?? null);
  }

  // JSON output: a flat array of the directory (scriptable). A stopped
  // workspace has `url: null`. `--json id,url` projects fields.
  if (cmd && getOutputFormat(cmd) === "json") {
    const rows: Record<string, unknown>[] = systems.map((sys) => {
      if (sys.kind === "workspace") {
        return {
          id: sys.id,
          name: sys.name,
          kind: "workspace",
          url: templateUrls.get(sys.id) ?? null,
          workspace: sys.workspace,
        };
      }
      if (sys.kind === "external") {
        return { id: sys.id, name: sys.name, kind: "external", url: sys.url };
      }
      return {
        id: sys.id,
        name: sys.name,
        kind: "managed",
        url: urlForSystem(sys, systems),
        packs: readUserProfile(sys.id)?.packs ?? "all",
      };
    });
    const fields = getJsonFields(cmd);
    printJson(fields ? selectFields(rows, fields) : rows);
    return;
  }

  console.log();
  console.log(`  ${chalk.bold("AgentOS systems")}`);
  console.log();

  if (systems.length === 0) {
    console.log(`  ${dim("No AgentOS configured.")}`);
    console.log(
      `  ${dim(`Provision managed: ${bold("ixora stack install")}  |  New workspace: ${bold("ixora workspace create")}`)}`,
    );
    console.log(
      `  ${dim(`Register external: ${bold("ixora agentos add")}`)}`,
    );
    console.log();
    return;
  }

  // Header
  console.log(
    `     ${dim("ID".padEnd(14))}${dim("URL".padEnd(40))}${dim("KIND".padEnd(12))}${dim("NOTE")}`,
  );

  let hasStoppedTemplate = false;
  for (const sys of systems) {
    // Pad the PLAIN text to the column width first, then colorize — padding a
    // chalk-wrapped string counts the (invisible) ANSI escape codes toward the
    // length and mangles the columns.
    let urlCell: string;
    let kindCell: string;
    let note: string;
    if (sys.kind === "workspace") {
      const live = templateUrls.get(sys.id) ?? null;
      if (live === null) hasStoppedTemplate = true;
      urlCell =
        live !== null ? live.padEnd(40) : dim("(stopped)".padEnd(40));
      kindCell = chalk.yellow("workspace".padEnd(12));
      note = dim(basename(sys.workspace));
    } else {
      urlCell = urlForSystem(sys, systems).padEnd(40);
      kindCell =
        sys.kind === "external"
          ? chalk.magenta("external".padEnd(12))
          : chalk.cyan("managed".padEnd(12));
      const packProfile =
        sys.kind === "managed" ? readUserProfile(sys.id) : null;
      note =
        sys.kind === "external"
          ? dim("-")
          : dim(packProfile ? `${packProfile.packs.length} packs` : "all packs");
    }
    const isDefault =
      defaultId.length > 0 ? sys.id === defaultId : sys.id === "default";
    const marker = isDefault ? cyan("*") : " ";
    console.log(`  ${marker}  ${sys.id.padEnd(14)}${urlCell}${kindCell}${note}`);
  }

  console.log();

  // Mechanics, grouped by action — one command per line with an aligned
  // annotation column. Pad plain text before colorizing (same ANSI-width
  // caveat as the table columns above); the kind annotations reuse the KIND
  // column colors so each add-command maps back to the table.
  const row = (label: string, command: string, note = "") =>
    console.log(`  ${dim(label.padEnd(9))}${dim(command.padEnd(32))}${note}`);
  row("Add", "ixora agentos add", chalk.magenta("external"));
  row("", "ixora stack system add", chalk.cyan("managed"));
  row("", "ixora workspace create", chalk.yellow("workspace"));
  row(
    "Use",
    "ixora --system <id> <command>",
    dim("omit --system to use the only one up (or the * default)"),
  );
  row("Remove", "ixora agentos remove <id>");
  if (hasStoppedTemplate) {
    row(
      "Note",
      "ixora workspace up",
      dim("starts a stopped workspace (run in its workspace)"),
    );
  }
  console.log();
}

/**
 * Show, set, or clear the configured default system.
 *
 * Used by the AgentOS resolver in the multi-system case: when 2+ systems are
 * available and no `--system` is provided, the default is selected if and only
 * if its name appears in the available set. The `--system` flag always wins.
 */
export function cmdAgentosDefault(
  id: string | undefined,
  opts: { clear?: boolean } = {},
): void {
  if (opts.clear) {
    if (id) die("Cannot specify both an ID and --clear");
    updateEnvKey("IXORA_DEFAULT_SYSTEM", "");
    success("Default system cleared");
    console.log(
      `  ${dim("With 2+ systems available, you must now pass --system <name>.")}`,
    );
    return;
  }

  if (!id) {
    const current = (envGet("IXORA_DEFAULT_SYSTEM") ?? "").trim();
    console.log();
    if (current.length === 0) {
      console.log(`  ${dim("No default system set.")}`);
      console.log(`  Set with: ${bold("ixora agentos default <id>")}`);
    } else if (!systemIdExists(current)) {
      warn(
        `Default system '${current}' is set but not in ixora-systems.yaml. Re-set or clear it.`,
      );
    } else {
      console.log(`  Default system: ${bold(current)}`);
      console.log(
        `  ${dim("Used when 2+ systems are available and --system is omitted.")}`,
      );
    }
    console.log();
    return;
  }

  if (!systemIdExists(id)) {
    const known = readSystems()
      .map((s) => s.id)
      .join(", ");
    die(`System '${id}' not found. Configured: ${known}`);
  }

  updateEnvKey("IXORA_DEFAULT_SYSTEM", id);
  success(`Default system set to '${id}'`);
  console.log(
    `  ${dim("With 2+ systems available and no --system flag, this system will be used.")}`,
  );
}
