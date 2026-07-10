import { existsSync } from "node:fs";
import chalk from "chalk";
import { confirm } from "@inquirer/prompts";
import { ENV_FILE } from "../lib/constants.js";
import { readEnvEntries, updateEnvKey } from "../lib/env.js";
import {
  isRef,
  keyringStatus,
  refBackend,
  sealSecret,
} from "../lib/secrets.js";
import { bold, cyan, die, dim, info, section, success, warn } from "../lib/ui.js";

// Only IBM i credentials are auto-managed in the keyring. Other secrets stay
// in .env unless the user explicitly opts in via `config set --secret`.
const IBMI_CRED_PATTERN = /^SYSTEM_[A-Z0-9_]+_PASS$/;

/** Plaintext IBM i credentials in .env (migrate candidates). */
function plaintextIbmiCreds(): { key: string; value: string }[] {
  return readEnvEntries().filter(
    (e) =>
      !isRef(e.value) && e.value.length > 0 && IBMI_CRED_PATTERN.test(e.key),
  );
}

export function cmdSecretsStatus(): void {
  if (!existsSync(ENV_FILE)) {
    die("ixora is not installed. Run: ixora stack install");
  }

  console.log();
  section("Keyring backend");
  const status = keyringStatus();
  if (status.available) {
    console.log(`  ${chalk.green("●")} available ${dim("(OS credential store, service \"ixora\")")}`);
  } else {
    console.log(`  ${chalk.red("○")} unavailable`);
    console.log(`  ${dim(status.reason ?? "unknown reason")}`);
  }
  console.log();

  const refs = readEnvEntries().filter((e) => isRef(e.value));
  section("Secret references in .env");
  if (refs.length === 0) {
    console.log(`  ${dim("(none)")}`);
  } else {
    for (const e of refs) {
      console.log(`  ${cyan(e.key)}  ${dim(`ref+${refBackend(e.value)}`)}`);
    }
  }
  console.log();

  const plaintext = plaintextIbmiCreds();
  section("Plaintext IBM i credentials in .env");
  if (plaintext.length === 0) {
    console.log(`  ${dim("(none)")}`);
  } else {
    for (const e of plaintext) {
      console.log(`  ${cyan(e.key)}`);
    }
    if (status.available) {
      console.log();
      console.log(
        `  Move them to the OS keyring: ${bold("ixora stack secrets migrate")}`,
      );
    }
  }
  console.log();
}

export async function cmdSecretsMigrate(opts: {
  yes?: boolean;
}): Promise<void> {
  if (!existsSync(ENV_FILE)) {
    die("ixora is not installed. Run: ixora stack install");
  }

  const status = keyringStatus();
  if (!status.available) {
    die(
      `Keyring unavailable — cannot migrate. ${status.reason ?? ""}\n  Check: ixora stack secrets status`,
    );
  }

  const candidates = plaintextIbmiCreds();
  if (candidates.length === 0) {
    info("Nothing to migrate — no plaintext IBM i credentials in .env.");
    return;
  }

  let migrated = 0;
  for (const { key, value } of candidates) {
    if (!opts.yes) {
      const ok = await confirm({
        message: `Move ${key} to the OS keyring?`,
        default: true,
      });
      if (!ok) continue;
    }
    const ref = sealSecret(key, value);
    updateEnvKey(key, ref);
    success(`Migrated ${key} ${dim(`→ ${ref}`)}`);
    migrated++;
  }

  console.log();
  if (migrated === 0) {
    info("No keys migrated.");
    return;
  }
  success(`${migrated} IBM i credential(s) now stored in the OS keyring.`);
  warn(
    "References are machine-bound — copying ~/.ixora to another machine requires re-storing secrets there.",
  );
  console.log(`  Restart to apply: ${bold("ixora stack restart")}`);
}
