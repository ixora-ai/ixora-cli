import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { input, select } from "../lib/lazy-deps.js";
import { execa } from "../lib/lazy-deps.js";
import {
  envGet,
  updateEnvKey,
  writeEnvFile,
  type EnvConfig,
} from "../lib/env.js";
import { dbPasswordRefusal, writeComposeFile, runCompose } from "../lib/compose.js";
import {
  addSystem,
  readSystems,
  removeSystem,
} from "../lib/systems.js";
import {
  detectComposeCmd,
  verifyRuntimeRunning,
  detectPlatform,
  getRuntimeBin,
  persistRuntime,
  type ComposeCmd,
} from "../lib/platform.js";
import { waitForHealthy, dieUnhealthy } from "../lib/health.js";
import {
  CLI_NAME,
  SCRIPT_VERSION,
  COMPOSE_PROJECT,
  IXORA_DIR,
  IXORA_DIR_DISPLAY,
  COMPOSE_FILE,
  ENV_FILE,
  SYSTEMS_CONFIG,
} from "../lib/constants.js";
import { info, success, warn, die, bold, dim } from "../lib/ui.js";
import { printRunningBanner, printUsageBanner } from "../lib/banner.js";
import { ensureRegistryAuth } from "../lib/ghcr.js";
import {
  fetchImageTags,
  normalizeVersion,
  RegistryAuthError,
} from "../lib/registry.js";
import { applyModelChoice, promptModelChoice } from "../lib/models.js";
import { clientForContext } from "../lib/agentos-client.js";
import { resolveAgentOSTarget } from "../lib/agentos-resolver.js";
import { ensureManifest, manifestPackIds } from "../lib/manifest.js";
import { promptPackPicker } from "../lib/picker.js";
import { applyPackSelection, parsePacksFlag } from "../lib/profiles.js";
import { imageVersionRefusal, tagsForCli } from "../lib/version-gate.js";

interface InstallOptions {
  runtime?: string;
  imageVersion?: string;
  profile?: string;
  /** `--packs a,b` / `--packs all` — non-interactive pack selection. */
  packs?: string;
  pull?: boolean;
}

/**
 * Postgres sets its password only when it initialises an empty volume, so a
 * generated DB_PASS is only safe while no data volume exists yet.
 */
async function pgdataVolumeExists(composeCmd: ComposeCmd): Promise<boolean> {
  const result = await execa(
    getRuntimeBin(composeCmd),
    ["volume", "inspect", `${COMPOSE_PROJECT}_pgdata`],
    { reject: false, stdio: "pipe" },
  );
  return result.exitCode === 0;
}

