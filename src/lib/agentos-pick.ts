import { input, select } from "@inquirer/prompts";
import type { Command } from "commander";
import { confirmPrompt } from "./agentos-admin.js";
import { ConfigError } from "./agentos-errors.js";
import { getOutputFormat } from "./agentos-output.js";

// Interactive fallbacks for runtime commands. In a terminal with table output,
// a missing argument that names something on the instance is chosen from a
// list and a missing value is typed. With no terminal, or with -o json /
// -o compact, the argument stays required: the command throws `needArgument`
// instead of prompting. Prompts write to stderr; a Ctrl-C rejects with the
// prompt library's cancellation error (see `isPromptCancellation`).

export interface PickChoice<T> {
  name: string;
  value: T;
  description?: string;
  /** A string shows why the choice cannot be taken. */
  disabled?: boolean | string;
}

/**
 * True when a missing argument may be chosen or typed: a terminal on stdin and
 * on stderr (where prompts draw), and table output.
 */
export function canPick(cmd: Command): boolean {
  return (
    Boolean(process.stdin.isTTY) && Boolean(process.stderr.isTTY) && getOutputFormat(cmd) === "table"
  );
}

/**
 * Choose one of `choices`, starting on the one whose value is `opts.default`
 * when given. With no enabled choice, throws `ConfigError(empty)`: word `empty`
 * to say what to create first and the command that does it.
 */
export async function pickOne<T>(
  message: string,
  choices: Array<PickChoice<T>>,
  opts: { empty: string; default?: T },
): Promise<T> {
  if (!choices.some((c) => !c.disabled)) throw new ConfigError(opts.empty);
  return select<T>({ message, choices, default: opts.default }, { output: process.stderr });
}

/** Prompt for a value; the answer, and the value `validate` sees, are trimmed. */
export async function askText(
  message: string,
  opts: { validate?: (value: string) => true | string; default?: string } = {},
): Promise<string> {
  const { validate } = opts;
  const answer = await input(
    {
      message,
      default: opts.default,
      validate: validate ? (value: string) => validate(value.trim()) : undefined,
    },
    { output: process.stderr },
  );
  return answer.trim();
}

/** Yes/no confirmation for a removal chosen through the picker; defaults to no. */
export async function confirmAction(message: string): Promise<boolean> {
  return confirmPrompt(message);
}

/**
 * The error for a missing argument that could not be picked: `what` names it
 * (e.g. "a connection name"); `cmdHint` is a command that shows the choices.
 */
export function needArgument(what: string, cmdHint?: string): ConfigError {
  const hint = cmdHint ? ` (${cmdHint})` : "";
  return new ConfigError(`Give ${what}, or run in a terminal to be asked${hint}`);
}
