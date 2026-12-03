import { confirm, input, password } from "../lib/lazy-deps.js";
import chalk from "chalk";
import type { Command } from "commander";
import {
  readSystems,
  systemCount,
  systemIdExists,
  invalidSystemIds,
  addSystem,
  removeSystem,
  instanceLocation,
  legacyEntriesMessage,
} from "../lib/systems.js";
import { envGet, envGetResolved, updateEnvKey } from "../lib/env.js";
import { adminTokenKey, keyStorageText } from "../lib/instance-keys.js";
import { isRef } from "../lib/secrets.js";
import { identityCell, signedInAs, type SignedInAs } from "../lib/identity.js";
import {
  getOutputFormat,
  getJsonFields,
  selectFields,
  printJson,
  isWideOutput,
  writeTable,
} from "../lib/agentos-output.js";
import { info, success, die, error, bold, dim, cyan, warn } from "../lib/ui.js";
import { signIn, signedInMessage } from "../agentos/access.js";
import { isPromptCancellation, readStdinSecret } from "../lib/agentos-admin.js";
import { ConfigError, describeError } from "../lib/agentos-errors.js";
import {
  canPick,
  confirmAction,
  needArgument,
  pickOne,
  type PickChoice,
} from "../lib/agentos-pick.js";
import { CLI_NAME } from "../lib/constants.js";
import { isInsecureRemoteUrl } from "../lib/transport.js";
import { dropCachedJwt, isSignInKey, postAuth } from "../lib/agentos-auth.js";

export interface AgentosAddOptions {
  /** Pre-fill the system ID. */
  id?: string;
  /** Pre-fill the display name. */
  name?: string;
  /** Pre-fill the AgentOS URL. */
  url?: string;
  /** A credential to store: a service-account token or a sign-in key; `true` (a bare flag) prompts for it, masked. */
  key?: string | true;
  /** Read the credential to store from stdin. */
  keyStdin?: boolean;
  /** A one-time code (`ixc_…`) to sign in with once the instance is added; `true` prompts for it, masked. */
  invite?: string | true;
  /** Read the code from stdin (see `SignInOptions.inviteStdin`). */
  inviteStdin?: boolean;
  /** Read the new password for `invite` from stdin. */
  passwordStdin?: boolean;
}

/**
 * Add an AgentOS instance by URL to the instance list. The CLI never starts
 * or stops it; it is labeled local or remote from its URL. With `invite`, or
 * at the "Sign in now?" prompt, it then signs in (`ixora login`) and stores
 * the sign-in key.
 */
