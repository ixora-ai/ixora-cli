import { hostname } from "node:os";
import { input, password } from "../lib/lazy-deps.js";
import { Command, InvalidArgumentError } from "commander";
import { execa } from "../lib/lazy-deps.js";
import {
  formatMinute,
  isPromptCancellation,
  readStdinSecret,
} from "../lib/agentos-admin.js";
import {
  AuthRequestError,
  dropCachedJwt,
  isSignInKey,
  postAuth,
  writeCachedJwt,
  type LoginResponse,
} from "../lib/agentos-auth.js";
import {
  getBaseUrl,
  getClient,
  getCredential,
  instanceLabel,
  urlContext,
} from "../lib/agentos-client.js";
import { getAgentOSContext } from "../lib/agentos-context.js";
import { ConfigError, handleError } from "../lib/agentos-errors.js";
import {
  getOutputFormat,
  outputDetail,
  printJson,
  reportMutation,
  writeSuccess,
  writeWarning,
} from "../lib/agentos-output.js";
import { CLI_NAME, DEFAULT_UI_PORT } from "../lib/constants.js";
import { envGet, envGetResolved } from "../lib/env.js";
import { isRef } from "../lib/secrets.js";
import {
  adminTokenKey,
  keyStorageText,
  removeInstanceKey,
  storeInstanceKey,
} from "../lib/stack-keys.js";
import { assertSecureTransport } from "../lib/transport.js";

// Signing in and out of an instance, and who you are on it: `ixora login`,
// `logout`, `whoami` and `ui`. A person signs in with a password or a
// one-time code (`ixc_…`) and gets a sign-in key (`ixp_…`), stored as the
// instance's SYSTEM_<ID>_AGENTOS_KEY; the client exchanges it for short-lived
// JWTs (lib/agentos-auth.ts). A service-account token (`agno_pat_…`) is used
// as is, through --key or the same .env key.

const PASSWORD_MIN = 12;
const PASSWORD_MAX = 1024;

type JsonObject = Record<string, unknown>;

/** `GET /auth/me`. */
interface Me {
  user_id: string;
  /** The person: for a service account, its owner. */
  name: string;
  kind: "user" | "service_account" | "scheduler";
  /** The person's role: for a service account, its owner's. */
  role: string | null;
  /** What the caller may do: the role's scopes, or a service account's own (its role within its owner's). */
  scopes: string[];
  service_account: {
    id: string;
    name: string;
    expires_at: string | number | null;
    /** null for an account minted before roles. */
    role: string | null;
  } | null;
  sign_in_key: {
    id: string;
    kind: string;
    label: string;
    prefix: string;
    expires_at: string | null;
  } | null;
  default_connection: string | null;
}

/** A configured instance to sign in to. */
export interface SignInTarget {
  baseUrl: string;
  instanceId: string;
}

export interface SignInOptions {
  /** A one-time code (`ixc_…`): invite, reset, or login link; `true` (a bare --invite) prompts for it, masked. */
  invite?: string | true;
  /** Read the code from stdin: its first line, with --password-stdin the password after it. */
  inviteStdin?: boolean;
  user?: string;
  passwordStdin?: boolean;
  /** Names the sign-in key; default: the hostname. */
  label?: string;
}

function parseLabel(value: string): string {
  if (value.length < 1 || value.length > 64) {
    throw new InvalidArgumentError("Use 1 to 64 characters.");
  }
  return value;
}

/** The credential stored for instance `id`, resolved; "" when none or unreadable. */
function storedCredential(id: string): string {
  try {
    return envGetResolved(adminTokenKey(id));
  } catch {
    return "";
  }
}

function requireTerminal(what: string): void {
  if (!process.stdin.isTTY) throw new ConfigError(what);
}

/** Choose and confirm a password. A mismatch starts over from the first
 * prompt: a typo in the first entry could never be confirmed. */
async function choosePassword(): Promise<string> {
  for (;;) {
    const chosen = await password(
      {
        message: `Choose a password (${PASSWORD_MIN}+ characters):`,
        mask: "*",
        validate: (value) =>
          value.length >= PASSWORD_MIN && value.length <= PASSWORD_MAX
            ? true
            : `Use ${PASSWORD_MIN} to ${PASSWORD_MAX} characters.`,
      },
      { output: process.stderr },
    );
    const confirmed = await password(
      { message: "Confirm password:", mask: "*" },
      { output: process.stderr },
    );
    if (confirmed === chosen) return chosen;
    process.stderr.write("The passwords do not match. Choose it again.\n");
  }
}

