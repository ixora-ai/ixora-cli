import { select } from "../lib/lazy-deps.js";
import { envGet, updateEnvKey } from "../lib/env.js";
import {
  dbPasswordRefusal,
  requireInstalled,
  writeComposeFile,
  runCompose,
} from "../lib/compose.js";
import {
  detectComposeCmd,
  verifyRuntimeRunning,
  detectPlatform,
  persistRuntime,
  getRuntimeBin,
} from "../lib/platform.js";
import { waitForHealthy } from "../lib/health.js";
import {
  CLI_NAME,
  COMPOSE_PROJECT,
  LAST_AGNO2_IMAGE_VERSION,
  UPGRADE_HEALTH_TIMEOUT,
} from "../lib/constants.js";
import { info, warn, error, die, bold } from "../lib/ui.js";
import { printRunningBanner } from "../lib/banner.js";
import { ensureRegistryAuth } from "../lib/ghcr.js";
import {
  fetchImageTags,
  normalizeVersion,
  RegistryAuthError,
} from "../lib/registry.js";
import {
  resolveStackProfile,
  persistStackProfile,
  wasProfileExplicit,
} from "../lib/profile.js";
import { getManagedSystems, readSystems } from "../lib/systems.js";
import {
  ensureManifest,
  manifestPackIds,
  readCachedManifest,
  diffManifests,
} from "../lib/manifest.js";
import type { Manifest, ManifestDiff } from "../lib/manifest.js";
import {
  applyPackSelection,
  deleteUserProfile,
  hasUserProfile,
  readUserProfile,
  selectedPackIds,
  writeUserProfile,
} from "../lib/profiles.js";
import { formatPackChanges } from "../lib/pack-changes.js";
import { confirmYesNo } from "../infra/console.js";
import { imageVersionRefusal, tagsForCli } from "../lib/version-gate.js";

interface UpgradeOptions {
  runtime?: string;
  imageVersion?: string;
  version?: string;
  profile?: string;
  pull?: boolean;
}

function rollback(previousVersion: string): void {
  warn("Rolling back to previous version...");
  updateEnvKey("IXORA_VERSION", previousVersion);
  writeComposeFile();
  info(`Reverted IXORA_VERSION to ${previousVersion}`);
}

// Every per-instance `ai_<id>` database lives in this one volume, so a single
// backup (and a single bad boot) covers every stack instance.
const PGDATA_VOLUME = `${COMPOSE_PROJECT}_pgdata`;

/**
 * Printed, and confirmed, before anything is modified. The API migrates the
 * database schema in place the first time it boots on a new image — nothing in
 * the CLI applies or reverts it — and the previous image cannot always read
 * the result (a 2.x image on the agno 3.0 schema can no longer write metrics).
 * Postgres files copied from a running cluster are not a usable backup, hence
 * the stop. The prompt is the pause the backup needs; without a terminal
 * (scripted upgrades) it is skipped and the upgrade continues.
 */
async function confirmMigrationNotice(runtime: string): Promise<boolean> {
  warn(
    "The API migrates the database schema in place the first time it boots on the new image; " +
      "the previous image may not be able to read a migrated database.",
  );
  console.log(
    `  To keep a way back, back up the data volume first:\n` +
      `    ${bold(`${CLI_NAME} stack stop && ${runtime} run --rm -v ${PGDATA_VOLUME}:/from -v "$PWD":/to alpine tar czf /to/ixora-pgdata.tgz -C /from .`)}`,
  );
  return confirmYesNo("Continue with the upgrade?", true);
}

/**
 * Every image up to LAST_AGNO2_IMAGE_VERSION runs agno 2.x; every later one is
 * on the 3.0 schema. A tag that is not a plain vX.Y.Z (`latest`, a suffixed
 * build) cannot be placed and answers false, so the schema-revert command is
 * only ever printed when it is known to apply.
 */
