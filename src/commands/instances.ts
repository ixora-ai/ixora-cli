import { existsSync } from "node:fs";
import { basename } from "node:path";
import { confirm, input, password } from "../lib/lazy-deps.js";
import chalk from "chalk";
import type { Command } from "commander";
import {
  readSystems,
  systemCount,
  systemIdExists,
  addSystem,
  DEFAULT_WORKSPACE_PORT,
} from "../lib/systems.js";
import { discoverWorkspaceEndpoint } from "../lib/compose.js";
import { envGet, envGetResolved, updateEnvKey } from "../lib/env.js";
import { adminTokenKey, keyStorageText } from "../lib/stack-keys.js";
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
import { readUserProfile } from "../lib/profiles.js";
import { isFeatureEnabled } from "../lib/features.js";
import { cmdSystemRemove, packCount, urlForSystem } from "./system.js";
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
 * Register an external AgentOS endpoint in the systems registry. External
 * entries are AgentOS URLs ixora targets but does not lifecycle-manage
 * (a teammate's lab, a cloud endpoint, another locally-running AgentOS).
 * With `invite`, or at the "Sign in now?" prompt, it then signs in
 * (`ixora login`) and stores the sign-in key.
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
  info("Register an external AgentOS endpoint");
  console.log(
    `  ${dim("ixora targets this URL but does not lifecycle-manage it.")}`,
  );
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
    kind: "external",
    url: url.trim(),
    key: credential || undefined,
  });

  console.log();
  success(`Added instance ${cleanId} (external) → ${url.trim()}`);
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
        instanceKind: "external",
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
 * The unified AgentOS directory: every configured instance across all three
 * kinds (stack / external / workspace) with a live running indicator and the
 * resolved URL. This is the canonical cross-kind view; `ixora stack list`
 * shows only the local stacks.
 */
export async function cmdInstancesList(cmd?: Command): Promise<void> {
  const systems = readSystems();
  const defaultId = (
    envGet("IXORA_DEFAULT_INSTANCE") || envGet("IXORA_DEFAULT_SYSTEM")
  ).trim();

  // Probe each workspace once (live URL + running-state). Stays empty
  // when no workspace systems are registered. A null URL means "stopped".
  const templateUrls = new Map<string, string | null>();
  for (const sys of systems) {
    if (sys.kind !== "workspace") continue;
    const ep = existsSync(sys.workspace)
      ? await discoverWorkspaceEndpoint(
          sys.workspace,
          sys.port ?? DEFAULT_WORKSPACE_PORT,
        )
      : null;
    templateUrls.set(sys.id, ep?.baseUrl ?? null);
  }
  const users = new Map(systems.map((sys) => [sys.id, instanceUser(sys.id)]));

  // JSON output: a flat array of the directory (scriptable). A stopped
  // workspace has `url: null`. `--json id,url` projects fields.
  if (cmd && getOutputFormat(cmd) === "json") {
    const rows: Record<string, unknown>[] = systems.map((sys) => {
      if (sys.kind === "workspace") {
        return {
          id: sys.id,
          name: sys.name,
          kind: "workspace",
          url: templateUrls.get(sys.id) ?? null,
          workspace: sys.workspace,
          user: users.get(sys.id),
        };
      }
      if (sys.kind === "external") {
        return { id: sys.id, name: sys.name, kind: "external", url: sys.url, user: users.get(sys.id) };
      }
      return {
        id: sys.id,
        name: sys.name,
        kind: "stack",
        url: urlForSystem(sys, systems),
        packs: readUserProfile(sys.id)?.packs ?? "all",
        user: users.get(sys.id),
      };
    });
    const fields = getJsonFields(cmd);
    printJson(fields ? selectFields(rows, fields) : rows);
    return;
  }

  // Workspace commands are a gated feature; when it's off they're hidden
  // "enable it" stubs, so don't advertise them in the instances help.
  const workspaceEnabled = isFeatureEnabled("workspace");

  console.log();
  console.log(`  ${chalk.bold("AgentOS instances")}`);
  console.log();

  if (systems.length === 0) {
    console.log(`  ${dim("No AgentOS configured.")}`);
    const provision = workspaceEnabled
      ? `Provision a stack: ${bold(`${CLI_NAME} stack install`)}  |  New workspace: ${bold("ixora workspace create")}`
      : `Provision a stack: ${bold(`${CLI_NAME} stack install`)}`;
    console.log(`  ${dim(provision)}`);
    console.log(
      `  ${dim(`Register external: ${bold("ixora instances add")}`)}`,
    );
    console.log();
    return;
  }

  // The same fitted table as every list command: ids and URLs are never cut,
  // NOTE hides first on a narrow terminal, and -o wide shows everything.
  let hasStoppedTemplate = false;
  const rows = systems.map((sys) => {
    let url: string;
    let kind: string;
    let note: string;
    if (sys.kind === "workspace") {
      const live = templateUrls.get(sys.id) ?? null;
      if (live === null) hasStoppedTemplate = true;
      url = live ?? dim("(stopped)");
      kind = chalk.yellow("workspace");
      note = dim(basename(sys.workspace));
    } else {
      url = urlForSystem(sys, systems);
      kind = sys.kind === "external" ? chalk.magenta("external") : chalk.cyan("stack");
      const packProfile = sys.kind === "stack" ? readUserProfile(sys.id) : null;
      note =
        sys.kind === "external"
          ? dim("-")
          : dim(packProfile ? packCount(packProfile.packs.length) : "all packs");
    }
    const isDefault = defaultId.length > 0 && sys.id === defaultId;
    const user = identityCell(users.get(sys.id) ?? null);
    return { id: sys.id, url, kind, user, note, default: isDefault ? cyan("*") : "" };
  });
  await writeTable(
    rows,
    {
      columns: ["ID", "URL", "KIND", "USER", "NOTE", "DEFAULT"],
      keys: ["id", "url", "kind", "user", "note", "default"],
      hints: { id: { protected: true }, url: { protected: true }, note: { priority: 1 } },
    },
    cmd ? isWideOutput(cmd) : false,
  );

  console.log();

  // Mechanics, grouped by action — one command per line with an aligned
  // annotation column. Pad plain text before colorizing (same ANSI-width
  // caveat as the table columns above); the kind annotations reuse the KIND
  // column colors so each add-command maps back to the table.
  // The command column fits the longest command plus a two-space gap.
  const row = (label: string, command: string, note = "") =>
    console.log(`  ${dim(label.padEnd(9))}${dim(command.padEnd(33))}${note}`);
  row("Add", "ixora instances add", chalk.magenta("external"));
  row("", `${CLI_NAME} stack add`, chalk.cyan("stack"));
  if (workspaceEnabled) {
    row("", "ixora workspace create", chalk.yellow("workspace"));
  }
  row(
    "Use",
    "ixora --instance <id> <command>",
    dim("omit --instance to use the only one up (or the * default)"),
  );
  row("Remove", "ixora instances remove <id>");
  if (hasStoppedTemplate && workspaceEnabled) {
    row(
      "Note",
      "ixora workspace up",
      dim("starts a stopped workspace (run in its workspace)"),
    );
  }
  console.log();
}