/**
 * The one-time code, never from argv unless given there: `--invite <code>`, a
 * masked prompt for a bare `--invite`, or the first line of stdin with
 * `--invite-stdin` (whose next line is the password with `--password-stdin`).
 * `piped` is a password read from stdin along the way.
 */
async function readCode(opts: SignInOptions): Promise<{ code?: string; piped?: string }> {
  if (opts.inviteStdin) {
    if (opts.invite !== undefined) throw new ConfigError("Pass --invite or --invite-stdin, not both.");
    const input = await readStdinSecret("--invite-stdin");
    const newline = input.indexOf("\n");
    if (!opts.passwordStdin) return { code: (newline < 0 ? input : input.slice(0, newline)).trim() };
    const piped = newline < 0 ? "" : input.slice(newline + 1).replace(/\r?\n$/, "");
    if (!piped) {
      throw new ConfigError("With --invite-stdin and --password-stdin, pipe the code, a newline, then the password.");
    }
    return { code: input.slice(0, newline).trim(), piped };
  }
  if (opts.invite === true) {
    requireTerminal("No terminal to prompt for the code. Pipe it with --invite-stdin.");
    const code = (await password({ message: "Code (ixc_…):", mask: "*" }, { output: process.stderr })).trim();
    if (!code) throw new ConfigError("No code given.");
    return { code, piped: opts.passwordStdin ? await readStdinSecret("--password-stdin") : undefined };
  }
  if (!opts.invite) return {};
  return { code: opts.invite, piped: opts.passwordStdin ? await readStdinSecret("--password-stdin") : undefined };
}

/**
 * Sign in to `target` and store the sign-in key as its SYSTEM_<ID>_AGENTOS_KEY,
 * with the JWT that came with it cached. With a code, the first request sends
 * no password: an invite or reset code answers `password_required` (and stays
 * unused), and the new password is chosen at a prompt.
 */
export async function signIn(target: SignInTarget, opts: SignInOptions): Promise<LoginResponse> {
  const client = { client: "cli", label: opts.label ?? (hostname().slice(0, 64) || "cli") };
  const login = (body: JsonObject) =>
    postAuth<LoginResponse>(target.baseUrl, "/auth/login", { body: { ...body, ...client } });

  let response: LoginResponse;
  const { code, piped } = await readCode(opts);
  if (code) {
    try {
      response = await login(piped ? { code, password: piped } : { code });
    } catch (err) {
      if (!(err instanceof AuthRequestError && err.errorId === "password_required")) throw err;
      const { name, role, purpose } = err.body as { name?: string; role?: string; purpose?: string };
      const intro = purpose === "reset" ? "Resetting the password of" : "Invited as";
      process.stderr.write(`${intro} ${name} (${role}) on ${target.instanceId}.\n`);
      requireTerminal(
        opts.inviteStdin
          ? "The code sets a new password. Pipe it after the code, on the next line, with --password-stdin."
          : "The code sets a new password. Pipe one with --password-stdin.",
      );
      response = await login({ code, password: await choosePassword() });
    }
  } else {
    let name = opts.user;
    if (!name) {
      requireTerminal("No terminal to prompt for the user. Pass --user <name>.");
      name = await input({ message: "User:" }, { output: process.stderr });
    }
    let secret: string;
    if (opts.passwordStdin) secret = await readStdinSecret("--password-stdin");
    else {
      requireTerminal("No terminal to prompt for the password. Pipe it with --password-stdin.");
      secret = await password({ message: "Password:", mask: "*" }, { output: process.stderr });
    }
    response = await login({ name, password: secret });
  }

  storeInstanceKey(target.instanceId, response.sign_in_key);
  writeCachedJwt(response.sign_in_key, response.access_token, response.expires_in);
  return response;
}

