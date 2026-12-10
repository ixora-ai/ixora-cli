import type { AgentOSClient } from "@ibm/agentos-sdk";
import { InvalidArgumentError } from "commander";
import { confirmPrompt, jsonBody } from "./agentos-admin.js";
import { ConfigError } from "./agentos-errors.js";

// The TLS trust step for an IBM i Mapepire daemon, shared by `connections add`
// and `agents apply` (a v3 manifest's `type: ibmi` sources): probe the
// certificate through the instance, show it, and get the user's trust.

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** `POST /connections/probe`: the daemon's certificate, fetched unverified. */
export interface CertificateInfo {
  fingerprint: string;
  subject: string;
  issuer: string;
  not_after: string;
  self_signed: boolean;
}

/** How the user accepts a certificate: a fingerprint they expect, or --yes. */
export interface CertificateConsent {
  trust?: string;
  yes?: boolean;
}

/** `sha256:AB:CD…`, `sha256:abcd…`, or bare hex → bare lowercase hex. */
export function fingerprintHex(value: string): string {
  return value.trim().toLowerCase().replace(/^sha256:/, "").replace(/:/g, "");
}

export function parseFingerprint(value: string): string {
  const hex = fingerprintHex(value);
  if (!SHA256_HEX.test(hex)) {
    throw new InvalidArgumentError(
      "Expected a SHA-256 certificate fingerprint (sha256:<64 hex digits>).",
    );
  }
  return hex;
}

export async function probeCertificate(
  client: AgentOSClient,
  host: string,
  port: number,
): Promise<CertificateInfo> {
  return client.request<CertificateInfo>(
    "POST",
    "/connections/probe",
    jsonBody({ host, port }),
  );
}

/**
 * Show the certificate and get the user's trust: `--trust` must match its
 * fingerprint, `--yes` accepts it with a warning naming the fingerprint (never
 * an expired one), otherwise ask. Throws when not trusted.
 * Without a terminal to ask on (`interactive` false: piped input, or stdin
 * already carrying the password) it throws naming the `--trust` value, after
 * the certificate is shown so the user can check it. `trustFlag` is how the
 * caller's command spells that flag in the messages.
 */
export async function trustCertificate(
  cert: CertificateInfo,
  host: string,
  port: number,
  consent: CertificateConsent,
  interactive: boolean,
  trustFlag = "--trust ",
): Promise<void> {
  const isExpired = Date.parse(cert.not_after) < Date.now();
  const expired = isExpired ? " (expired)" : "";
  process.stderr.write(
    [
      `Certificate presented by ${host}:${port}`,
      `  Subject      ${cert.subject}`,
      `  Issuer       ${cert.issuer}${cert.self_signed ? " (self-signed)" : ""}`,
      `  Expires      ${cert.not_after}${expired}`,
      `  Fingerprint  ${cert.fingerprint}`,
      "",
    ].join("\n"),
  );
  if (consent.trust !== undefined) {
    if (consent.trust !== fingerprintHex(cert.fingerprint)) {
      throw new ConfigError(
        `The certificate's fingerprint is ${cert.fingerprint}, not the one passed with --trust. Nothing was stored.`,
      );
    }
    return;
  }
  if (consent.yes) {
    // --yes pins whatever was presented: say what, and how to pin only the expected one.
    if (isExpired) {
      throw new ConfigError(
        `The certificate expired on ${cert.not_after}: --yes does not trust an expired certificate. If it is the one you expect, pass ${trustFlag}${cert.fingerprint}. Nothing was stored.`,
      );
    }
    process.stderr.write(
      `Warning: --yes pins ${cert.fingerprint} without checking it. To pin only the certificate you expect, pass ${trustFlag}${cert.fingerprint} instead.\n`,
    );
    return;
  }
  if (!interactive) {
    throw new ConfigError(
      `Cannot confirm the certificate without a terminal. If it is the one you expect, pass ${trustFlag}${cert.fingerprint}. Nothing was stored.`,
    );
  }
  if (!(await confirmPrompt(`Trust this certificate for ${host}?`))) {
    throw new ConfigError("Certificate not trusted. Nothing was stored.");
  }
}