export async function cmdInstancesAdd(
  opts: AgentosAddOptions = {},
): Promise<void> {
  const storesKey = opts.key !== undefined || Boolean(opts.keyStdin);
  const hasInvite = opts.invite !== undefined || Boolean(opts.inviteStdin);
  if (storesKey && hasInvite) {
    die("Pass --agentos-key or --invite, not both.");
  }
  if (opts.key !== undefined && opts.keyStdin) {
    die("Pass --agentos-key or --agentos-key-stdin, not both.");
  }
  if (opts.passwordStdin && !hasInvite) {
    die(
      "--password-stdin sets the new password for --invite. To sign in with an existing password, add the instance, then run `ixora login -i <id> --user <name> --password-stdin`.",
    );
  }
  info("Add an AgentOS instance");
  console.log(`  ${dim("Labeled local or remote from its URL; the CLI never starts or stops it.")}`);
  console.log();

  // Prompts need an interactive stdin. In a non-TTY context (CI, scripts,
  // piped input) an omitted prompt can't be answered, so fail fast with an
  // actionable error for the required fields and default the optional key to
  // blank — never hang on a prompt against a closed stdin (see #68).
  const interactive = Boolean(process.stdin.isTTY);

  const id =
    opts.id ??
    (interactive
      ? await input({
          message: "Instance ID (used as `ixora --instance <id>`)",
          validate: (value) => {
            const cleaned = value.toLowerCase().replace(/[^a-z0-9-]/g, "");
            if (!cleaned)
              return "Instance ID must contain alphanumeric characters";
            if (systemIdExists(cleaned))
              return `Instance '${cleaned}' already exists`;
            if (invalidSystemIds().includes(cleaned))
              return `Instance '${cleaned}' is a 0.x entry: remove it first with \`${CLI_NAME} instances remove ${cleaned}\``;
            return true;
          },
          transformer: (value) =>
            value.toLowerCase().replace(/[^a-z0-9-]/g, ""),
        })
      : die(
          "--id is required when stdin is not a TTY. Pass --id, --name, and --agentos-url to register non-interactively.",
        ));

  const cleanId = id.toLowerCase().replace(/[^a-z0-9-]/g, "");
  // The inquirer `validate` above only runs on the prompt path; a bad `--id`
  // flag must be rejected here too (else we'd write a corrupt/duplicate entry
  // and falsely report success).
  if (!cleanId) {
    die("Instance ID must contain alphanumeric characters");
  }
  if (invalidSystemIds().includes(cleanId)) {
    die(
      `Instance '${cleanId}' is a 0.x entry this CLI cannot use. Remove it first with \`${CLI_NAME} instances remove ${cleanId}\`, then add the instance again.`,
    );
  }
  if (systemIdExists(cleanId)) {
    die(
      hasInvite
        ? `Instance '${cleanId}' already exists. To finish signing in with the code: ixora login -i ${cleanId} --invite`
        : `Instance '${cleanId}' already exists. Run \`ixora instances list\` to see configured instances.`,
    );
  }

  const name =
    opts.name ??
    (interactive
      ? await input({
          message: "Display name",
          default: cleanId,
        })
      : cleanId);

  const url =
    opts.url ??
    (interactive
      ? await input({
          message: "AgentOS URL (e.g. https://ixora.example.com)",
          validate: validateUrl,
        })
      : die(
          "--agentos-url is required when stdin is not a TTY. Pass --id, --name, and --agentos-url to register non-interactively.",
        ));

  if (!validateUrlStrict(url)) {
    die(`Invalid URL: ${url}`);
  }
  if (isInsecureRemoteUrl(url.trim())) {
    warn(
      `${url.trim()} is plain HTTP to another host: passwords, codes and keys would cross the network readable. ` +
        `The CLI refuses to send them there unless you pass --allow-insecure-http (or set IXORA_ALLOW_INSECURE_HTTP=1). Use an https:// URL.`,
    );
  }

  // The credential never needs argv: stdin, or a masked prompt for a bare flag.
  let credential = typeof opts.key === "string" ? opts.key.trim() : undefined;
  try {
    if (opts.keyStdin) credential = (await readStdinSecret("--agentos-key-stdin")).trim();
    else if (opts.key === true) {
      if (!interactive) die("No terminal to prompt for the credential. Pipe it with --agentos-key-stdin.");
      credential = (await password({ message: "Credential (agno_pat_… or ixp_…)", mask: "*" })).trim();
    }
  } catch (err) {
    if (err instanceof ConfigError) die(err.message);
    throw err;
  }

  addSystem({
    id: cleanId,
    name,
    url: url.trim(),
    key: credential || undefined,
  });

  console.log();
  success(`Added instance ${cleanId} (${instanceLocation(url.trim())}) → ${url.trim()}`);
  if (credential) {
    const key = adminTokenKey(cleanId);
    console.log(`  Credential ${key} stored ${keyStorageText(isRef(envGet(key)))}`);
  }

  const signInNow =
    hasInvite ||
    (interactive && !credential && (await confirm({ message: "Sign in now?", default: true })));
  if (signInNow) {
    const invite = hasInvite
      ? opts.invite
      : (await password({ message: "Invite code (blank to sign in with a password):", mask: "*" })).trim() ||
        undefined;
    const target = { baseUrl: url.trim(), instanceId: cleanId };
    // The instance stays added when sign-in stops, so say how to finish it:
    // an unredeemed code still works with `login --invite`.
    const finish = `ixora login -i ${cleanId}${invite || opts.inviteStdin ? " --invite" : ""}`;
    try {
      success(
        signedInMessage(
          target,
          await signIn(target, { invite, inviteStdin: opts.inviteStdin, passwordStdin: opts.passwordStdin }),
        ),
      );
    } catch (err) {
      if (isPromptCancellation(err)) {
        process.stderr.write(`\nThe instance is added but not signed in. Finish with: ${finish}\n`);
        throw err;
      }
      const described = describeError(err, {
        url: target.baseUrl,
        instanceId: cleanId,
      });
      error(`${described.message}\n  The instance is added. Sign in with: ${finish}`);
      process.exit(described.exitCode);
    }
  }

  console.log(
    `  ${dim(`Target it with: ${bold(`ixora --instance ${cleanId} agents list`)}`)}`,
  );
  console.log(`  Instances: ${systemCount()}`);
  console.log();
}

/**
 * Who the CLI is signed in as on instance `id`, from its SYSTEM_<ID>_AGENTOS_KEY.
 * A secret reference that does not resolve is still a credential: signed in,
 * as someone unknown.
 */
function instanceUser(id: string): SignedInAs | null {
  try {
    return signedInAs(envGetResolved(adminTokenKey(id)));
  } catch {
    return { name: null, role: null, kind: null };
  }
}

function validateUrl(value: string): true | string {
  return validateUrlStrict(value)
    ? true
    : "URL must start with http:// or https:// and have a host";
}