/** `Signed in to prod as devuser (member). Sign-in key SYSTEM_PROD_AGENTOS_KEY (expires 2026-12-22) stored in the OS keyring.` */
export function signedInMessage(target: SignInTarget, response: LoginResponse): string {
  const expires = formatMinute(response.sign_in_key_expires_at, "");
  const key = adminTokenKey(target.instanceId);
  const where = keyStorageText(isRef(envGet(key)));
  return `Signed in to ${target.instanceId} as ${response.user.name} (${response.user.role}). Sign-in key ${key} (${expires ? `expires ${expires.slice(0, 10)}` : "no expiry"}) stored ${where}.`;
}

/** What `login` reports with `-o json`: never the key or the JWT. */
function signInResult(target: SignInTarget, response: LoginResponse): JsonObject {
  return {
    instance: target.instanceId,
    user: response.user,
    sign_in_key_id: response.sign_in_key_id,
    sign_in_key_expires_at: response.sign_in_key_expires_at,
    env_key: adminTokenKey(target.instanceId),
  };
}

export const loginCommand = new Command("login")
  .description("Sign in to the instance with a password or a one-time code; stores a sign-in key")
  .option("--invite [code]", "Redeem a one-time invite or reset code (ixc_…); without a value, prompts for it masked")
  .option("--invite-stdin", "Read the code from stdin (with --password-stdin: the code, a newline, then the password)")
  .option("--user <name>", "User to sign in as (prompted in a terminal)")
  .option("--password-stdin", "Read the password from stdin")
  .option("--label <label>", "Name for this sign-in key (default: the hostname)", parseLabel)
  .action(async (_options, cmd: Command) => {
    try {
      const { baseUrl, instanceId } = getAgentOSContext();
      if (!instanceId) {
        throw new ConfigError(
          "login stores the sign-in key for a configured instance: pass -i <id> instead of --url. Register the instance with `ixora instances add`.",
        );
      }
      const opts = cmd.opts<SignInOptions>();
      const target = { baseUrl, instanceId };
      const response = await signIn(target, opts);
      reportMutation(cmd, signInResult(target, response), signedInMessage(target, response));
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, urlContext(cmd));
    }
  });

