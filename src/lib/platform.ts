import { arch } from "node:os";
import { execa } from "execa";
import { ENV_FILE } from "./constants.js";
import { envGet } from "./env.js";

export type ComposeCmd = "docker compose" | "podman compose" | "docker-compose";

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
}

/**
 * Platform-specific env for the compose subprocess. agnohq/pgvector publishes
 * no ppc64le manifest, so on Power the DB image falls back to the custom
 * ghcr.io/ibmi-agi/ixora-db build, tagged in lockstep with the stack version.
 * A user-set IXORA_DB_IMAGE always wins: a shell export is already in the
 * inherited process env, and a .env value is read by compose via --env-file —
 * injecting over either would shadow it, so both cases inject nothing.
 */
export function platformComposeEnv(
  envFile: string = ENV_FILE,
  cpuArch: string = arch(),
): Record<string, string> {
  if (cpuArch !== "ppc64") return {};
  if (process.env["IXORA_DB_IMAGE"] || envGet("IXORA_DB_IMAGE", envFile)) {
    return {};
  }
  const version = envGet("IXORA_VERSION", envFile) || "latest";
  return { IXORA_DB_IMAGE: `ghcr.io/ibmi-agi/ixora-db:${version}` };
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
