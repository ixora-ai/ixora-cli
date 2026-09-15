import {
  requireInstalled,
  writeComposeFile,
  runCompose,
  resolveService,
} from "../lib/compose.js";
import {
  detectComposeCmd,
  verifyRuntimeRunning,
  detectPlatform,
  persistRuntime,
} from "../lib/platform.js";
import { waitForHealthy, dieUnhealthy } from "../lib/health.js";
import { info, success, die } from "../lib/ui.js";
import { printRunningBanner, printUsageBanner } from "../lib/banner.js";
import {
  resolveStackProfile,
  persistStackProfile,
  wasProfileExplicit,
} from "../lib/profile.js";

interface StartOptions {
  runtime?: string;
  profile?: string;
  pull?: boolean;
}

export async function cmdStart(
  opts: StartOptions,
  service?: string,
): Promise<void> {
  try {
    requireInstalled();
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
  persistRuntime(composeCmd);

  const profile = resolveStackProfile(opts);
  if (wasProfileExplicit(opts)) {
    info(`Setting stack profile: ${profile}`);
    persistStackProfile(profile);
  }

  // Regenerate compose file for current system count
  writeComposeFile();

  if (service) {
    const svc = resolveService(service);
    info(`Starting ${svc} (profile: ${profile})...`);
    await runCompose(composeCmd, ["up", "-d", svc], { profile });
    // Only an api-* service gets the health wait, and only for itself:
    // compose already gates `ui` on its api being healthy, and waiting on
    // "the first api" after starting mcp-<id> would judge a container this
    // command never touched (now that the wait also sees stopped ones).
    if (svc.startsWith("api-")) {
      const healthy = await waitForHealthy(composeCmd, { service: svc });
      if (!healthy) dieUnhealthy();
    }
    success(`Started ${svc}`);
    return;
  }

  success("Wrote docker-compose.yml");
  info(`Starting ixora services (profile: ${profile})...`);
  await runCompose(composeCmd, ["up", "-d", "--remove-orphans"], { profile });

  const healthy = await waitForHealthy(composeCmd);
  if (!healthy) dieUnhealthy();

  printRunningBanner({ profile });
  printUsageBanner();
}