function validateUrlStrict(value: string): boolean {
  const v = value.trim();
  if (!v) return false;
  try {
    const u = new URL(v);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * The AgentOS directory: every configured instance with its URL, whether it
 * runs on this machine (local) or elsewhere (remote), and who you are on it.
 */
export async function cmdInstancesList(cmd?: Command): Promise<void> {
  const systems = readSystems();
  const defaultId = (
    envGet("IXORA_DEFAULT_INSTANCE") || envGet("IXORA_DEFAULT_SYSTEM")
  ).trim();
  const users = new Map(systems.map((sys) => [sys.id, instanceUser(sys.id)]));
  // 0.x `kind: stack` / `kind: workspace` entries have no URL: name them so
  // they don't silently disappear.
  const legacy = legacyEntriesMessage();

  // JSON output: a flat array of the directory (scriptable). `--json id,url`
  // projects fields. A note about 0.x entries goes to stderr.
  if (cmd && getOutputFormat(cmd) === "json") {
    if (legacy) process.stderr.write(`Warning: ${legacy}\n`);
    const rows: Record<string, unknown>[] = systems.map((sys) => ({
      id: sys.id,
      name: sys.name,
      location: instanceLocation(sys.url),
      url: sys.url,
      user: users.get(sys.id),
    }));
    const fields = getJsonFields(cmd);
    printJson(fields ? selectFields(rows, fields) : rows);
    return;
  }

  console.log();
  console.log(`  ${chalk.bold("AgentOS instances")}`);
  console.log();

  if (legacy) {
    warn(legacy);
    console.log();
  }

  if (systems.length === 0) {
    console.log(`  ${dim("No AgentOS configured.")}`);
    console.log(`  ${dim(`Register one: ${bold(`${CLI_NAME} instances add`)}`)}`);
    console.log();
    return;
  }

  // The same fitted table as every list command: ids and URLs are never cut,
  // and -o wide shows everything.
  const rows = systems.map((sys) => {
    const location = instanceLocation(sys.url);
    const isDefault = defaultId.length > 0 && sys.id === defaultId;
    return {
      id: sys.id,
      url: sys.url,
      location: location === "local" ? chalk.cyan(location) : chalk.magenta(location),
      user: identityCell(users.get(sys.id) ?? null),
      default: isDefault ? cyan("*") : "",
    };
  });
  await writeTable(
    rows,
    {
      columns: ["ID", "URL", "LOCATION", "USER", "DEFAULT"],
      keys: ["id", "url", "location", "user", "default"],
      hints: { id: { protected: true }, url: { protected: true } },
    },
    cmd ? isWideOutput(cmd) : false,
  );

  console.log();

  // Mechanics, one command per line with an aligned annotation column: the
  // command column fits the longest command plus a two-space gap.
  const hints: Array<[string, string, string]> = [
    ["Add", `${CLI_NAME} instances add`, ""],
    ["Use", `${CLI_NAME} --instance <id> <command>`, dim("omit --instance to use the only one (or the * default)")],
    ["Remove", `${CLI_NAME} instances remove <id>`, ""],
  ];
  const width = Math.max(...hints.map(([, command]) => command.length)) + 2;
  for (const [label, command, note] of hints) {
    console.log(`  ${dim(label.padEnd(9))}${dim(note ? command.padEnd(width) : command)}${note}`);
  }
  console.log();
}

function currentDefault(): string {
  return (envGet("IXORA_DEFAULT_INSTANCE") || envGet("IXORA_DEFAULT_SYSTEM")).trim();
}

/**
 * Choose one of the configured instances (local config, no instance needed);
 * `extra` choices follow them. No instances: an error naming what to add.
 */
export async function chooseInstance<T extends string | null = string>(
  message: string,
  extra: Array<PickChoice<T>> = [],
): Promise<string | T> {
  const current = currentDefault();
  const choices: Array<PickChoice<string | T>> = readSystems().map((sys) => ({
    name: `${sys.id}  ${dim(instanceLocation(sys.url))}${sys.id === current ? cyan("  (default)") : ""}`,
    value: sys.id,
  }));
  try {
    return await pickOne(message, choices.length > 0 ? [...choices, ...extra] : [], {
      empty: [`No instances configured. Add one first: ${CLI_NAME} instances add`, legacyEntriesMessage()]
        .filter(Boolean)
        .join("\n"),
    });
  } catch (err) {
    if (err instanceof ConfigError) die(err.message);
    throw err;
  }
}

/**
 * Before instance `id` loses its credential: drop the sign-in key's cached
 * JWT, and offer to revoke the key on the server. A terminal asks; without
 * one, a note says the key stays valid until it expires.
 */
async function forgetSignIn(id: string, cmd: Command): Promise<void> {
  let credential: string;
  try {
    credential = envGetResolved(adminTokenKey(id));
  } catch {
    return;
  }
  if (!isSignInKey(credential)) return;
  dropCachedJwt(credential);
  const sys = readSystems().find((s) => s.id === id);
  if (!sys) return;
  if (!canPick(cmd)) {
    process.stderr.write(
      `The sign-in key for ${id} stays valid until it expires. To revoke it, run \`ixora logout -i ${id}\` before removing the instance.\n`,
    );
    return;
  }
  const revoke = await confirm(
    { message: `Sign out of ${id} too (revokes its sign-in key on the server)?`, default: true },
    { output: process.stderr },
  );
  if (!revoke) return;
  const url = sys.url;
  try {
    await postAuth(url, "/auth/logout", { bearer: credential });
    process.stderr.write(`Signed out of ${id}: sign-in key revoked.\n`);
  } catch (err) {
    const { message } = describeError(err, { url, instanceId: id });
    process.stderr.write(
      `Could not sign out of ${id}: ${message}\nThe instance is removed anyway; its sign-in key stays valid until it expires.\n`,
    );
  }
}

/**
 * Remove an instance. With no ID, a terminal chooses one and
 * confirms; otherwise the ID is required. A sign-in key is signed out of
 * first (`forgetSignIn`).
 */
export async function cmdInstancesRemove(id: string | undefined, cmd: Command): Promise<void> {
  if (!id) {
    if (!canPick(cmd)) die(needArgument("an instance ID", "ixora instances list").message);
    const picked = await chooseInstance("Instance to remove");
    if (!(await confirmAction(`Remove instance '${picked}'?`))) {
      process.stderr.write("Nothing changed.\n");
      return;
    }
    id = picked;
  }
  if (systemIdExists(id)) await forgetSignIn(id, cmd);
  try {
    removeSystem(id);
  } catch (err) {
    die((err as Error).message);
  }
  success(`Removed instance '${id}'`);
  console.log(`  Instances: ${systemCount()}`);
}

/**
 * Show, set, or clear the configured default instance. With no ID in a
 * terminal, choose the instance (or clear the default); without one, show it.
 *
 * Used by the AgentOS resolver in the multi-instance case: when 2+ instances
 * are configured and no `--instance` is provided, the default is selected. The `--instance` flag always
 * wins. Written as IXORA_DEFAULT_INSTANCE; the legacy IXORA_DEFAULT_SYSTEM is
 * still read as a fallback (and cleared here so it can't shadow the new value).
 */
export async function cmdInstancesDefault(
  id: string | undefined,
  opts: { clear?: boolean } = {},
  cmd?: Command,
): Promise<void> {
  let clear = Boolean(opts.clear);
  if (clear && id) die("Cannot specify both an ID and --clear");
  if (!clear && !id && cmd && canPick(cmd)) {
    const current = currentDefault();
    const picked = await chooseInstance<null>(
      current ? `Default instance (now ${current})` : "Default instance",
      current ? [{ name: "Clear the default", value: null }] : [],
    );
    if (picked === current) {
      process.stderr.write(`${current} is already the default instance.\n`);
      return;
    }
    if (picked === null) clear = true;
    else id = picked;
  }

  if (clear) {
    updateEnvKey("IXORA_DEFAULT_INSTANCE", "");
    updateEnvKey("IXORA_DEFAULT_SYSTEM", "");
    success("Default instance cleared");
    console.log(
      `  ${dim("With 2+ instances configured, you must now pass --instance <name>.")}`,
    );
    return;
  }

  if (!id) {
    const current = currentDefault();
    console.log();
    if (current.length === 0) {
      console.log(`  ${dim("No default instance set.")}`);
      console.log(`  Set with: ${bold("ixora instances default <id>")}`);
    } else if (!systemIdExists(current)) {
      warn(
        `Default instance '${current}' is set but not in ixora-systems.yaml. Re-set or clear it.`,
      );
    } else {
      console.log(`  Default instance: ${bold(current)}`);
      console.log(
        `  ${dim("Used when 2+ instances are configured and --instance is omitted.")}`,
      );
    }
    console.log();
    return;
  }

  if (!systemIdExists(id)) {
    const known = readSystems()
      .map((s) => s.id)
      .join(", ");
    die(`Instance '${id}' not found. Configured: ${known}`);
  }

  updateEnvKey("IXORA_DEFAULT_INSTANCE", id);
  updateEnvKey("IXORA_DEFAULT_SYSTEM", "");
  success(`Default instance set to '${id}'`);
  console.log(
    `  ${dim("With 2+ instances configured and no --instance flag, this instance will be used.")}`,
  );
}