function currentDefault(): string {
  return (envGet("IXORA_DEFAULT_INSTANCE") || envGet("IXORA_DEFAULT_SYSTEM")).trim();
}

/**
 * Choose one of the configured instances (local config, no instance needed);
 * `extra` choices follow them. No instances: a stack error naming what to add.
 */
export async function chooseInstance<T extends string | null = string>(
  message: string,
  extra: Array<PickChoice<T>> = [],
): Promise<string | T> {
  const current = currentDefault();
  const choices: Array<PickChoice<string | T>> = readSystems().map((sys) => ({
    name: `${sys.id}  ${dim(sys.kind)}${sys.id === current ? cyan("  (default)") : ""}`,
    value: sys.id,
  }));
  try {
    return await pickOne(message, choices.length > 0 ? [...choices, ...extra] : [], {
      empty: `No instances configured. Add one first: ixora instances add (or ${CLI_NAME} stack install)`,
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
  const systems = readSystems();
  const sys = systems.find((s) => s.id === id);
  if (!sys || sys.kind === "workspace") return;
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
  const url = urlForSystem(sys, systems);
  try {
    await postAuth(url, "/auth/logout", { bearer: credential });
    process.stderr.write(`Signed out of ${id}: sign-in key revoked.\n`);
  } catch (err) {
    const { message } = describeError(err, { url, instanceKind: sys.kind, instanceId: id });
    process.stderr.write(
      `Could not sign out of ${id}: ${message}\nThe instance is removed anyway; its sign-in key stays valid until it expires.\n`,
    );
  }
}

/**
 * Remove an instance of any kind. With no ID, a terminal chooses one and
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
  cmdSystemRemove(id);
}

/**
 * Show, set, or clear the configured default instance. With no ID in a
 * terminal, choose the instance (or clear the default); without one, show it.
 *
 * Used by the AgentOS resolver in the multi-instance case: when 2+ instances
 * are available and no `--instance` is provided, the default is selected if and
 * only if its name appears in the available set. The `--instance` flag always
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
      `  ${dim("With 2+ instances available, you must now pass --instance <name>.")}`,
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
        `  ${dim("Used when 2+ instances are available and --instance is omitted.")}`,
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
    `  ${dim("With 2+ instances available and no --instance flag, this instance will be used.")}`,
  );
}
