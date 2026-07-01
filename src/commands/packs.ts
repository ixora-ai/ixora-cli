import { select } from "@inquirer/prompts";
import Table from "cli-table3";
import { envGet } from "../lib/env.js";
import { ensureManifest, manifestPackIds } from "../lib/manifest.js";
import type { ComponentKind } from "../lib/manifest.js";
import { promptPackPicker } from "../lib/picker.js";
import {
  applyPackSelection,
  parsePacksFlag,
  selectedPackIds,
} from "../lib/profiles.js";
import { getManagedSystems, readSystems } from "../lib/systems.js";
import { bold, cyan, die, dim, info, success, warn } from "../lib/ui.js";

const KIND_SINGULAR: Record<ComponentKind, string> = {
  agents: "agent",
  teams: "team",
  workflows: "workflow",
  knowledge: "knowledge",
};

function resolveImageRef(override?: string): string {
  if (override) return override;
  const version = envGet("IXORA_VERSION") || "latest";
  return `ghcr.io/ibmi-agi/ixora-api:${version}`;
}

/** Resolve a managed system id: explicit arg, the sole managed system, or a picker. */
async function resolveManagedSystem(
  systemId: string | undefined,
  action: string,
): Promise<string> {
  const systems = getManagedSystems(readSystems());
  if (systems.length === 0) {
    die(
      "No managed systems configured. Run `ixora stack install` first, or " +
        "`ixora stack system add` to register one.",
    );
  }
  if (systemId) {
    if (!systems.some((s) => s.id === systemId)) {
      die(
        `System '${systemId}' not found. Run \`ixora stack system list\` to see configured systems.`,
      );
    }
    return systemId;
  }
  if (systems.length === 1) {
    info(
      `${action} the only configured system: ${bold(systems[0].id)} ${dim(`(${systems[0].name})`)}`,
    );
    return systems[0].id;
  }
  return await select<string>({
    message: `Which system do you want to ${action.toLowerCase()}?`,
    choices: systems.map((s) => ({
      value: s.id,
      name: `${s.id.padEnd(14)} ${dim(s.name)}`,
    })),
  });
}

interface PacksListOpts {
  refresh?: boolean;
  image?: string;
}

/**
 * `ixora stack packs list [system]` — list the packs the image declares and,
 * when a system can be resolved, mark which are enabled on it.
 */
export async function cmdPacksList(
  systemId: string | undefined,
  opts: PacksListOpts = {},
): Promise<void> {
  const image = resolveImageRef(opts.image);
  const manifest = await ensureManifest(image, { force: Boolean(opts.refresh) });

  // Resolve a system for the "enabled" column: explicit arg or the sole
  // managed system. With 0 or 2+ systems and no arg, just list available packs.
  const managed = getManagedSystems(readSystems());
  const resolved =
    systemId && managed.some((s) => s.id === systemId)
      ? systemId
      : managed.length === 1
        ? managed[0].id
        : undefined;
  const enabled = resolved
    ? new Set(selectedPackIds(resolved, manifest))
    : null;

  info(
    `Packs from ${image} (manifest v${manifest.version}, ${manifest.packs.length} pack(s))` +
      (resolved ? ` — enabled on '${resolved}'` : ""),
  );
  console.log();

  for (const pack of manifest.packs) {
    const mark = enabled ? (enabled.has(pack.id) ? cyan("● ") : dim("○ ")) : "";
    const gate = pack.gated_by ? `  ${dim(`(requires ${pack.gated_by})`)}` : "";
    console.log(
      `  ${mark}${bold(pack.id)}  ${pack.name}  ${dim(`v${pack.version}`)}${gate}`,
    );
    if (pack.description) console.log(`      ${dim(truncate(pack.description, 100))}`);
    if (pack.depends_on.length > 0) {
      console.log(`      ${dim(`needs: ${pack.depends_on.join(", ")}`)}`);
    }
    if (pack.components.length > 0) {
      const table = new Table({
        head: [bold("Kind"), bold("ID"), bold("Component")],
        style: { head: [], border: [] },
      });
      for (const c of pack.components) {
        const cgate = c.gated_by ? ` ${dim(`(requires ${c.gated_by})`)}` : "";
        table.push([
          KIND_SINGULAR[c.kind] ?? c.kind,
          c.id,
          `${c.label || c.id}${cgate}`,
        ]);
      }
      // Keep the line under the header but drop the per-row separators, then
      // indent the whole table two levels so it nests under the pack.
      let seenSeparator = false;
      const lines = table
        .toString()
        .split("\n")
        .filter((line) => {
          if (!line.trimStart().startsWith("├")) return true;
          if (seenSeparator) return false;
          seenSeparator = true;
          return true;
        });
      console.log(lines.map((line) => `      ${line}`).join("\n"));
    }
    console.log();
  }
  if (enabled) {
    console.log(
      `  ${dim("Change with:")} ixora stack packs select ${resolved ?? ""}`.trimEnd(),
    );
    console.log();
  }
}

interface PacksSelectOpts {
  packs?: string;
  image?: string;
}

/**
 * `ixora stack packs select [system]` — choose which packs are enabled on a
 * system. Honours `--packs a,b` / `--packs all`, else opens the picker
 * pre-checked from the current selection. A subset writes the profile YAML;
 * selecting all removes it (deploys every pack).
 */
export async function cmdPacksSelect(
  systemId: string | undefined,
  opts: PacksSelectOpts = {},
): Promise<void> {
  const resolvedId = await resolveManagedSystem(systemId, "Configure");

  const image = resolveImageRef(opts.image);
  info("Fetching pack manifest from image...");
  const manifest = await ensureManifest(image);
  const allPacks = manifestPackIds(manifest);

  let selected: string[];
  if (opts.packs) {
    const { packs, unknown } = parsePacksFlag(opts.packs, manifest);
    if (unknown.length > 0) {
      die(`Unknown pack(s): ${unknown.join(", ")}. Available: ${allPacks.join(", ")}`);
    }
    selected = packs;
  } else {
    const picker = await promptPackPicker(
      manifest,
      selectedPackIds(resolvedId, manifest),
    );
    if (!picker.selected) {
      warn("No packs selected — leaving the system unchanged.");
      return;
    }
    selected = picker.packs;
  }

  const applied = applyPackSelection(resolvedId, selected, manifest);
  const summary =
    applied === "all"
      ? "all packs"
      : `${selected.length} pack(s): ${selected.join(", ")}`;
  success(
    `System '${resolvedId}' set to ${summary}. Restart to apply: ${bold(
      `ixora stack system restart ${resolvedId}`,
    )}`,
  );
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}
