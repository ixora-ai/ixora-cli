import readline from "node:readline";
import { checkbox } from "@inquirer/prompts";
import type { ComponentKind, Manifest, ManifestPack } from "./manifest.js";
import { packContentsSummary } from "./manifest.js";
import { dim } from "./ui.js";

export interface PackPickerResult {
  /** Whether the user confirmed a selection (false = Esc / bailed). */
  selected: boolean;
  /** Pack ids the user kept checked. */
  packs: string[];
}

/**
 * Single-screen multi-select of packs, pre-checked from `preselectedIds`.
 * Gated packs are shown but unselectable so the user sees what would be
 * available with the right env var set.
 */
export async function promptPackPicker(
  manifest: Manifest,
  preselectedIds: string[],
): Promise<PackPickerResult> {
  const preselected = new Set(preselectedIds);
  // `short: pack.id` keeps inquirer's post-selection echo compact and
  // grep-friendly instead of dumping the full rendered rows.
  const choices = manifest.packs.map((pack) => {
    const base = {
      name: renderRow(pack),
      short: pack.id,
      value: pack.id,
      description: renderPackComponents(pack),
    };
    return pack.gated_by
      ? { ...base, checked: false, disabled: dim(`(requires ${pack.gated_by})`) }
      : { ...base, checked: preselected.has(pack.id) };
  });

  // Esc-to-cancel: piggy-back on inquirer's raw-mode stdin so a keypress
  // listener can spot the escape key and abort the prompt's controller.
  if (process.stdin.isTTY) readline.emitKeypressEvents(process.stdin);
  const ac = new AbortController();
  const onKey = (
    _ch: string | undefined,
    key: { name?: string } | undefined,
  ): void => {
    if (key?.name === "escape") ac.abort();
  };
  process.stdin.on("keypress", onKey);

  let picked: string[];
  try {
    picked = await checkbox<string>(
      {
        message: "Select packs to enable for this system (Esc to cancel)",
        choices,
        pageSize: 18,
        loop: false,
        // The description carries its own dim styling; identity here stops
        // the default theme from repainting the whole block cyan.
        theme: { style: { description: (text: string) => text } },
      },
      { signal: ac.signal },
    );
  } catch (e) {
    if ((e as Error)?.name === "AbortPromptError") {
      return { selected: false, packs: [] };
    }
    throw e;
  } finally {
    process.stdin.off("keypress", onKey);
  }

  return { selected: picked.length > 0, packs: picked };
}

function renderRow(pack: ManifestPack): string {
  const contents = packContentsSummary(pack);
  const meta = [`v${pack.version}`, contents].filter(Boolean).join(" · ");
  const deps =
    pack.depends_on.length > 0
      ? `  ${dim(`needs ${pack.depends_on.join(", ")}`)}`
      : "";
  return `${pack.id.padEnd(20)}  ${pack.name}  ${dim(meta)}${deps}`;
}

/**
 * Component listing shown under the picker for the highlighted pack —
 * one line per kind so counts in the row ("4 agents") have names behind them.
 */
export function renderPackComponents(pack: ManifestPack): string {
  const byKind = new Map<ComponentKind, string[]>();
  for (const c of pack.components) {
    const label = c.label || c.id;
    const entry = c.gated_by ? `${label} (requires ${c.gated_by})` : label;
    byKind.set(c.kind, [...(byKind.get(c.kind) ?? []), entry]);
  }
  if (byKind.size === 0) return dim(`${pack.id} ships no components`);
  const lines = [...byKind].map(
    ([kind, entries]) => `  ${kind.padEnd(9)}  ${entries.join(", ")}`,
  );
  return dim([`${pack.id} ships:`, ...lines].join("\n"));
}