function isPreAgno3Image(version: string): boolean {
  const parse = (v: string) =>
    /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v.trim())?.slice(1, 4).map(Number);
  const a = parse(version);
  const b = parse(LAST_AGNO2_IMAGE_VERSION);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return true;
}

/**
 * Failure-path guidance for a stack coming off a 2.x image. `rollback` only
 * re-pins the image tag — by the time the health wait gave up, the 3.0 image
 * may already have rewritten the schema, which the 2.x image cannot fully use.
 * agno's migrate route runs `down` when the target is older than the stamped
 * version, and it reverts only the database of the instance it is sent to.
 * Between two 3.0 images there is no schema change to revert, so nothing is
 * printed.
 */
function printForwardMigratedHint(
  previousVersion: string,
  targetVersion: string,
): void {
  if (!isPreAgno3Image(previousVersion)) return;
  warn(
    `The ${PGDATA_VOLUME} volume may already be on ${targetVersion}'s database schema, which ${previousVersion} may not read cleanly (a 2.x image on the 3.0 schema cannot write metrics).`,
  );
  info(
    `To get back to ${previousVersion} with your data: restore your pre-upgrade backup of ${PGDATA_VOLUME} (it holds every instance's database), ` +
      `or bring ${targetVersion} up again (a finished migration is not repeated) and revert the schema with ` +
      `${bold("ixora databases migrate agentos-db --target-version 2.5.6")} (the pre-3.0 schema) — once per stack instance, ${bold("-i <id>")} — before re-pinning ${previousVersion}.`,
  );
}

export async function cmdUpgrade(opts: UpgradeOptions): Promise<void> {
  try {
    requireInstalled();
  } catch (e: unknown) {
    die((e as Error).message);
  }

  // A stack pinned to another major's images (the preview) is not upgraded in
  // place, nor one whose database still uses the default password. Checked
  // before anything changes, so a rollback below only ever re-pins a tag of
  // this CLI's major.
  const pinnedRefusal = imageVersionRefusal(envGet("IXORA_VERSION")) ?? dbPasswordRefusal();
  if (pinnedRefusal) die(pinnedRefusal);

  let composeCmd;
  try {
    composeCmd = await detectComposeCmd(opts.runtime);
    await verifyRuntimeRunning(composeCmd);
  } catch (e: unknown) {
    die((e as Error).message);
  }
  detectPlatform();
  persistRuntime(composeCmd);

  // Registry gate — a hard stop here, before anything is torn down,
  // beats an auth failure halfway through the upgrade.
  let ghcrToken = "";
  if (opts.pull !== false) {
    ghcrToken = await ensureRegistryAuth(composeCmd);
  }

  const profile = resolveStackProfile(opts);
  if (wasProfileExplicit(opts)) {
    info(`Setting stack profile: ${profile}`);
    persistStackProfile(profile);
  }

  const previousVersion = envGet("IXORA_VERSION") || "latest";

  // Resolve target version: positional arg > --image-version > interactive select
  let targetVersion: string;
  const explicitVersion = opts.version || opts.imageVersion;

  if (explicitVersion) {
    targetVersion = normalizeVersion(explicitVersion);
    const refusal = imageVersionRefusal(targetVersion);
    if (refusal) die(refusal);
  } else {
    // Fetch available versions and prompt
    let tags: string[];
    try {
      tags = await fetchImageTags("ibmi-agi/ixora-api", ghcrToken || undefined);
    } catch (err) {
      // With --no-pull no registry contact was promised (matching install) —
      // fall through to the "specify a version" guidance instead of gating.
      if (err instanceof RegistryAuthError && opts.pull !== false) {
        die(
          ghcrToken
            ? `Registry denied access — the registry token may have expired or been revoked. Get a current token, then run: ${bold(`${CLI_NAME} stack register`)}`
            : `The Ixora images are private; a registry token is required. Register it first: ${bold(`${CLI_NAME} stack register`)}`,
        );
      }
      warn("Could not fetch available versions from registry");
      die(`Specify a version: ${CLI_NAME} stack upgrade <version>`);
    }

    // Only this CLI's major, newest first.
    tags = tagsForCli(tags);
    if (tags.length === 0) {
      die(
        `No release versions found in registry. Pass one: ${bold(`${CLI_NAME} stack upgrade --image-version <tag>`)}`,
      );
    }

    targetVersion = await select<string>({
      message: "Select version to upgrade to",
      choices: tags.map((t) => ({
        value: t,
        name: t === previousVersion ? `${t} (current)` : t,
      })),
      default: tags[0],
    });
  }

  info(`Upgrading ixora: ${previousVersion} -> ${targetVersion} (profile: ${profile})`);
  // Nothing has been written yet: a "no" (or Ctrl-C) here leaves .env, the
  // compose file and the running stack untouched for the backup.
  if (!(await confirmMigrationNotice(getRuntimeBin(composeCmd)))) {
    info("Cancelled — nothing was changed.");
    return;
  }

  // Persist previous version for rollback support
  updateEnvKey("IXORA_PREVIOUS_VERSION", previousVersion);

  // Write new version to .env so compose pull resolves correct image tags
  updateEnvKey("IXORA_VERSION", targetVersion);
  writeComposeFile();
  info("Wrote docker-compose.yml");

  // Pull BEFORE stopping anything: a pull failure (network, expired registry
  // token) must leave the running stack untouched instead of down.
  if (opts.pull !== false) {
    try {
      info("Pulling images...");
      await runCompose(composeCmd, ["pull"], { throwOnError: true, profile });
    } catch (err) {
      rollback(previousVersion);
      error((err as Error).message);
      info(
        `The running stack was left untouched. If images failed to pull ("denied"/"unauthorized"), run ${bold(`${CLI_NAME} stack register`)}, then retry with ${bold(`${CLI_NAME} stack upgrade ${targetVersion}`)}`,
      );
      process.exit(1);
    }
  }

  // Stop services -- downtime is acceptable. Profile-scoped so a co-resident
  // container outside the active profile (e.g. UI when profile=api) is left
  // alone.
  info("Stopping services...");
  try {
    await runCompose(composeCmd, ["down", "--remove-orphans"], {
      throwOnError: true,
      profile,
    });
  } catch (err) {
    // A failed stop must not leave .env/compose pointing at the new version
    // while the old containers are still (partially) up.
    rollback(previousVersion);
    error((err as Error).message);
    info(
      `Could not stop the running stack — the version change was rolled back. Check ${bold(`${CLI_NAME} stack status`)}, then retry.`,
    );
    process.exit(1);
  }

  let packDiff: ManifestDiff | null = null;
  let newManifest: Manifest | null = null;

  try {
    // Refresh manifest from the freshly-pulled image and reconcile each
    // system's custom profile with what the new image actually exposes.
    // Failures here are non-fatal — the API container will reject any
    // truly-missing IDs at boot, surfacing the same error loudly.
    try {
      const imageRef = `ghcr.io/ibmi-agi/ixora-api:${targetVersion}`;
      // Capture the outgoing manifest before the force-refresh overwrites the
      // cache, so we can show what the new image changes at the pack level.
      const prevManifest = readCachedManifest();
      newManifest = await ensureManifest(imageRef, {
        force: true,
        composeCmd,
      });
      if (prevManifest) packDiff = diffManifests(prevManifest, newManifest);
      await reconcileCustomProfiles(newManifest, packDiff);
    } catch (e) {
      warn(
        `Could not refresh component manifest: ${(e as Error).message}. ` +
          "Custom profiles will be validated by the API container instead.",
      );
    }

    // Start services
    info("Starting services...");
    await runCompose(composeCmd, ["up", "-d"], {
      throwOnError: true,
      profile,
    });

    // Health validation -- check return value. The first boot on a new image
    // migrates the schema before /health answers, so this wait is longer than
    // start/restart's: a timeout here tears the container down mid-migration.
    info(
      "First boot on the new image migrates the database schema if needed — allow a few minutes on a large database.",
    );
    const healthy = await waitForHealthy(composeCmd, {
      timeout: UPGRADE_HEALTH_TIMEOUT,
    });
    if (!healthy) {
      throw new Error(
        "Services did not become healthy after upgrade",
      );
    }
  } catch (err) {
    // Automatic rollback on any failure
    rollback(previousVersion);

    // Stop broken services so user isn't left with unhealthy containers
    try {
      await runCompose(composeCmd, ["down", "--remove-orphans"], { profile });
    } catch {
      // Best-effort stop -- don't mask the original error
    }

    error((err as Error).message);
    printForwardMigratedHint(previousVersion, targetVersion);
    info(
      `Run ${bold(`${CLI_NAME} stack logs`)} to investigate, then retry with ${bold(`${CLI_NAME} stack upgrade ${targetVersion}`)}`,
    );
    process.exit(1);
  }

  if (packDiff?.hasChanges && newManifest) {
    console.log();
    console.log(formatPackChanges(packDiff, enabledByInstance(newManifest)));
    console.log();
  }

  printRunningBanner({
    title: "Upgrade complete!",
    version: targetVersion,
    previousVersion,
    profile,
  });
}

