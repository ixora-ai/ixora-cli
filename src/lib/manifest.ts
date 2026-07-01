import { execa } from "execa";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import Table from "cli-table3";
import { IXORA_DIR } from "./constants.js";
import {
  type ComposeCmd,
  detectComposeCmd,
  getRuntimeBin,
} from "./platform.js";
import { bold, dim } from "./ui.js";

/**
 * Pack manifest baked into the API image at build time.
 *
 * Schema mirrors what `app/packs::emit_manifest()` emits in the ibmi-agi/ixora
 * repo (manifest v2). The CLI reads this from the running/installed image so
 * the pack picker doesn't have to hardcode pack names — every new pack on the
 * API side flows through automatically on the next upgrade.
 */
export type ComponentKind = "agents" | "teams" | "workflows" | "knowledge";

export interface ManifestPackComponent {
  id: string;
  kind: ComponentKind;
  label: string;
  description: string;
  needs: string[];
  /** Env var that must be set for this component to load. null = always on. */
  gated_by: string | null;
}

export interface ManifestPack {
  id: string;
  name: string;
  version: string;
  description: string;
  /** Ids of packs this one pulls in wholesale. */
  depends_on: string[];
  /** Env var gating the whole pack. null = always available. */
  gated_by: string | null;
  components: ManifestPackComponent[];
}

export interface Manifest {
  version: number;
  packs: ManifestPack[];
}

export const MANIFEST_PATH_IN_IMAGE =
  "/app/app/config/deployments/manifest.json";

export const MANIFEST_CACHE = join(IXORA_DIR, "manifest.cache.json");

/**
 * Read the manifest out of a built image without starting a container.
 *
 * Uses `<runtime> run --rm --entrypoint cat <image> /app/.../manifest.json`
 * — cheaper than `create` + `cp`, and the image is already pulled by the
 * time `install`/`upgrade` calls us. Callers that resolved a composeCmd
 * (e.g. via --runtime) should pass it; otherwise the runtime is detected,
 * so pure-podman boxes (no docker shim) work too.
 */
export async function fetchManifest(
  image: string,
  composeCmd?: ComposeCmd,
): Promise<Manifest> {
  const runtime = getRuntimeBin(composeCmd ?? (await detectComposeCmd()));
  const { stdout } = await execa(runtime, [
    "run",
    "--rm",
    "--entrypoint",
    "cat",
    image,
    MANIFEST_PATH_IN_IMAGE,
  ]);
  return parseManifest(stdout);
}

function parseManifest(raw: string): Manifest {
  const parsed = JSON.parse(raw) as Manifest & {
    components?: unknown;
  };
  if (parsed && parsed.components && !parsed.packs) {
    throw new Error(
      "This image ships a component-based (v1) manifest. This CLI needs a " +
        "pack-based (v2+) manifest — upgrade the image with `ixora stack upgrade`.",
    );
  }
  if (
    !parsed ||
    typeof parsed.version !== "number" ||
    !Array.isArray(parsed.packs)
  ) {
    throw new Error(
      "manifest.json from image is missing expected shape (version, packs[])",
    );
  }
  return parsed;
}

export function readCachedManifest(): Manifest | null {
  if (!existsSync(MANIFEST_CACHE)) return null;
  try {
    return parseManifest(readFileSync(MANIFEST_CACHE, "utf-8"));
  } catch {
    return null;
  }
}

export function cacheManifest(manifest: Manifest): void {
  mkdirSync(dirname(MANIFEST_CACHE), { recursive: true });
  writeFileSync(MANIFEST_CACHE, JSON.stringify(manifest, null, 2), "utf-8");
}

/**
 * Read cache; on miss, fetch from image and cache. `force` skips cache.
 */
export async function ensureManifest(
  image: string,
  {
    force = false,
    composeCmd,
  }: { force?: boolean; composeCmd?: ComposeCmd } = {},
): Promise<Manifest> {
  if (!force) {
    const cached = readCachedManifest();
    if (cached) return cached;
  }
  const fresh = await fetchManifest(image, composeCmd);
  cacheManifest(fresh);
  return fresh;
}

/** All pack ids in the manifest, in declaration order. */
export function manifestPackIds(manifest: Manifest): string[] {
  return manifest.packs.map((p) => p.id);
}

/** Total component count across a pack, for a compact "4 agents · 2 teams" summary. */
export function packContentsSummary(pack: ManifestPack): string {
  const counts: Record<ComponentKind, number> = {
    agents: 0,
    teams: 0,
    workflows: 0,
    knowledge: 0,
  };
  for (const c of pack.components) counts[c.kind] += 1;
  const parts: string[] = [];
  if (counts.agents) parts.push(`${counts.agents} agent${counts.agents > 1 ? "s" : ""}`);
  if (counts.teams) parts.push(`${counts.teams} team${counts.teams > 1 ? "s" : ""}`);
  if (counts.workflows)
    parts.push(`${counts.workflows} workflow${counts.workflows > 1 ? "s" : ""}`);
  if (counts.knowledge) parts.push(`${counts.knowledge} kb`);
  return parts.join(" · ");
}

const KIND_SINGULAR: Record<ComponentKind, string> = {
  agents: "agent",
  teams: "team",
  workflows: "workflow",
  knowledge: "knowledge",
};

/**
 * Kind | ID | Component table for a pack's contents — the one rendering
 * shared by `packs list` and the install-time pack picker.
 */
export function packComponentTable(pack: ManifestPack, indent = ""): string {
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
  // Keep the line under the header but drop the per-row separators.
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
  return lines.map((line) => `${indent}${line}`).join("\n");
}
