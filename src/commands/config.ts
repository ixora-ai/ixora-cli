import { existsSync, readFileSync } from "node:fs";
import { execa } from "execa";
import chalk from "chalk";
import { envGet, getApiPortBase, updateEnvKey } from "../lib/env.js";
import { DEFAULT_DB_ISOLATION, ENV_FILE } from "../lib/constants.js";
import {
  isRef,
  keyringStatus,
  refBackend,
  sealSecret,
} from "../lib/secrets.js";
import { readSystems } from "../lib/systems.js";
import { effectiveAccess } from "./connection.js";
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
    die("ixora is not installed. Run: ixora stack install");
  }

  console.log();
  console.log(`  ${chalk.bold("Configuration")}  ${ENV_FILE}`);
  console.log();

  // Model
  section("Model");
  const agentModel =
    envGet("IXORA_AGENT_MODEL") || "anthropic:claude-sonnet-4-6";
  // Team-member and team-leader models inherit the base unless set explicitly.
  const teamModel = envGet("IXORA_TEAM_MODEL");
  const leaderModel = envGet("IXORA_LEADER_MODEL");
  const providerKind = envGet("IXORA_MODEL_PROVIDER");
  const anthKey = envGet("ANTHROPIC_API_KEY");
  const oaiKey = envGet("OPENAI_API_KEY");
  const googKey = envGet("GOOGLE_API_KEY");
  const ollamaHost = envGet("OLLAMA_HOST");
  const openaiBaseUrl = envGet("IXORA_OPENAI_BASE_URL");

  console.log(`  ${cyan("IXORA_AGENT_MODEL")}      ${agentModel}`);
  console.log(
    `  ${cyan("IXORA_TEAM_MODEL")}       ${teamModel || dim("(inherits IXORA_AGENT_MODEL)")}`,
  );
  console.log(
    `  ${cyan("IXORA_LEADER_MODEL")}     ${leaderModel || dim("(inherits IXORA_AGENT_MODEL)")}`,
  );
  if (providerKind)
    console.log(`  ${cyan("IXORA_MODEL_PROVIDER")}   ${providerKind}`);
  if (openaiBaseUrl)
    console.log(`  ${cyan("IXORA_OPENAI_BASE_URL")}  ${openaiBaseUrl}`);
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
      `  ${dim("(no instances configured — run `ixora stack install` or `ixora instances add`)")}`,
    );
  } else {
    for (const sys of systems) {
      console.log(`  ${bold(sys.id)}  ${dim(sys.name)}`);
      if (sys.kind === "external") {
        const idUpper = sys.id.toUpperCase().replace(/-/g, "_");
        const key = envGet(`SYSTEM_${idUpper}_AGENTOS_KEY`);
        console.log(`    ${cyan("kind")}      external`);
        console.log(`    ${cyan("url")}       ${sys.url}`);
        console.log(`    ${cyan("key")}       ${displaySecret(key)}`);
      } else if (sys.kind === "workspace") {
        const idUpper = sys.id.toUpperCase().replace(/-/g, "_");
        const key = envGet(`SYSTEM_${idUpper}_AGENTOS_KEY`);
        console.log(`    ${cyan("kind")}      workspace`);
        console.log(`    ${cyan("workspace")} ${sys.workspace}`);
        if (key) console.log(`    ${cyan("key")}       ${displaySecret(key)}`);
      } else {
        const idUpper = sys.id.toUpperCase().replace(/-/g, "_");
        const host = envGet(`SYSTEM_${idUpper}_HOST`);
        const user = envGet(`SYSTEM_${idUpper}_USER`);
        const pass = envGet(`SYSTEM_${idUpper}_PASS`);
        const port = envGet(`SYSTEM_${idUpper}_PORT`) || "8076";
        console.log(`    ${cyan("kind")}      stack`);
        console.log(`    ${cyan("host")}      ${host || dim("(not set)")}`);
        console.log(`    ${cyan("user")}      ${user || dim("(not set)")}`);
        console.log(`    ${cyan("password")}  ${displaySecret(pass)}`);
        console.log(`    ${cyan("port")}      ${port}`);
        const { access } = effectiveAccess(sys.id);
        const rw =
          access === "all" ? dim("(read/write)") : dim("(read-only)");
        console.log(`    ${cyan("access")}    ${access}  ${rw}`);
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
  // per-system SYSTEM_<ID>_* credentials which are rendered under "IBM i
  // Systems". DB2i_*/DB2_PORT are intentionally NOT in this set so any
  // stale lines from a pre-migration install surface under "Other" as a
  // one-time signal they're dead weight.
  const knownKeys = new Set([
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GOOGLE_API_KEY",
    "OLLAMA_HOST",
    "IXORA_OPENAI_BASE_URL",
    "IXORA_MODEL_PROVIDER",
    "IXORA_PROFILE",
    "IXORA_VERSION",
    "IXORA_PREVIOUS_VERSION",
    "IXORA_AGENT_MODEL",
    "IXORA_TEAM_MODEL",
    "IXORA_API_PORT",
    "IXORA_DB_ISOLATION",
  ]);

  const content = readFileSync(ENV_FILE, "utf-8");
  const extraLines = content.split("\n").filter((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return false;
    const key = trimmed.split("=")[0];
    if (knownKeys.has(key)) return false;
    // Per-instance credentials are displayed under "Instances" above.
    if (/^SYSTEM_[A-Z0-9_]+_(HOST|USER|PASS|PORT|JDBC_OPTIONS)$/.test(key))
      return false;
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

  console.log(`  ${dim("Edit with: ixora stack config edit")}`);
  console.log(`  ${dim("Set a value: ixora stack config set KEY VALUE")}`);
  console.log(`  ${dim("Manage packs: ixora stack packs list / select")}`);
  console.log();
}

export function cmdConfigSet(
  key: string,
  value: string,
  opts: { secret?: boolean } = {},
): void {
  if (!existsSync(ENV_FILE)) {
    die("ixora is not installed. Run: ixora stack install");
  }

  // Explicit opt-in only — nothing is auto-routed to the keyring here.
  // (IBM i credentials are sealed automatically by `stack add`/`install`.)
  if (opts.secret) {
    const status = keyringStatus();
    if (!status.available) {
      die(
        `Keyring unavailable — cannot store ${key} as a secret. ${status.reason ?? ""}\n` +
          `  Store as plaintext instead: ixora stack config set ${key} '<value>'`,
      );
    }
    const ref = sealSecret(key, value);
    updateEnvKey(key, ref);
    success(`Set ${key} ${dim(`(value in OS keyring — .env holds ${ref})`)}`);
    console.log(`  Restart to apply: ${bold("ixora stack restart")}`);
    return;
  }

  updateEnvKey(key, value);
  success(`Set ${key}`);
  console.log(`  Restart to apply: ${bold("ixora stack restart")}`);
}

export async function cmdConfigEdit(): Promise<void> {
  if (!existsSync(ENV_FILE)) {
    die("ixora is not installed. Run: ixora stack install");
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
  console.log(`  Restart to apply: ${bold("ixora stack restart")}`);
}


