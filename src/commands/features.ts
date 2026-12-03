import type { Command } from "commander";
import {
  FEATURE_NAMES,
  type FeatureName,
  isValidFeatureName,
  resolveFeature,
  setFeatureFlag,
  GATED_FEATURES,
} from "../lib/features.js";
import { outputList, handleNoColorFlag } from "../lib/agentos-output.js";
import { die, success, warn, bold } from "../lib/ui.js";

/**
 * `ixora features list` — every gated feature with its enabled state + source.
 * `path` is the config-file seam (undefined ⇒ the default ~/.ixora/config.yaml).
 */
export async function cmdFeaturesList(cmd: Command, path?: string): Promise<void> {
  handleNoColorFlag(cmd);
  const rows = FEATURE_NAMES.map((name) => {
    const { enabled, source } = resolveFeature(name, path);
    // `enabled` stays a real boolean so `--json` is script-friendly; the table
    // renders it as true/false.
    return { feature: name, enabled, source };
  });
  await outputList(cmd, rows, {
    columns: ["FEATURE", "ENABLED", "SOURCE"],
    keys: ["feature", "enabled", "source"],
  });
}

/** `ixora features enable [name...]` */
export function cmdFeaturesEnable(names: string[], path?: string): void {
  const valid = validateNames(names);
  for (const name of valid) {
    setFeatureFlag(name, true, path);
    success(`Enabled feature '${name}' in config.`);
    // Env override outranks the config file — warn if the shell forces it off.
    const resolved = resolveFeature(name, path);
    if (resolved.source === "env" && !resolved.enabled) {
      warn(
        `${GATED_FEATURES[name].env}=${process.env[GATED_FEATURES[name].env]} is set in ` +
          `your environment and overrides this — '${name}' stays OFF until you unset it.`,
      );
    }
  }
  console.log(`  Available now: ${bold(`ixora ${valid[0]} --help`)}`);
}

/** `ixora features disable [name...]` */
export function cmdFeaturesDisable(names: string[], path?: string): void {
  const valid = validateNames(names);
  for (const name of valid) {
    setFeatureFlag(name, false, path);
    success(`Disabled feature '${name}'.`);
  }
}

function validateNames(names: string[]): FeatureName[] {
  if (names.length === 0) {
    die("Specify at least one feature. Run `ixora features list` to see them.");
  }
  for (const name of names) {
    if (!isValidFeatureName(name)) {
      die(
        `Unknown feature '${name}'. Valid features: ${FEATURE_NAMES.join(", ")}.`,
      );
    }
  }
  return names as FeatureName[];
}