export async function cmdInstall(opts: InstallOptions): Promise<void> {
  // Detect existing install first so the banner accurately announces
  // "Installing" vs "Reconfiguring" — previously the banner said
  // "Installing" even in reconfigure flows, which contradicted the
  // next prompt the user saw. Keyed on the compose file, not IXORA_DIR:
  // a pre-install `ixora stack register` already creates the dir + .env.
  const isReconfigure = existsSync(COMPOSE_FILE);
  info(
    `${isReconfigure ? "Reconfiguring" : "Installing"} ixora (CLI v${SCRIPT_VERSION})`,
  );
  console.log();

  // Only images of this CLI's major, checked before any prompt. A reconfigure
  // of an install pinned to another major (the preview) is not an upgrade
  // path: that install is removed first, then this one installed.
  for (const tag of [envGet("IXORA_VERSION"), opts.imageVersion]) {
    const refusal = tag ? imageVersionRefusal(tag) : null;
    if (refusal) die(refusal);
  }

  let composeCmd;
  try {
    composeCmd = await detectComposeCmd(opts.runtime);
    await verifyRuntimeRunning(composeCmd);
  } catch (e: unknown) {
    die((e as Error).message);
  }
  detectPlatform();
  info(`Using: ${composeCmd}`);
  console.log();

  if (isReconfigure) {
    warn(`Existing installation found at ${IXORA_DIR}`);
    const action = await select({
      message: "What would you like to do?",
      choices: [
        {
          name: "Reconfigure — re-run setup prompts (overwrites current config)",
          value: "reconfigure",
        },
        { name: "Cancel — keep existing installation", value: "cancel" },
      ],
      default: "reconfigure",
    });

    if (action === "cancel") {
      info("Cancelled");
      return;
    }
    console.log();
  }

  // Registry gate: the ghcr.io images may require a registered access
  // token. Resolved before the setup prompts so a user who can't pull isn't
  // asked to configure a stack first. `--no-pull` skips this preflight
  // (version listing and the manifest refresh may still touch the registry).
  let ghcrToken = "";
  if (opts.pull !== false) {
    ghcrToken = await ensureRegistryAuth(composeCmd);
  }

  const modelChoice = await promptModelChoice({ reconfigure: isReconfigure });
  console.log();

  const displayName = await input({
    message: "Display name:",
    default: readSystems().find((s) => s.id === "default")?.name ?? "default",
  });
  console.log();

  // Version selection
  let version: string;
  if (opts.imageVersion) {
    version = normalizeVersion(opts.imageVersion);
  } else {
    let tags: string[] = [];
    try {
      tags = await fetchImageTags("ibmi-agi/ixora-api", ghcrToken || undefined);
    } catch (err) {
      // With --no-pull there is no registration preflight, so an auth error
      // here keeps the old warn-and-fall-back behavior (no registry contact
      // was promised). Otherwise it is fatal: the pull would fail the same
      // way, after the user answered every prompt.
      if (err instanceof RegistryAuthError && opts.pull !== false) {
        die(
          ghcrToken
            ? `Registry denied access — the registry token may have expired or been revoked. Get a current token, then run: ${bold(`${CLI_NAME} stack register`)}`
            : `The Ixora images are private; a registry token is required. Register it first: ${bold(`${CLI_NAME} stack register`)}`,
        );
      }
      warn("Could not fetch available versions from registry");
    }

    // Only this CLI's major, newest first.
    tags = tagsForCli(tags);
    const curVersion = envGet("IXORA_VERSION");
    if (tags.length > 0) {
      version = await select<string>({
        message: "Select image version",
        choices: tags.map((t) => ({
          value: t,
          name: t === curVersion ? `${t} (current)` : t,
        })),
        default: tags[0],
      });
    } else if (curVersion && curVersion !== "latest") {
      version = curVersion;
    } else {
      // Always a concrete tag: `latest` need not be this CLI's major.
      die(
        `No image version to install. Pass one: ${bold(`${CLI_NAME} stack install --image-version <tag>`)}`,
      );
    }
  }
  console.log();

  // Stack profile at install time defaults to "full" (current behavior).
  // Users can switch later with `ixora start --profile headless`.
  // The model provider, its key and the default model go to the instance's
  // API once the stack is healthy, not to .env.
  const envConfig: EnvConfig = {
    ollamaHost: modelChoice.ollamaHost,
    profile: "full",
    version,
  };

  writeEnvFile(envConfig);
  persistRuntime(composeCmd);
  // Postgres is published on the host: a new database gets its own password
  // instead of the image default. An existing volume keeps the one it was
  // created with, which without DB_PASS is that default: refused.
  if (!envGet("DB_PASS")) {
    if (await pgdataVolumeExists(composeCmd)) die(dbPasswordRefusal()!);
    updateEnvKey("DB_PASS", randomBytes(24).toString("hex"));
  }
  success("Wrote .env");

  // Pack selection: fetch the manifest from the resolved image, then honour
  // --packs or run the picker (all packs pre-checked). A subset writes
  // ~/.ixora/profiles/default.yaml (bind-mounted on the next compose up); "all"
  // writes no profile, so the API loads the in-image full.yaml and future
  // packs auto-appear. Done before pull/up so the bind source exists.
  info("Fetching pack manifest from image...");
  const imageRef = `ghcr.io/ibmi-agi/ixora-api:${version}`;
  const manifest = await ensureManifest(imageRef, { force: true, composeCmd });
  const allPacks = manifestPackIds(manifest);

  let selectedPacks: string[];
  if (opts.packs) {
    const { packs, unknown } = parsePacksFlag(opts.packs, manifest);
    if (unknown.length > 0) {
      die(
        `Unknown pack(s): ${unknown.join(", ")}. Available: ${allPacks.join(", ")}`,
      );
    }
    selectedPacks = packs;
  } else {
    const picker = await promptPackPicker(manifest, allPacks);
    selectedPacks = picker.selected ? picker.packs : allPacks;
    if (!picker.selected) warn("No packs selected — enabling all packs.");
  }

  const applied = applyPackSelection("default", selectedPacks, manifest);
  if (applied === "subset") {
    success(
      `Enabled ${selectedPacks.length} pack(s) — wrote ${IXORA_DIR_DISPLAY}/profiles/default.yaml`,
    );
  } else {
    info("Enabled all packs.");
  }
  console.log();

  // Register default system in YAML (create or overwrite). Reconfigure keeps
  // a stack instance's admin token, as it keeps its vault key: its database
  // survives and still accepts that token, so a new one would leave the old
  // one valid beside it.
  const previous = readSystems().find((s) => s.id === "default");
  if (previous) {
    removeSystem("default", ENV_FILE, SYSTEMS_CONFIG, {
      keepKey: previous.kind === "stack",
    });
  }
  addSystem({ id: "default", name: displayName });
  success("Wrote ixora-systems.yaml");

  // Also generates the instance's vault key file and admin token when missing.
  writeComposeFile();
  success("Wrote docker-compose.yml");

  if (opts.pull !== false) {
    info("Pulling images...");
    await runCompose(composeCmd, ["pull"], { profile: "full" });
  }

  info("Starting services...");
  await runCompose(composeCmd, ["up", "-d", "--remove-orphans"], {
    profile: "full",
  });

  const healthy = await waitForHealthy(composeCmd);
  if (!healthy) dieUnhealthy();

  printRunningBanner({ profile: "full" });
  printUsageBanner();
  console.log(`  ${bold("Config dir:")}      ${dim(IXORA_DIR)}`);
  console.log();

  // With the `default` instance's admin sign-in key. A refusal leaves the
  // stack up: the warning names the commands that finish the job.
  info("Setting up the model...");
  await applyModelChoice(
    async () => clientForContext(await resolveAgentOSTarget({ instance: "default" })),
    modelChoice,
    readSystems().length > 1 ? " --instance default" : "",
  );
  console.log();
  info("Next, add an IBM i connection:");
  console.log(`  ${bold("ixora connections add --host <host> --user <USER>")}`);
  console.log();
}
