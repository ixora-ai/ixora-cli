import { input, select } from "./lazy-deps.js";
import chalk from "chalk";
import type { Command } from "commander";
import { confirmPrompt } from "./agentos-admin.js";
import { ConfigError } from "./agentos-errors.js";
import { fmt, getOutputFormat } from "./agentos-output.js";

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

/** Choices for `pickArgument`; `total` counts the whole list when only a page was loaded. */
export interface ArgumentChoices {
  choices: Array<PickChoice<string>>;
  total?: number;
}

/**
 * A command's missing ID argument: choose it from `load()` in a terminal with
 * table output; otherwise throw `needArgument(what, listCommand)` before any
 * request. `empty` says what to create first when there is nothing to choose.
 * The message says when only part of the list is shown (`Session (50 of 312)`).
 */
export async function pickArgument(
  cmd: Command,
  opts: {
    what: string;
    listCommand: string;
    message: string;
    empty: string;
    load: () => Promise<ArgumentChoices>;
  },
): Promise<string> {
  if (!canPick(cmd)) throw needArgument(opts.what, opts.listCommand);
  const { choices, total } = await opts.load();
  const message =
    total !== undefined && total > choices.length
      ? `${opts.message} (${choices.length} of ${total})`
      : opts.message;
  return pickOne(message, choices, { empty: opts.empty });
}

/** How many rows a picker over a paginated list loads. */
export const PICK_LIMIT = 50;

type Row = Record<string, unknown>;

/**
 * One choice per row that has an `idKey`: its label (first line, cut to 60
 * characters; the id when blank), then the dim details, and the short id when
 * the label is not the id.
 */
export function rowChoices(
  rows: Row[],
  idKey: string,
  describe: (row: Row) => { label?: unknown; details?: unknown[] },
): Array<PickChoice<string>> {
  return rows.flatMap((row) => {
    const id = row[idKey];
    if (typeof id !== "string" || id === "") return [];
    const { label, details = [] } = describe(row);
    const text = firstLine(label);
    const parts = details.map((d) => String(d ?? "")).filter((d) => d !== "");
    if (text !== "" && text !== id) parts.push(shortId(id));
    const name = text === "" ? id : text;
    return [{ name: parts.length ? `${name}  ${chalk.dim(parts.join(" · "))}` : name, value: id }];
  });
}

/** `rowChoices` over one page of a paginated list response (`{ data, meta }`). */
export function pageChoices(
  result: unknown,
  idKey: string,
  describe: (row: Row) => { label?: unknown; details?: unknown[] },
): ArgumentChoices {
  const page = (result ?? {}) as { data?: Row[]; meta?: { total_count?: number } };
  return { choices: rowChoices(page.data ?? [], idKey, describe), total: page.meta?.total_count };
}

/** `3h ago` for an ISO timestamp or epoch seconds; empty otherwise. */
export function ago(value: unknown): string {
  return value === null || value === undefined ? "" : fmt.relativeTime(value, {}, { wide: false });
}

function firstLine(value: unknown): string {
  const line = String(value ?? "").split("\n").find((l) => l.trim() !== "")?.trim() ?? "";
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}

function shortId(id: string): string {
  return /^[0-9a-f]{8}(-?[0-9a-f]{4}){3}-?[0-9a-f]{12}$|^[0-9a-f]{16,}$/i.test(id) ? id.slice(0, 8) : id;
}
