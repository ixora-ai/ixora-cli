import { writeWarning } from "./agentos-output.js";
import { SCRIPT_VERSION, UPGRADE_GUIDE_URL } from "./constants.js";
import { authHeaders } from "./agentos-client.js";
import type { ResolvedAgentOSContext } from "./agentos-context.js";

/**
 * An Ixora CLI pairs with images and servers of its own major only: a 1.x CLI
 * writes a compose file a 0.x image cannot run, and speaks an auth protocol a
 * 0.x server does not have. The gate is inert while the CLI itself is 0.x (the
 * preview never enforced it), and a tag that is not semver (a `dev-<sha7>` or
 * scratch build) is let through. `latest` is refused: it stays at the last
 * preview image (v0.0.42), and a 1.x CLI always pins a concrete tag.
 */

const INFO_TIMEOUT_MS = 2_000;

/** The major of a `[v]X.Y.Z[-pre]` version; null for anything else. */
export function semverMajor(version: string): number | null {
  const m = /^v?(\d+)\.\d+\.\d+(?:[-+].*)?$/.exec(version.trim());
  return m ? Number(m[1]) : null;
}

/**
 * False when the CLI is ≥ 1 and the version is `latest` or a semver of
 * another major.
 */
export function inCliMajor(
  version: string,
  cliVersion: string = SCRIPT_VERSION,
): boolean {
  const cli = semverMajor(cliVersion);
  if (cli && version.trim() === "latest") return false;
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
 * Warn, in one stderr line, when the server's `os_version` (`GET /info`) is
 * outside the CLI's major. `/info` needs a credential outside a dev instance,
 * so it carries the command's bearer. Silent when the server cannot be asked,
 * refuses, or the credential cannot be used: the command itself reports that.
 */
export async function warnOnServerVersionSkew(
  ctx: ResolvedAgentOSContext,
  label: string,
  cliVersion: string = SCRIPT_VERSION,
): Promise<void> {
  if (!semverMajor(cliVersion)) return;
  let osVersion: unknown;
  try {
    const res = await fetch(`${ctx.baseUrl.replace(/\/$/, "")}/info`, {
      headers: await authHeaders(ctx),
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