export const logoutCommand = new Command("logout")
  .description("Sign out: revoke the instance's sign-in key and remove it from the CLI (.env and the OS keyring)")
  .action(async (_options, cmd: Command) => {
    try {
      const label = instanceLabel(cmd);
      const credential = getCredential(cmd);
      if (!credential) throw new ConfigError(`Not signed in to ${label}.`);
      if (!isSignInKey(credential)) {
        throw new ConfigError(
          `The credential for ${label} is not a sign-in key (ixp_…), so there is nothing to sign out of. Revoke a service-account token with \`ixora sa revoke <name>\`.`,
        );
      }
      await postAuth(getBaseUrl(cmd), "/auth/logout", { bearer: credential });
      dropCachedJwt(credential);
      // The key came from .env unless --key, --key-stdin or IXORA_KEY named another.
      const { instanceId, kind } = getAgentOSContext();
      const fromEnv = instanceId !== undefined && credential === storedCredential(instanceId);
      if (fromEnv) removeInstanceKey(instanceId);
      // A stack's admin has no password; a restart generates a new bootstrap key.
      const recovery =
        fromEnv && kind === "stack" ? ` \`${CLI_NAME} stack restart\` issues a new admin sign-in key.` : "";
      reportMutation(
        cmd,
        { instance: label, action: "signed_out", env_key_removed: fromEnv },
        fromEnv
          ? `Signed out of ${label}: sign-in key revoked and removed.${recovery}`
          : `Signed out of ${label}: sign-in key revoked.`,
      );
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

function expiryText(value: unknown): string {
  const when = formatMinute(value, "");
  return when ? `expires ${when.slice(0, 10)}` : "never expires";
}

/** Up to five scopes inline; more as a count with the ends shown. */
function scopesText(scopes: string[]): string {
  if (scopes.length <= 5) return scopes.join(", ") || "(none)";
  return `${scopes.length} (${scopes.slice(0, 3).join(" ")} … ${scopes.slice(-2).join(" ")}; \`--json\` lists all)`;
}

function signedInWith(me: Me, credential: string | undefined): string {
  if (me.service_account) {
    // The prefix only: any part of the secret after it would be a clue.
    const prefix = credential?.startsWith("agno_pat_") ? "agno_pat_" : "";
    return `${prefix}… (${me.service_account.name}), ${expiryText(me.service_account.expires_at)}`;
  }
  const key = me.sign_in_key;
  if (!key) return "(no credential: the instance does not require sign-in)";
  const what =
    key.kind === "bootstrap"
      ? `bootstrap key (${key.prefix}…)`
      : `${key.kind} key ${key.prefix}… (${key.label})`;
  return `${what}, ${expiryText(key.expires_at)}`;
}

export const whoamiCommand = new Command("whoami")
  .description("Show who the CLI is signed in as: user or service account, role, scopes, default connection")
  .action(async (_options, cmd: Command) => {
    try {
      const me = await getClient(cmd).request<Me>("GET", "/auth/me");
      if (getOutputFormat(cmd) !== "table") {
        outputDetail(cmd, me as unknown as JsonObject, { labels: [], keys: [] });
        return;
      }
      const isServiceAccount = me.kind === "service_account";
      const defaultConnection = me.default_connection
        ? isServiceAccount
          ? `${me.default_connection} (${me.name}'s)`
          : me.default_connection
        : "(none: set one with `ixora connections default <name>`)";
      const roles: [string, string][] = isServiceAccount
        ? [
            ["Role", me.service_account?.role ?? "(none: minted before roles)"],
            ["Owner role", me.role ?? "-"],
          ]
        : [["Role", me.role ?? "-"]];
      const rows: [string, string][] = [
        ["User", me.user_id],
        ["Kind", isServiceAccount ? `service account (owner ${me.name})` : me.kind],
        ...roles,
        ["Scopes", scopesText(me.scopes)],
        ["Default connection", defaultConnection],
        ["Signed in with", signedInWith(me, getCredential(cmd))],
      ];
      outputDetail(cmd, Object.fromEntries(rows), {
        labels: rows.map(([label]) => label),
        keys: rows.map(([label]) => label),
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

/** Open `url` in the default browser; false when no opener ran. */
async function openBrowser(url: string): Promise<boolean> {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  try {
    await execa(command, args, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export const uiCommand = new Command("ui")
  .description("Open the web UI signed in as you (a single-use link, valid 60 s)")
  .option(
    "--ui-url <url>",
    `The UI's address (default for a stack instance: http://localhost:${DEFAULT_UI_PORT})`,
  )
  .option("--print-url", "Print the sign-in link, one-time code included, instead of opening a browser")
  .action(async (_options, cmd: Command) => {
    try {
      const uiUrl =
        (cmd.opts().uiUrl as string | undefined) ??
        (getAgentOSContext().kind === "stack" ? `http://localhost:${DEFAULT_UI_PORT}` : undefined);
      if (!uiUrl) {
        throw new ConfigError(
          "Pass --ui-url <url>: the CLI knows the UI address of a stack instance only.",
        );
      }
      // The link carries a one-time sign-in code: never to a page served over plain http.
      assertSecureTransport(uiUrl);
      const base = uiUrl.replace(/\/$/, "");
      let url = base;
      let shown = base;
      let expiresAt: string | null = null;
      try {
        const link = await getClient(cmd).request<{ code: string; expires_at: string }>(
          "POST",
          "/auth/login-links",
        );
        url = `${base}/login#code=${encodeURIComponent(link.code)}&endpoint=${encodeURIComponent(getBaseUrl(cmd))}`;
        shown = url.replace(encodeURIComponent(link.code), "ixc_…");
        expiresAt = link.expires_at;
      } catch (err) {
        // An instance without auth needs no sign-in: open the UI itself.
        if ((err as { errorId?: unknown }).errorId !== "auth_disabled") throw err;
      }
      const printUrl = cmd.opts().printUrl === true;
      const opened = !printUrl && (await openBrowser(url));
      const note = expiresAt ? "single use, expires in 60 s" : "the instance does not require sign-in";
      if (getOutputFormat(cmd) !== "table") {
        // The live code only when asked for: JSON output ends up in logs.
        printJson({ url: printUrl ? url : shown, expires_at: expiresAt, opened });
      } else if (printUrl) {
        process.stdout.write(`${url}\n`);
        writeSuccess(`Printed the sign-in link (${note})`);
      } else if (opened) {
        writeSuccess(`Opened ${shown} (${note})`);
      } else {
        process.stdout.write(`${url}\n`);
        writeWarning(`Could not open a browser. Open the URL above (${note}).`);
      }
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });
