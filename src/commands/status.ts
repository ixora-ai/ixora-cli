import chalk from "chalk";
import { envGet } from "../lib/env.js";
import {
  parseComposeImages,
  parseComposePs,
  requireComposeFile,
  runCompose,
  runComposeCapture,
} from "../lib/compose.js";
import {
  detectComposeCmd,
  verifyRuntimeRunning,
  detectPlatform,
} from "../lib/platform.js";
import { CLI_NAME, DEFAULT_UI_PORT, IXORA_DIR } from "../lib/constants.js";
import { GHCR_TOKEN_EXPIRES_KEY } from "../lib/ghcr.js";
import { die, dim, warn } from "../lib/ui.js";
import { printRunningBanner } from "../lib/banner.js";
import { resolveStackProfile } from "../lib/profile.js";

interface StatusOptions {
  runtime?: string;
  profile?: string;
}

export async function cmdStatus(opts: StatusOptions): Promise<void> {
  try {
    requireComposeFile();
  } catch (e: unknown) {
    die((e as Error).message);
  }

  let composeCmd;
  try {
    composeCmd = await detectComposeCmd(opts.runtime);
    await verifyRuntimeRunning(composeCmd);
  } catch (e: unknown) {
    die((e as Error).message);
  }
  detectPlatform();

  const profile = resolveStackProfile(opts);
  const version = envGet("IXORA_VERSION") || "latest";

  let runningServices = new Set<string>();
  try {
    const psJson = await runComposeCapture(
      composeCmd,
      ["ps", "--format", "json"],
      { profile },
    );
    runningServices = getRunningServices(psJson);
  } catch {
    // Compose ps may fail if runtime is unavailable
  }

  // Only the `full` profile includes the UI — never report on it under
  // `headless` even if a stale UI container from a prior `--profile full`
  // run is still up.
  const uiInProfile = profile === "full";
  if (!uiInProfile) {
    runningServices.delete("ui");
  }

  const uiStatus = !uiInProfile
    ? chalk.dim("(not in profile)")
    : runningServices.has("ui")
      ? chalk.green(`http://localhost:${DEFAULT_UI_PORT}`)
      : chalk.yellow("stopped");

  warnOnTokenExpiry();

  console.log();
  console.log(`  ${chalk.bold("Profile:")}  ${profile}`);
  console.log(`  ${chalk.bold("Version:")}  ${version}`);
  console.log(`  ${chalk.bold("Config:")}   ${IXORA_DIR}`);
  console.log(`  ${chalk.bold("UI:")}       ${uiStatus}`);
  console.log();

  await runCompose(composeCmd, ["ps"], { profile });

  // Show running container images so users can verify actual versions
  try {
    const output = await runComposeCapture(
      composeCmd,
      ["images", "--format", "json"],
      { profile },
    );

    if (output.trim()) {
      // Repository/Tag only exist in docker compose v2 images JSON —
      // skip the section when a podman-compose box returns podman's schema.
      const images = parseComposeImages(output).filter(
        (img) => img.Repository,
      );
      if (images.length > 0) {
        console.log();
        console.log(`  ${chalk.bold("Images:")}`);
        for (const img of images) {
          const tag = img.Tag || "unknown";
          const id = img.ID ? ` (${img.ID.slice(0, 12)})` : "";
          const tagDisplay = tag === "latest" ? `${tag}${dim(id)}` : tag;
          console.log(`    ${dim(`${img.Repository || ""}:`)}${tagDisplay}`);
        }
        console.log();
      }
    }
  } catch {
    // Compose images not available if services aren't running
  }

  if (runningServices.size > 0) {
    printRunningBanner({ runningServices, profile });
  }
}

/**
 * Surface the registry token's expiry (recorded at register time)
 * when it is near or past — pulls stop working the day it lapses.
 */
function warnOnTokenExpiry(): void {
  const raw = envGet(GHCR_TOKEN_EXPIRES_KEY);
  if (!raw) return;
  const expires = new Date(raw);
  if (Number.isNaN(expires.getTime())) return;

  const day = expires.toISOString().slice(0, 10);
  const daysLeft = Math.floor((expires.getTime() - Date.now()) / 86_400_000);
  if (daysLeft < 0) {
    warn(
      `Registry token expired on ${day} — image pulls will fail. Get a current token, then run: ${CLI_NAME} stack register`,
    );
  } else if (daysLeft <= 14) {
    warn(
      `Registry token expires in ${daysLeft} day(s) (${day}). Request a renewal, then run: ${CLI_NAME} stack register`,
    );
  }
}

function getRunningServices(output: string): Set<string> {
  return new Set(
    parseComposePs(output)
      .filter((s) => s.State === "running" && s.Service)
      .map((s) => s.Service as string),
  );
}
