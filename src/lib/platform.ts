import { arch } from "node:os";
import { execa } from "execa";
import { envGet, updateEnvKey } from "./env.js";

export type ComposeCmd = "docker compose" | "podman compose" | "docker-compose";

/** .env key recording the runtime the stack was last installed/started with. */
export const RUNTIME_ENV_KEY = "IXORA_RUNTIME";

export async function detectComposeCmd(
  optRuntime?: string,
): Promise<ComposeCmd> {
  if (optRuntime) {
    switch (optRuntime) {
      case "docker":
        return "docker compose";
      case "podman":
        return "podman compose";
      default:
        throw new Error(
          `Unknown runtime: ${optRuntime} (choose: docker, podman)`,
        );
    }
  }

  // Honor the runtime the stack was provisioned with before probing. Probing
  // prefers docker, and `docker compose version` succeeds even when the
  // engine is stopped (it never contacts the daemon) — so on a machine with
  // both CLIs installed and the stack running under podman, probing targets
  // docker and every compose call silently sees no containers.
  const stored = envGet(RUNTIME_ENV_KEY).trim();
  if (stored === "docker") return "docker compose";
  if (stored === "podman") return "podman compose";

  // Try docker compose (v2)
  try {
    await execa("docker", ["compose", "version"]);
    return "docker compose";
  } catch {}

  // Try podman compose
  try {
    await execa("podman", ["compose", "version"]);
    return "podman compose";
  } catch {}

  // Try docker-compose (v1)
  try {
    await execa("docker-compose", ["version"]);
    return "docker-compose";
  } catch {}

  throw new Error(
    "Neither 'docker compose', 'podman compose', nor 'docker-compose' found.\nPlease install Docker or Podman first.",
  );
}

export async function verifyRuntimeRunning(
  composeCmd: ComposeCmd,
): Promise<void> {
  const runtime = composeCmd.startsWith("docker") ? "docker" : "podman";
  try {
    await execa(runtime, ["info"]);
  } catch {
    const name = runtime === "docker" ? "Docker Desktop" : "Podman";
    throw new Error(`${name} is not running. Please start it and try again.`);
  }
  await verifyComposeProvider(composeCmd);
}

/**
 * `podman compose` is only a shim: it shells out to an external Compose
 * provider (`podman-compose`, or a standalone `docker-compose` binary) and,
 * with none installed, every compose call dies deep inside podman with
 * "looking up compose provider failed" plus a dump of its search paths. Probe
 * for a provider up front so a missing one surfaces as a single actionable
 * line instead of that leak. `docker compose` is built into the docker CLI and
 * v1 `docker-compose` is itself the provider — neither needs this check.
 */
export async function verifyComposeProvider(
  composeCmd: ComposeCmd,
): Promise<void> {
  if (composeCmd !== "podman compose") return;
  try {
    await execa("podman", ["compose", "version"]);
  } catch {
    throw new Error(
      "Podman has no Compose provider installed. `podman compose` needs " +
        "`podman-compose` (or a standalone `docker-compose`) on your PATH.\n" +
        "Install one, then re-run:\n" +
        "  brew install podman-compose     (Homebrew)\n" +
        "  pip3 install podman-compose     (Python / pip)",
    );
  }
}

export function detectPlatform(): { dbImage?: string } {
  const cpuArch = arch();
  if (cpuArch === "ppc64") {
    return {
      dbImage:
        process.env["IXORA_DB_IMAGE"] ??
        `ghcr.io/ibmi-agi/ixora-db:${process.env["IXORA_VERSION"] ?? "latest"}`,
    };
  }
  return {};
}

export function getComposeParts(cmd: ComposeCmd): [string, string[]] {
  if (cmd === "docker-compose") {
    return ["docker-compose", []];
  }
  const [bin, sub] = cmd.split(" ");
  return [bin, [sub]];
}

export function getRuntimeBin(cmd: ComposeCmd): string {
  return cmd.startsWith("docker") ? "docker" : "podman";
}

/**
 * Record which runtime the stack is running under so later invocations —
 * including runtime commands, which have no --runtime flag — target it
 * instead of re-probing. v1 docker-compose is not recorded: "docker" maps
 * back to the v2 `docker compose` on read, which a v1-only machine lacks.
 */
export function persistRuntime(composeCmd: ComposeCmd): void {
  if (composeCmd === "docker-compose") return;
  updateEnvKey(RUNTIME_ENV_KEY, getRuntimeBin(composeCmd));
}
