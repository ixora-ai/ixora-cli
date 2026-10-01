import { select } from "../lib/lazy-deps.js";
import { envGet } from "../lib/env.js";
import {
  ensureManifest,
  manifestPackIds,
  packComponentTable,
} from "../lib/manifest.js";
import { promptPackPicker } from "../lib/picker.js";
import {
  applyPackSelection,
  parsePacksFlag,
  selectedPackIds,
} from "../lib/profiles.js";
import { getManagedSystems, readSystems } from "../lib/systems.js";
import { bold, cyan, die, dim, info, success, warn } from "../lib/ui.js";
import { CLI_NAME } from "../lib/constants.js";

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
      `No stack instances configured. Run \`${CLI_NAME} stack install\` first, or ` +
        `\`${CLI_NAME} stack add\` to register one.`,
    );
  }
  if (systemId) {
    if (!systems.some((s) => s.id === systemId)) {
      die(
        `Instance '${systemId}' not found. Run \`${CLI_NAME} stack list\` to see configured stack instances.`,
      );
    }
    return systemId;
  }
  if (systems.length === 1) {
    info(
      `${action} the only configured instance: ${bold(systems[0].id)} ${dim(`(${systems[0].name})`)}`,
    );
    return systems[0].id;
  }
  return await select<string>({
    message: `Which instance do you want to ${action.toLowerCase()}?`,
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
 * `ixora stack packs list [instance]` — list the packs the image declares and,
 * when an instance can be resolved, mark which are enabled on it.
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
      `  ${mark}${bold(pack.id)}  ${pack.name}  ${dim(pack.version)}${gate}`,
    );
    if (pack.description) console.log(`      ${dim(truncate(pack.description, 100))}`);
    if (pack.depends_on.length > 0) {
      console.log(`      ${dim(`needs: ${pack.depends_on.join(", ")}`)}`);
    }
    if (pack.components.length > 0) {
      // Indent the whole table two levels so it nests under the pack.
      console.log(await packComponentTable(pack, "      "));
    }
    console.log();
  }
  if (enabled) {
    console.log(
      `  ${dim("Change with:")} ${CLI_NAME} stack packs select ${resolved ?? ""}`.trimEnd(),
    );
    console.log();
  }
}

interface PacksSelectOpts {
  packs?: string;
  image?: string;
}

/**
 * `ixora stack packs select [instance]` — choose which packs are enabled on an
 * instance. Honours `--packs a,b` / `--packs all`, else opens the picker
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
      warn("No packs selected — leaving the instance unchanged.");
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
    `Instance '${resolvedId}' set to ${summary}. Restart to apply: ${bold(
      `${CLI_NAME} stack restart ${resolvedId}`,
    )}`,
  );
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}
