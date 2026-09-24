import { writeWarning } from "./agentos-output.js";
import { SCRIPT_VERSION, UPGRADE_GUIDE_URL } from "./constants.js";

/**
 * An Ixora CLI pairs with images and servers of its own major only: a 1.x CLI
 * writes a compose file a 0.x image cannot run, and speaks an auth protocol a
 * 0.x server does not have. The gate is inert while the CLI itself is 0.x (the
 * preview never enforced it), and a tag that is not semver (`latest`, a scratch
 * build) is let through.
 */

const INFO_TIMEOUT_MS = 2_000;

/** The major of a `[v]X.Y.Z[-pre]` version; null for anything else. */
export function semverMajor(version: string): number | null {
  const m = /^v?(\d+)\.\d+\.\d+(?:[-+].*)?$/.exec(version.trim());
  return m ? Number(m[1]) : null;
}

/** False only when both versions are semver and the CLI's major (≥ 1) differs. */
export function inCliMajor(
  version: string,
  cliVersion: string = SCRIPT_VERSION,
): boolean {
  const cli = semverMajor(cliVersion);
  const other = semverMajor(version);
  if (!cli || other === null) return true;
  return other === cli;
}

/** The registry tags a picker may offer: those in the CLI's major. */
export function tagsForCli(
  tags: string[],
  cliVersion: string = SCRIPT_VERSION,
): string[] {
  return tags.filter((t) => inCliMajor(t, cliVersion));
}

/** The refusal for an image tag outside the CLI's major; null when it may run. */
export function imageVersionRefusal(
  tag: string,
  cliVersion: string = SCRIPT_VERSION,
): string | null {
  if (inCliMajor(tag, cliVersion)) return null;
  return `Image version ${tag} cannot run under CLI ${cliVersion}, which runs ${semverMajor(cliVersion)}.x images only. See ${UPGRADE_GUIDE_URL}`;
}

/**
 * Warn, in one stderr line, when the server's `os_version` (public `GET /info`)
 * is outside the CLI's major. Silent when the server cannot be asked: the
 * command itself reports an unreachable server.
 */
export async function warnOnServerVersionSkew(
  baseUrl: string,
  label: string,
  cliVersion: string = SCRIPT_VERSION,
): Promise<void> {
  if (!semverMajor(cliVersion)) return;
  let osVersion: unknown;
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/info`, {
      signal: AbortSignal.timeout(INFO_TIMEOUT_MS),
    });
    if (!res.ok) return;
    osVersion = ((await res.json()) as { os_version?: unknown }).os_version;
  } catch {
    return;
  }
  if (typeof osVersion === "string" && !inCliMajor(osVersion, cliVersion)) {
    writeWarning(
      `${label} runs Ixora ${osVersion}; CLI ${cliVersion} is built for ${semverMajor(cliVersion)}.x. See ${UPGRADE_GUIDE_URL}`,
    );
  }
}
