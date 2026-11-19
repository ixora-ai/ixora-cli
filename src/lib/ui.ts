import chalk from "chalk";

export function info(message: string): void {
  console.log(`${chalk.blue("==>")} ${chalk.bold(message)}`);
}

export function success(message: string): void {
  console.log(`${chalk.green("==>")} ${chalk.bold(message)}`);
}

export function warn(message: string): void {
  console.log(`${chalk.yellow("Warning:")} ${message}`);
}

export function error(message: string): void {
  console.error(`${chalk.red("Error:")} ${message}`);
}

export function die(message: string): never {
  error(message);
  process.exit(1);
}

export function dim(message: string): string {
  return chalk.dim(message);
}

export function bold(message: string): string {
  return chalk.bold(message);
}

export function cyan(message: string): string {
  return chalk.cyan(message);
}

export function section(title: string): void {
  console.log(
    `  ${chalk.dim(`── ${title} ${"─".repeat(Math.max(0, 49 - title.length))}`)}`,
  );
}

export function yellow(message: string): string {
  return chalk.yellow(message);
}
