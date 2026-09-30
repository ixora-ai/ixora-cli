import ora from "ora";
import { execa } from "./lazy-deps.js";
import { type ComposeCmd, getRuntimeBin } from "./platform.js";
import { parseComposePs, runComposeCapture } from "./compose.js";
import { success, warn, error, bold } from "./ui.js";
import { CLI_NAME, HEALTH_TIMEOUT } from "./constants.js";

export interface WaitForHealthyOptions {
  timeout?: number;
  /** Specific api service to wait on (e.g. "api-default"). Default: first api-* service. */
  service?: string;
}

export interface ApiContainer {
  /** Container name, what the engine's `inspect` takes. */
  name: string;
  /** Compose service (`api-<id>`), what `ixora stack logs <service>` takes. */
  service: string;
}

/**
 * Find the API container in `compose ps --format json` output.
 *
 * Uses the normalized parser so it works for both docker compose v2
 * (ixora-api-default-1) and podman-compose (ixora_api-default_1) naming.
 */
export function findApiContainer(
  psJson: string,
  service?: string,
): ApiContainer | undefined {
  const entry = parseComposePs(psJson).find((e) =>
    service ? e.Service === service : /^api-/.test(e.Service ?? ""),
  );
  return entry?.Name && entry.Service
    ? { name: entry.Name, service: entry.Service }
    : undefined;
}

/**
 * Printed once a boot failure is established. `OOMKilled` alone never decides
 * failure: podman sets it whenever any process in the container's cgroup was
 * OOM-killed and keeps it across restarts, so a healthy container can carry
 * it — but on a container that just failed to boot it names the likely cause.
 */
function printBootFailureHints(oomKilled: boolean, service: string): void {
  if (oomKilled) {
    console.log(
      `\n  The engine reports the container was ${bold("OOM-killed")}: it ran out of memory during boot (a database migration on a large volume needs headroom) — free memory or raise the engine's memory limit.`,
    );
  }
  console.log(`\n  Run ${bold(`${CLI_NAME} stack logs ${service}`)} to investigate.`);
}

/**
 * Exit for a command that owes its caller a running stack and got `false`
 * from `waitForHealthy`. The wait has already printed the diagnosis (why the
 * boot failed, an OOM note, the logs pointer); this adds the `Error:` verdict
 * on stderr and exits 2 — a system fault, not user input — so the running
 * banner is never printed over a dead API and `ixora stack start && …` stops.
 */
export function dieUnhealthy(): never {
  error("ixora is not running — the API container did not become healthy");
  process.exit(2);
}

export async function waitForHealthy(
  composeCmd: ComposeCmd,
  options: WaitForHealthyOptions = {},
): Promise<boolean> {
  const timeout = options.timeout ?? HEALTH_TIMEOUT;
  const spinner = ora("Waiting for services to become healthy...").start();
  const runtime = getRuntimeBin(composeCmd);

  // Find the primary API container. `ps --all`, not `ps`: compose's default
  // listing hides containers that are not running, and a crash-looping one
  // spends most of its time between restarts (podman: `stopped`) — without
  // --all it was "not found" and the whole check skipped as a success.
  // podman-compose rejects --all (its ps lists every state anyway), hence
  // the fallback.
  let api: ApiContainer | undefined;
  try {
    const output = await runComposeCapture(composeCmd, [
      "ps",
      "--all",
      "--format",
      "json",
    ]).catch(() =>
      runComposeCapture(composeCmd, ["ps", "--format", "json"]),
    );
    api = findApiContainer(output, options.service);
  } catch {
    // Ignore errors finding container
  }

  if (!api) {
    spinner.stop();
    warn("Could not find API container — skipping health check");
    return true;
  }
  const apiContainer = api.name;

  spinner.text = `Waiting for services to become healthy (up to ${timeout}s)...`;

  // Wall-clock, not a sleep counter: each `inspect` below can take seconds on
  // a loaded engine, and counting only the sleeps let a "600s" wait run for
  // hours.
  const startedAt = Date.now();
  let elapsed = 0;
  // RestartCount at the first successful inspect. Only growth during this
  // wait counts: docker resets the counter on `start`, podman keeps it across
  // stop/start, so the absolute value means nothing.
  let restartsAtStart: number | undefined;
  while (elapsed < timeout) {
    try {
      const stateResult = await execa(runtime, [
        "inspect",
        "--format",
        "{{.State.Status}}|{{.RestartCount}}|{{.State.OOMKilled}}",
        apiContainer,
      ]);
      const [state, restartCountRaw, oomKilledRaw] = stateResult.stdout
        .trim()
        .split("|");
      const restartCount = Number(restartCountRaw) || 0;
      restartsAtStart ??= restartCount;
      const restarts = restartCount - restartsAtStart;
      const oomKilled = oomKilledRaw === "true";

      // `stopped` is podman's state between an exit and the cleanup that
      // makes it `exited` — or, under a restart policy, the next start.
      if (state === "exited" || state === "dead" || state === "stopped") {
        spinner.fail("API container failed to start");
        printBootFailureHints(oomKilled, api.service);
        return false;
      }

      // The api services run with `restart: unless-stopped`, which hides a
      // boot crash from the check above: the engine restarts the container
      // within its restart delay (podman: immediately), so a poll almost
      // always samples it as `running` again and a crash loop looks like a
      // slow boot until the timeout expires. A restart count that grows
      // during the wait — or docker's `restarting` state, reported only
      // between an exit and the next restart — is the crash loop showing.
      if (state === "restarting" || restarts > 0) {
        elapsed = Math.round((Date.now() - startedAt) / 1000);
        spinner.fail(
          `API container failed to start: it keeps crashing (restarted ${restarts} time${restarts === 1 ? "" : "s"} in ${elapsed}s)`,
        );
        printBootFailureHints(oomKilled, api.service);
        return false;
      }

      const healthResult = await execa(runtime, [
        "inspect",
        "--format",
        "{{.State.Health.Status}}",
        apiContainer,
      ]);
      const health = healthResult.stdout.trim();

      if (health === "healthy") {
        spinner.succeed("Services are healthy");
        return true;
      }
    } catch {
      // Container might not exist yet, keep waiting
    }

    await new Promise((r) => setTimeout(r, 2000));
    elapsed = Math.round((Date.now() - startedAt) / 1000);
    spinner.text = `Waiting for services to become healthy (${elapsed}s/${timeout}s)...`;
  }

  spinner.warn(
    `Services did not become healthy within ${timeout}s — they may still be starting`,
  );
  console.log(
    `  Run ${bold(`${CLI_NAME} stack logs ${api.service}`)} to investigate.`,
  );
  return false;
}
