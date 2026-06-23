import chalk from "chalk";

/**
 * Lightweight logger mirroring agno's `agno.utilities.logging` surface.
 *
 * All log lines go to stderr so they never pollute stdout (which carries
 * user-facing/JSON output via `console.ts`). Debug is opt-in via the
 * `-d/--debug` flag on every `ixora workspace` command.
 */

let debugEnabled = false;

export function setLogLevelToDebug(): void {
  debugEnabled = true;
}

export function isDebugEnabled(): boolean {
  return debugEnabled;
}

function write(line: string): void {
  process.stderr.write(`${line}\n`);
}

export const logger = {
  debug(message: unknown): void {
    if (debugEnabled) write(chalk.dim(`DEBUG    ${String(message)}`));
  },
  info(message: unknown): void {
    write(chalk.dim(`INFO     ${String(message)}`));
  },
  warning(message: unknown): void {
    write(`${chalk.yellow("WARNING")}  ${String(message)}`);
  },
  warn(message: unknown): void {
    this.warning(message);
  },
  error(message: unknown): void {
    write(`${chalk.red("ERROR")}    ${String(message)}`);
  },
  exception(err: unknown): void {
    const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
    write(`${chalk.red("ERROR")}    ${message}`);
  },
};

// Convenience aliases matching agno's `log_debug` / `log_info` / `log_warning`.
export const logDebug = (message: unknown): void => logger.debug(message);
export const logInfo = (message: unknown): void => logger.info(message);
export const logWarning = (message: unknown): void => logger.warning(message);
