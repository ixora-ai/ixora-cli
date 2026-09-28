import { existsSync } from "node:fs";
import chalk from "chalk";
import { CLI_NAME, ENV_FILE } from "../lib/constants.js";
import { readEnvEntries } from "../lib/env.js";
import { KEYRING_SERVICE, isRef, keyringStatus, refBackend } from "../lib/secrets.js";
import { cyan, die, dim, section } from "../lib/ui.js";

export function cmdSecretsStatus(): void {
  if (!existsSync(ENV_FILE)) {
    die(`ixora is not installed. Run: ${CLI_NAME} stack install`);
  }

  console.log();
  section("Keyring backend");
  const status = keyringStatus();
  if (status.available) {
    console.log(`  ${chalk.green("●")} available ${dim(`(OS credential store, service "${KEYRING_SERVICE}")`)}`);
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
}
