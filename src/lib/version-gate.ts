import { writeWarning } from "./agentos-output.js";
import { SCRIPT_VERSION, UPGRADE_GUIDE_URL } from "./constants.js";
import { authHeaders } from "./agentos-client.js";
import type { ResolvedAgentOSContext } from "./agentos-context.js";

/**
 * An Ixora CLI pairs with servers of its own major only: a 1.x CLI speaks an
 * auth protocol a 0.x server does not have. The check is inert while the CLI
 * itself is 0.x, and a version that is not semver (a `dev-<sha7>` or scratch
 * build) is let through.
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

/** How long an unanswered version check may hold up exit once the command is done. */
const EXIT_GRACE_MS = 250;

/**
 * The one-line warning when the server's `os_version` (`GET /info`) is outside
 * the CLI's major; null when it is not. `/info` needs a credential outside a
 * dev instance, so it carries the command's bearer. Null too when the server
 * cannot be asked, refuses, or the credential cannot be used: the command
 * itself reports that.
 */
export async function serverVersionSkew(
  ctx: ResolvedAgentOSContext,
  label: string,
  cliVersion: string = SCRIPT_VERSION,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!semverMajor(cliVersion)) return null;
  let osVersion: unknown;
  try {
    const timeout = AbortSignal.timeout(INFO_TIMEOUT_MS);
    const res = await fetch(`${ctx.baseUrl.replace(/\/$/, "")}/info`, {
      headers: await authHeaders(ctx),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!res.ok) return null;
    osVersion = ((await res.json()) as { os_version?: unknown }).os_version;
  } catch {
    return null;
  }
  if (typeof osVersion === "string" && !inCliMajor(osVersion, cliVersion)) {
    const line = `${label} runs Ixora ${osVersion}; CLI ${cliVersion} is built for ${semverMajor(cliVersion)}.x.`;
    // The cutover guide covers a 0.x preview server (`latest` is the preview's tag) only.
    const preview = osVersion.trim() === "latest" || semverMajor(osVersion) === 0;
    return preview ? `${line} See ${UPGRADE_GUIDE_URL}` : line;
  }
  return null;
}

/**
 * Check the server's version alongside the command instead of before it. The
 * warning, if any, is written to stderr when the process exits, under the
 * command's output, whether the command returned or exited. Returns `finish`,
 * for when the command's action returns: it gives a check still in flight
 * `EXIT_GRACE_MS` more, then drops it, so a slow `/info` never delays exit.
 */
export function startServerVersionCheck(
  ctx: ResolvedAgentOSContext,
  label: string,
  cliVersion: string = SCRIPT_VERSION,
): () => Promise<void> {
  const abandon = new AbortController();
  const done = serverVersionSkew(ctx, label, cliVersion, abandon.signal).then((warning) => {
    if (warning) process.once("exit", () => writeWarning(warning));
  });
  return async () => {
    await Promise.race([done, new Promise((r) => setTimeout(r, EXIT_GRACE_MS).unref())]);
    abandon.abort();
  };
}
