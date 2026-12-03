import chalk from "chalk";
import { cachedIdentity, isSignInKey } from "./agentos-auth.js";

// Who the CLI is signed in as on an instance, from its credential alone: a
// sign-in key names its user and role through the JWT the CLI last cached for
// it (no network call), a service-account token is opaque. Shown in the USER
// column of `ixora instances` and in the line runtime commands print under their output.

/** `user` in `ixora instances -o json`; null when the instance has no credential. */
export interface SignedInAs {
  /** The user name; null when no token is cached yet, or for a token. */
  name: string | null;
  role: string | null;
  /** null for a credential that is neither a sign-in key nor a service-account token. */
  kind: "user" | "service_account" | null;
}

export function signedInAs(credential: string | undefined): SignedInAs | null {
  if (!credential) return null;
  if (credential.startsWith("agno_pat_")) {
    return { name: null, role: null, kind: "service_account" };
  }
  if (!isSignInKey(credential)) return { name: null, role: null, kind: null };
  const user = cachedIdentity(credential);
  return { name: user?.name ?? null, role: user?.role ?? null, kind: "user" };
}

/** The role word: admin in bold yellow, member plain. */
function roleText(role: string): string {
  return role === "admin" ? chalk.yellow.bold(role) : role;
}

/** The USER cell: `devuser · member`, `sa token`, `signed in`, or `not signed in`. */
export function identityCell(who: SignedInAs | null): string {
  if (!who) return chalk.dim("not signed in");
  if (who.kind === "service_account") return "sa token";
  if (who.name && who.role) return `${who.name} · ${roleText(who.role)}`;
  return chalk.dim("signed in");
}

/** The line runtime commands print under their output: `prod · devuser · member`. */
export function identityLine(instance: string, who: SignedInAs | null): string {
  if (who?.name && who.role) {
    return `${chalk.dim(`${instance} · ${who.name} ·`)} ${roleText(who.role)}`;
  }
  const what = !who
    ? "not signed in"
    : who.kind === "service_account"
      ? "service account token"
      : "signed in";
  return chalk.dim(`${instance} · ${what}`);
}
