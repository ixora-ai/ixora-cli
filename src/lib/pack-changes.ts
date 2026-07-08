import chalk from "chalk";
import type {
  ComponentKind,
  ManifestDiff,
  ManifestPackComponent,
} from "./manifest.js";
import { packContentsSummary } from "./manifest.js";
import { bold, cyan, dim } from "./ui.js";

const KIND_LABEL: Record<ComponentKind, string> = {
  agents: "agent",
  teams: "team",
  workflows: "workflow",
  knowledge: "knowledge",
};

function quotedList(ids: string[]): string {
  return ids.map((id) => `'${id}'`).join(", ");
}

function instancesWith(
  packId: string,
  enabledByInstance: Map<string, Set<string>>,
): string[] {
  const ids: string[] = [];
  for (const [instance, packs] of enabledByInstance) {
    if (packs.has(packId)) ids.push(instance);
  }
  return ids;
}

function componentLine(glyph: string, c: ManifestPackComponent): string {
  return `      ${glyph} ${dim(KIND_LABEL[c.kind].padEnd(9))} ${c.label || c.id}`;
}

/**
 * Human-readable pack changelog for an image upgrade. Changed/removed packs are
 * annotated with which instances have them enabled. Pure — returns the block to
 * print (empty string when nothing changed).
 */
export function formatPackChanges(
  diff: ManifestDiff,
  enabledByInstance: Map<string, Set<string>>,
): string {
  if (!diff.hasChanges) return "";
  const lines: string[] = [bold("Pack changes:")];

  for (const { next, delta } of diff.changed) {
    const on = instancesWith(next.id, enabledByInstance);
    const where = on.length ? `  ${dim(`(enabled on ${quotedList(on)})`)}` : "";
    lines.push(`  ${chalk.yellow("~")} ${bold(next.id)}  ${dim("changed")}${where}`);
    for (const c of delta.added) lines.push(componentLine(chalk.green("+"), c));
    for (const c of delta.removed) lines.push(componentLine(chalk.red("-"), c));
  }

  for (const pack of diff.added) {
    const summary = packContentsSummary(pack);
    const meta = summary ? `  ${dim(summary)}` : "";
    lines.push(
      `  ${chalk.green("+")} ${bold(pack.id)}  ${cyan("NEW")}${meta}  ${dim("(not enabled)")}`,
    );
  }

  for (const pack of diff.removed) {
    const on = instancesWith(pack.id, enabledByInstance);
    const where = on.length
      ? `  ${dim(`(was enabled on ${quotedList(on)} — dropping it)`)}`
      : "";
    lines.push(`  ${chalk.red("-")} ${bold(pack.id)}  ${dim("removed")}${where}`);
  }

  return lines.join("\n");
}
