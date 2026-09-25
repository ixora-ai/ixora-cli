import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  chmodSync,
} from "node:fs";
import { join } from "node:path";
import { CLI_NAME, IXORA_DIR } from "./constants.js";
import type { Manifest } from "./manifest.js";
import { manifestPackIds } from "./manifest.js";

/**
 * User-authored pack selection — the YAML written by `ixora stack install` or
 * `ixora stack packs select` when a SUBSET of packs is chosen. Bind-mounted
 * into the API container at /app/app/config/deployments/_user/<id>.yaml, where
 * `app/packs` reads its `packs:` key.
 *
 * A system with no profile file deploys every pack (the in-image full.yaml,
 * `packs: all`) — so the profile only ever holds a subset.
 */
export interface UserProfile {
  packs: string[];
}

export const PROFILES_DIR = join(IXORA_DIR, "profiles");

export function userProfilePath(systemId: string): string {
  return join(PROFILES_DIR, `${systemId}.yaml`);
}

export function hasUserProfile(systemId: string): boolean {
  return existsSync(userProfilePath(systemId));
}

export function readUserProfile(systemId: string): UserProfile | null {
  const path = userProfilePath(systemId);
  if (!existsSync(path)) return null;
  return parseProfileYaml(readFileSync(path, "utf-8"));
}

export function writeUserProfile(systemId: string, profile: UserProfile): void {
  mkdirSync(PROFILES_DIR, { recursive: true });
  const path = userProfilePath(systemId);
  // .bak on overwrite — same pattern as env.ts uses for .env.bak.
  if (existsSync(path)) renameSync(path, `${path}.bak`);
  writeFileSync(path, renderProfileYaml(systemId, profile), "utf-8");
  chmodSync(path, 0o600);
}

/** Remove a pack profile, leaving a .bak behind for one-step recovery. */
export function deleteUserProfile(systemId: string): void {
  const path = userProfilePath(systemId);
  if (existsSync(path)) renameSync(path, `${path}.bak`);
}

// ---------------------------------------------------------------------------
// Selection helpers — shared by install and `stack packs select`.
// ---------------------------------------------------------------------------

/** The pack ids currently deployed on a system: its profile, or all packs. */
export function selectedPackIds(systemId: string, manifest: Manifest): string[] {
  const profile = readUserProfile(systemId);
  if (profile && profile.packs.length > 0) return profile.packs;
  return manifestPackIds(manifest);
}

/** Ids in `selected` that aren't packs in the manifest. */
export function unknownPackIds(selected: string[], manifest: Manifest): string[] {
  const known = new Set(manifestPackIds(manifest));
  return selected.filter((id) => !known.has(id));
}

/**
 * Parse a `--packs a,b` / `--packs all` flag into explicit pack ids. Returns
 * the unknown ids so the caller can `die` with an actionable message.
 */
export function parsePacksFlag(
  value: string,
  manifest: Manifest,
): { packs: string[]; unknown: string[] } {
  if (value.trim().toLowerCase() === "all") {
    return { packs: manifestPackIds(manifest), unknown: [] };
  }
  const packs = [
    ...new Set(
      value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  return { packs, unknown: unknownPackIds(packs, manifest) };
}

/**
 * Persist a pack selection for an instance: write a profile for a subset, or
 * delete it when every pack is selected (no profile ⇒ all packs ⇒ future
 * packs auto-included on upgrade). Returns which case applied.
 */
export function applyPackSelection(
  systemId: string,
  selected: string[],
  manifest: Manifest,
): "all" | "subset" {
  const all = manifestPackIds(manifest);
  const isAll =
    selected.length === all.length && all.every((id) => selected.includes(id));
  if (isAll) {
    deleteUserProfile(systemId);
    return "all";
  }
  writeUserProfile(systemId, { packs: selected });
  return "subset";
}

// ---------------------------------------------------------------------------
// Lightweight YAML emit / parse — same minimal-shape approach as systems.ts.
// The format is fixed (we own both writer and reader), so there's no point in
// pulling a YAML dep into the CLI just for this.
// ---------------------------------------------------------------------------

function renderProfileYaml(systemId: string, profile: UserProfile): string {
  const lines: string[] = [
    `# Pack selection for instance '${systemId}' — managed by ixora-cli.`,
    `# Bind-mounted into the API container as`,
    `# /app/app/config/deployments/_user/${systemId}.yaml and read by app/packs.`,
    `# Edit via '${CLI_NAME} stack packs select ${systemId}'.`,
  ];
  if (profile.packs.length === 0) {
    lines.push(`packs: []`);
  } else {
    lines.push(`packs:`);
    for (const id of profile.packs) lines.push(`  - ${id}`);
  }
  return `${lines.join("\n")}\n`;
}

function parseProfileYaml(raw: string): UserProfile {
  const packs: string[] = [];
  let inPacks = false;

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (/^packs:\s*\[\s*\]\s*$/.test(trimmed)) {
      inPacks = false;
      continue;
    }
    if (/^packs:\s*$/.test(trimmed)) {
      inPacks = true;
      continue;
    }
    // A different top-level key (e.g. a stale pre-migration `agents:`) ends
    // the packs block; such keys are ignored (old profiles ⇒ empty ⇒ all).
    if (/^[A-Za-z_]+:/.test(trimmed)) {
      inPacks = false;
      continue;
    }

    const item = line.match(/^\s+-\s+(.+?)\s*$/);
    if (item && inPacks) packs.push(item[1]);
  }
  return { packs };
}
