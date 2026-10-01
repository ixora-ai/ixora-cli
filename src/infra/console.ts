import { basename } from "node:path";

import { confirm } from "../lib/lazy-deps.js";
import chalk from "chalk";

import { logger } from "./logging.js";

/**
 * User-facing print helpers (stdout) mirroring agno's `agno.cli.console`.
 * Styling is bridged to chalk; content goes to stdout so `infra config` JSON
 * stays pipeable.
 */

export function printHeading(message: string): void {
  console.log(chalk.green.bold.underline(message));
}

export function printSubheading(message: string): void {
  console.log(chalk.green.bold(message));
}

export function printInfo(message: string): void {
  console.log(message);
}

export function logConfigNotAvailableMsg(): void {
  logger.error("Ixora workspace config not found, please try again");
}

export function logActiveInfraNotAvailable(): void {
  logger.error("Could not find an active AgentOS codebase. You can:");
  logger.error("- Run `ixora workspace create` to create a new AgentOS codebase");
}

export function printAvailableInfra(availableInfraPaths: string[]): void {
  const names = availableInfraPaths.map((p) => basename(p));
  printInfo(`Available workspaces:\n  - ${names.join("\n  - ")}`);
}

/**
 * Yes/no prompt with a default. Returns the default on a non-interactive stream
 * so unattended runs don't hang (callers should pass `--yes` to skip entirely).
 */
export async function confirmYesNo(
  question: string,
  defaultYes = true,
): Promise<boolean> {
  if (!process.stdin.isTTY) return defaultYes;
  try {
    return await confirm({ message: question, default: defaultYes });
  } catch {
    // Prompt aborted (Ctrl+C) — treat as "no".
    return false;
  }
}
