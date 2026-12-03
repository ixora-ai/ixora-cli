import chalk from "chalk";
import { ConfigError } from "./agentos-errors.js";

// The CLI sends passwords, one-time codes, sign-in keys, JWTs, service-account
// tokens, IBM i passwords and provider keys to an instance. Every request that
// can carry one goes through `assertSecureTransport` first: https always, plain
// http only to this machine, anything else only when the user accepts the risk
// with --allow-insecure-http or IXORA_ALLOW_INSECURE_HTTP=1.

/** The variable `--allow-insecure-http` sets for the rest of the process. */
export const ALLOW_INSECURE_HTTP_ENV = "IXORA_ALLOW_INSECURE_HTTP";

/** localhost, *.localhost, 127.0.0.0/8, ::1, host.docker.internal. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "host.docker.internal" ||
    host === "::1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/** True when `url` is plain http to a host other than this machine. */
export function isInsecureRemoteUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "http:" && !isLoopbackHost(u.hostname);
  } catch {
    return false;
  }
}

const warned = new Set<string>();

function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  process.stderr.write(`${chalk.yellow("Warning:")} ${message}\n`);
}

/**
 * Throw a ConfigError unless credentials may be sent to `url`: https, or http
 * to a loopback host, or http anywhere once the user allowed it (then warn).
 * Warns when certificate checks are off for an https URL.
 */
export function assertSecureTransport(url: string): void {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new ConfigError(`Invalid URL: ${url}`);
  }
  if (u.protocol === "https:") {
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
      warnOnce(
        "NODE_TLS_REJECT_UNAUTHORIZED=0 turns off certificate checks: anyone on the path can read your credentials. For a private CA, unset it and set NODE_EXTRA_CA_CERTS=<ca.pem>.",
      );
    }
    return;
  }
  if (u.protocol !== "http:") {
    throw new ConfigError(`Unsupported URL scheme ${u.protocol} in ${url}: use https://.`);
  }
  if (isLoopbackHost(u.hostname)) return;
  if (process.env[ALLOW_INSECURE_HTTP_ENV] === "1") {
    warnOnce(`Sending credentials to ${u.host} over plain HTTP (--allow-insecure-http).`);
    return;
  }
  throw new ConfigError(
    `Refusing to send credentials to ${u.host} over plain HTTP: use an https:// URL. ` +
      `To accept the risk (a lab network), pass --allow-insecure-http or set ${ALLOW_INSECURE_HTTP_ENV}=1.`,
  );
}
