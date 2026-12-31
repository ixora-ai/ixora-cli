import type { Command, Option } from "commander";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

// Every `ixora …` command in the docs and the shipped skills must exist, with
// the options it is shown with: a reader or a coding agent runs it as written.
const ROOT = join(fileURLToPath(import.meta.url), "..", "..", "..");

// Gated commands answer only with their feature on, and the docs cover them.
for (const feature of ["WORKFLOWS", "EVALS", "APPROVALS", "SCHEDULES"]) {
  vi.stubEnv(`IXORA_FEATURE_${feature}`, "1");
}
const { createProgram } = await import("../../src/cli.js");
const program = createProgram();

/** Every Markdown file under `dir`, not following symlinks (use-ixora's docs/ links to docs/). */
function markdown(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return markdown(rel);
    return entry.isFile() && entry.name.endsWith(".md") ? [rel] : [];
  });
}

/** The commands a page shows, in code blocks and in inline code. */
function commands(page: string): string[] {
  const text = readFileSync(join(ROOT, page), "utf8");
  const blocks = [...text.matchAll(/```\w*\n([\s\S]*?)```/g)].flatMap((m) =>
    (m[1] as string).replace(/\\\n\s*/g, " ").split("\n"),
  );
  const inline = [...text.replace(/```[\s\S]*?```/g, "").matchAll(/`([^`]+)`/g)].map((m) => m[1] as string);
  return [...blocks, ...inline].flatMap((line) => /^\s*(?:\$ )?(ixora [^\s|;&#][^|;&#]*)/.exec(line)?.[1] ?? []);
}

/** The subcommand that runs when none is named, such as `changes` for `ixora audit`. */
function defaultOf(command: Command): Command | undefined {
  const name = (command as unknown as { _defaultCommandName?: string })._defaultCommandName;
  return command.commands.find((c) => c.name() === name);
}

/** What `command` names that the CLI does not have. */
function unknown(command: string): string | undefined {
  let current: Command = program;
  let options: readonly Option[] = program.options;
  const words = command
    .replace(/"[^"]*"|'[^']*'|<[^>]*>/g, "VALUE")
    .trim()
    .split(/\s+/)
    .slice(1);
  while (words.length > 0) {
    const word = words.shift() as string;
    if (word === "--") return undefined;
    const flag = /^(--[a-z][a-z-]*|-[a-zA-Z]$)/.exec(word)?.[1];
    if (flag) {
      if (["--help", "-h", "--version", "-V"].includes(flag)) continue;
      const option = [...options, ...(defaultOf(current)?.options ?? [])].find(
        (o) => o.long === flag || o.short === flag,
      );
      if (!option) return `${flag} on "${current.name()}"`;
      if (option.required && !word.includes("=")) words.shift();
    } else if (current.commands.length > 0) {
      // A placeholder such as <command>, or prose: nothing to look up.
      if (!/^[a-z][a-z-]*$/.test(word)) return undefined;
      const next = current.commands.find((c) => c.name() === word || c.aliases().includes(word));
      if (!next && (current.registeredArguments.length > 0 || defaultOf(current))) return undefined;
      if (!next) return `"${word}" under "${current.name()}"`;
      current = next;
      options = [...options, ...next.options];
    }
  }
  return undefined;
}

describe("the commands the docs show", () => {
  it.each(["README.md", ...markdown("docs"), ...markdown("plugins")])("%s", (page) => {
    const missing = commands(page).flatMap((command) => {
      const what = unknown(command);
      return what ? [`${what}: ${command}`] : [];
    });
    expect(missing.join("\n")).toBe("");
  });
});
