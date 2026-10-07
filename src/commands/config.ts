import { existsSync, readFileSync } from "node:fs";
import { execa } from "../lib/lazy-deps.js";
import chalk from "chalk";
import { ENV_KEY, envGet, getApiPortBase, hasLineBreak, updateEnvKey } from "../lib/env.js";
import { CLI_NAME, DEFAULT_DB_ISOLATION, ENV_FILE } from "../lib/constants.js";
import {
  isRef,
  keyringStatus,
  refBackend,
  sealSecret,
} from "../lib/secrets.js";
import { adminTokenKey, vaultKeyFile, vaultKeyName } from "../lib/stack-keys.js";
import { readSystems } from "../lib/systems.js";
import { promptSecret, readStdinSecret } from "../lib/agentos-admin.js";
import { ConfigError } from "../lib/agentos-errors.js";
import {
  die,
  success,
  info,
  maskValue,
  isSensitiveKey,
  bold,
  dim,
  cyan,
  section,
} from "../lib/ui.js";

/** Mask a secret for display; references render as their backend instead. */
function displaySecret(value: string | undefined): string {
  if (value && isRef(value)) {
    return chalk.dim(`[${refBackend(value)} ref]`) + " " + chalk.green("✓");
  }
  return maskValue(value);
}

export function cmdConfigShow(): void {
  if (!existsSync(ENV_FILE)) {
    die(`ixora is not installed. Run: ${CLI_NAME} stack install`);
  }

  console.log();
  console.log(`  ${chalk.bold("Configuration")}  ${ENV_FILE}`);
  console.log();

  // Model
  section("Model");
  // Each is shown only when .env sets it; the instance's default model lives
  // on the instance (`ixora models default`), and unset team and leader
  // models follow it.
  const agentModel = envGet("IXORA_AGENT_MODEL");
  const teamModel = envGet("IXORA_TEAM_MODEL");
  const leaderModel = envGet("IXORA_LEADER_MODEL");
  const anthKey = envGet("ANTHROPIC_API_KEY");
  const oaiKey = envGet("OPENAI_API_KEY");
  const googKey = envGet("GOOGLE_API_KEY");
  const ollamaHost = envGet("OLLAMA_HOST");

  const followsDefault = dim("(follows the default model: ixora models default)");
  if (agentModel)
    console.log(`  ${cyan("IXORA_AGENT_MODEL")}      ${agentModel}`);
  console.log(`  ${cyan("IXORA_TEAM_MODEL")}       ${teamModel || followsDefault}`);
  console.log(`  ${cyan("IXORA_LEADER_MODEL")}     ${leaderModel || followsDefault}`);
  if (anthKey)
    console.log(`  ${cyan("ANTHROPIC_API_KEY")}      ${displaySecret(anthKey)}`);
  if (oaiKey)
    console.log(`  ${cyan("OPENAI_API_KEY")}         ${displaySecret(oaiKey)}`);
  if (googKey)
    console.log(`  ${cyan("GOOGLE_API_KEY")}         ${displaySecret(googKey)}`);
  if (ollamaHost)
    console.log(`  ${cyan("OLLAMA_HOST")}            ${ollamaHost}`);
  console.log();

  // Instances — one entry per configured instance from ixora-systems.yaml
  section("Instances");
  const systems = readSystems();
  if (systems.length === 0) {
    console.log(
      `  ${dim(`(no instances configured — run \`${CLI_NAME} stack install\` or \`ixora instances add\`)`)}`,
    );
  } else {
    for (const sys of systems) {
      console.log(`  ${bold(sys.id)}  ${dim(sys.name)}`);
      if (sys.kind === "external") {
        const key = envGet(adminTokenKey(sys.id));
        console.log(`    ${cyan("kind")}      external`);
        console.log(`    ${cyan("url")}       ${sys.url}`);
        console.log(`    ${cyan("key")}       ${displaySecret(key)}`);
      } else if (sys.kind === "workspace") {
        const key = envGet(adminTokenKey(sys.id));
        console.log(`    ${cyan("kind")}      workspace`);
        console.log(`    ${cyan("workspace")} ${sys.workspace}`);
        if (key) console.log(`    ${cyan("key")}       ${displaySecret(key)}`);
      } else {
        const key = envGet(adminTokenKey(sys.id));
        console.log(`    ${cyan("kind")}      stack`);
        console.log(`    ${cyan("key")}       ${displaySecret(key)}  ${dim("(admin token)")}`);
        console.log(`    ${cyan("vault")}     ${vaultKeyFile(vaultKeyName(sys.id))}`);
      }
      console.log();
    }
  }

  // Deployment
  section("Deployment");
  const stackProfile = envGet("IXORA_PROFILE") || "full";
  const version = envGet("IXORA_VERSION") || "latest";
  const apiPort = getApiPortBase();
  const dbIsolationMode =
    envGet("IXORA_DB_ISOLATION").trim().toLowerCase() || DEFAULT_DB_ISOLATION;
  const dbIsolationNote =
    dbIsolationMode === "shared"
      ? `shared  ${dim("# all instances share the one `ai` database")}`
      : `per-system  ${dim("# each instance gets its own Postgres database")}`;

  console.log(
    `  ${cyan("IXORA_PROFILE")}        ${stackProfile}  ${dim("# stack shape (full|headless)")}`,
  );
  console.log(`  ${cyan("IXORA_VERSION")}        ${version}`);
  console.log(`  ${cyan("IXORA_API_PORT")}       ${apiPort}`);
  console.log(`  ${cyan("IXORA_DB_ISOLATION")}   ${dbIsolationNote}`);
  console.log();

  // Extra keys — filter out anything already surfaced above, plus the
  // per-instance SYSTEM_<ID>_AGENTOS_KEY rendered under "Instances".
  const knownKeys = new Set([
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GOOGLE_API_KEY",
    "OLLAMA_HOST",
    "IXORA_PROFILE",
    "IXORA_VERSION",
    "IXORA_PREVIOUS_VERSION",
    "IXORA_AGENT_MODEL",
    "IXORA_TEAM_MODEL",
    "IXORA_LEADER_MODEL",
    "IXORA_API_PORT",
    "IXORA_DB_ISOLATION",
  ]);

  const content = readFileSync(ENV_FILE, "utf-8");
  const extraLines = content.split("\n").filter((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return false;
    const key = trimmed.split("=")[0];
    if (knownKeys.has(key)) return false;
    if (/^SYSTEM_[A-Z0-9_]+_AGENTOS_KEY$/.test(key)) return false;
    return true;
  });

  if (extraLines.length > 0) {
    section("Other");
    for (const line of extraLines) {
      const [key, ...rest] = line.split("=");
      let val = rest.join("=").replace(/^['"]|['"]$/g, "");
      if (isSensitiveKey(key)) {
        console.log(`  ${cyan(key)}  ${displaySecret(val)}`);
      } else {
        console.log(`  ${cyan(key)}  ${val}`);
      }
    }
    console.log();
  }

  console.log(`  ${dim(`Edit with: ${CLI_NAME} stack config edit`)}`);
  console.log(`  ${dim(`Set a value: ${CLI_NAME} stack config set KEY VALUE`)}`);
  console.log(`  ${dim(`Manage packs: ${CLI_NAME} stack packs list / select`)}`);
  console.log();
}

/**
 * The value to set: the argument, else piped with --value-stdin, else typed at
 * a masked prompt, so a secret never needs to be on the command line.
 */
async function readValue(key: string, value: string | undefined, valueStdin?: boolean): Promise<string> {
  try {
    if (valueStdin) {
      if (value !== undefined) die("Pass the value or --value-stdin, not both.");
      return await readStdinSecret("--value-stdin");
    }
    if (value !== undefined) return value;
    if (!process.stdin.isTTY) {
      die(`No value for ${key}, and no terminal to prompt for it. Pipe it with --value-stdin.`);
    }
    return await promptSecret(`Value for ${key}`);
  } catch (err) {
    if (err instanceof ConfigError) die(err.message);
    throw err;
  }
}

/**
 * Refuse a key `.env` cannot hold, including a single `KEY=VALUE` argument
 * (the key and the value are separate arguments). Only the part before the
 * first `=` is ever echoed: what follows may be a secret.
 */
function checkKey(key: string): void {
  if (ENV_KEY.test(key)) return;
  const eq = key.indexOf("=");
  const name = eq === -1 ? key : key.slice(0, eq);
  if (eq !== -1 && ENV_KEY.test(name)) {
    die(
      `Pass the key and the value as separate arguments, not KEY=VALUE:\n` +
        `  ${CLI_NAME} stack config set ${name} <value>`,
    );
  }
  die(
    `Invalid key '${name}'. A key is letters, digits and underscores, and does not start with a digit.`,
  );
}

export async function cmdConfigSet(
  key: string,
  valueArg: string | undefined,
  opts: { secret?: boolean; valueStdin?: boolean } = {},
): Promise<void> {
  checkKey(key);

  if (!existsSync(ENV_FILE)) {
    die(`ixora is not installed. Run: ${CLI_NAME} stack install`);
  }

  // Explicit opt-in only — nothing is auto-routed to the keyring here.
  if (opts.secret) {
    const status = keyringStatus();
    if (!status.available) {
      die(
        `Keyring unavailable — cannot store ${key} as a secret. ${status.reason ?? ""}\n` +
          `  Store it in .env as plaintext (mode 0600) instead: ${CLI_NAME} stack config set ${key} (prompts for the value)`,
      );
    }
    const ref = sealSecret(key, await readValue(key, valueArg, opts.valueStdin));
    updateEnvKey(key, ref);
    success(`Set ${key} ${dim(`(value in OS keyring — .env holds ${ref})`)}`);
    console.log(`  Restart to apply: ${bold(`${CLI_NAME} stack restart`)}`);
    return;
  }

  const value = await readValue(key, valueArg, opts.valueStdin);
  if (hasLineBreak(value)) {
    die(
      `The value for ${key} contains a line break, and .env holds one line per key.\n` +
        `  Store it with --secret instead: ${CLI_NAME} stack config set ${key} --secret`,
    );
  }
  updateEnvKey(key, value);
  success(`Set ${key}`);
  console.log(`  Restart to apply: ${bold(`${CLI_NAME} stack restart`)}`);
}

export async function cmdConfigEdit(): Promise<void> {
  if (!existsSync(ENV_FILE)) {
    die(`ixora is not installed. Run: ${CLI_NAME} stack install`);
  }

  const editor = process.env["EDITOR"] ?? process.env["VISUAL"] ?? "";

  let editorCmd = editor;
  if (!editorCmd) {
    // Try common editors
    for (const candidate of ["vim", "vi", "nano"]) {
      try {
        await execa("which", [candidate]);
        editorCmd = candidate;
        break;
      } catch {
        continue;
      }
    }
  }

  if (!editorCmd) {
    die("No editor found. Set $EDITOR or install vim/nano.");
  }

  info(`Opening ${editorCmd}...`);
  await execa(editorCmd, [ENV_FILE], { stdio: "inherit" });

  console.log();
  success("Config saved");
  console.log(`  Restart to apply: ${bold(`${CLI_NAME} stack restart`)}`);
}