/**
 * Reconcile each system's pack subset with the new image, then surface new packs.
 *
 * Removed packs are dropped from every subset (an image no longer shipping a
 * pack is authoritative). New packs are NOT auto-added — a subset is opt-in, so
 * a refresh shouldn't silently grow it; new packs are handled by `offerNewPacks`.
 * (Systems with no profile deploy all packs, including new ones, already.)
 */
async function reconcileCustomProfiles(
  manifest: Manifest,
  diff: ManifestDiff | null,
): Promise<void> {
  const known = new Set(manifestPackIds(manifest));
  for (const sys of getManagedSystems(readSystems())) {
    const profile = readUserProfile(sys.id);
    if (!profile) continue; // no profile = all packs; nothing to reconcile

    const filtered = profile.packs.filter((id) => known.has(id));
    if (filtered.length === profile.packs.length) continue;

    const removed = profile.packs.filter((id) => !known.has(id));
    warn(
      `Instance '${sys.id}': dropped pack(s) no longer in this image — ${removed.join(", ")}`,
    );
    if (filtered.length === 0) {
      // Nothing left → fall back to deploying every pack.
      deleteUserProfile(sys.id);
    } else {
      writeUserProfile(sys.id, { packs: filtered });
    }
  }

  await offerNewPacks(manifest, diff);
}

/**
 * Offer to enable brand-new packs, but only in the unambiguous case: an
 * interactive terminal with exactly one subset-profile instance. Anything else
 * (no TTY, zero or multiple subsets) leaves the changelog to point the user at
 * `ixora stack packs select`. Never auto-adopts a new pack into a subset.
 */
async function offerNewPacks(
  manifest: Manifest,
  diff: ManifestDiff | null,
): Promise<void> {
  const newPacks = diff?.added ?? [];
  if (newPacks.length === 0 || !process.stdin.isTTY) return;

  const subsets = getManagedSystems(readSystems())
    .filter((s) => hasUserProfile(s.id))
    .map((s) => s.id);
  if (subsets.length !== 1) return;

  const instanceId = subsets[0];
  for (const pack of newPacks) {
    const enable = await confirmYesNo(
      `Enable new pack '${pack.id}' on '${instanceId}'?`,
      false,
    );
    if (!enable) continue;
    const current = selectedPackIds(instanceId, manifest);
    applyPackSelection(instanceId, [...current, pack.id], manifest);
    info(`Enabled '${pack.id}' on '${instanceId}'.`);
  }
}

/** instance id -> set of pack ids currently enabled on it. */
function enabledByInstance(manifest: Manifest): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const sys of getManagedSystems(readSystems())) {
    map.set(sys.id, new Set(selectedPackIds(sys.id, manifest)));
  }
  return map;
}
