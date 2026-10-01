import { existsSync } from "node:fs";
import readline from "node:readline";
import { checkbox } from "../lib/lazy-deps.js";
import { Command } from "commander";
import { execa } from "../lib/lazy-deps.js";
import { fmt, outputList } from "../lib/agentos-output.js";
import {
  bundledSkillsDir,
  IXORA_SKILLS,
  PACKAGE_NAME,
  SKILLS_CLI_VERSION,
} from "../lib/constants.js";
import { die, dim, error, info, success } from "../lib/ui.js";

interface SkillsInstallOptions {
  global?: boolean;
  yes?: boolean;
  agent?: string[];
}

interface SkillsUpdateOptions {
  global?: boolean;
  yes?: boolean;
  agent?: string[];
}

/**
 * Reject blank `--agent` values before shelling out. The underlying `skills`
 * CLI owns the list of valid agent identifiers (and prints the valid set on a
 * bad value), so we don't duplicate it here — we only guard against empty
 * names, which the CLI would otherwise silently accept.
 */
function assertValidAgents(agents: string[] | undefined): void {
  if (agents?.some((a) => !a.trim())) {
    die("Invalid --agent value: agent names cannot be empty.");
  }
}

/**
 * Build the argv for `npx`, scoped so it can only ever install the Ixora
 * bundle. The source is the bundled plugin path (`bundledSkillsDir()`) — a
 * fixed local directory, not a repo — so there is no input that can redirect
 * it. Only mapped flags (`-g`/`-y`) and the `--agent` target pass-through can
 * be appended. Unit-tested: this is the scoping guarantee.
 */
export function buildSkillsArgv(opts: SkillsInstallOptions): string[] {
  const argv = [`skills@${SKILLS_CLI_VERSION}`, "add", bundledSkillsDir()];
  if (opts.global) argv.push("-g");
  if (opts.yes) argv.push("-y");
  if (opts.agent?.length) argv.push("--agent", ...opts.agent);
  return argv;
}

/**
 * Build the argv to refresh installed skills. In the bundled-plugin model an
 * "update" re-installs the named skills from `bundledSkillsDir()` — the skills
 * CLI's own refresh idiom is `add <source> -y`, and it will NOT re-sync a
 * locally-sourced skill via `update`. `--skill <name>` scopes it to exactly the
 * caller's names (never every installed skill); `-y` overwrites without
 * prompting and skips the scope prompt. `add` has no `-p`, so project scope is
 * the default (omit `-g`). Unit-tested: same scoping guarantee as install.
 */
export function buildSkillsUpdateArgv(
  names: string[],
  opts: SkillsUpdateOptions,
): string[] {
  const argv = [`skills@${SKILLS_CLI_VERSION}`, "add", bundledSkillsDir()];
  for (const name of names) argv.push("--skill", name);
  if (opts.global) argv.push("-g");
  argv.push("-y");
  if (opts.agent?.length) argv.push("--agent", ...opts.agent);
  return argv;
}

/**
 * Verify `npx` is on PATH before shelling out, mirroring the runtime probe in
 * src/lib/platform.ts (detectComposeCmd). Throws an actionable error otherwise.
 */
async function ensureNpx(): Promise<void> {
  try {
    await execa("npx", ["--version"]);
  } catch {
    throw new Error(
      "npx not found. Install Node.js ≥ 22 (it bundles npx) and try again.",
    );
  }
}

async function runSkillsInstall(opts: SkillsInstallOptions): Promise<void> {
  try {
    await ensureNpx();
  } catch (e: unknown) {
    die((e as Error).message);
  }

  const skillsDir = bundledSkillsDir();
  if (!existsSync(skillsDir)) {
    die(
      `Bundled Ixora skills not found at ${skillsDir}. ` +
        `Reinstall ${PACKAGE_NAME} and try again.`,
    );
  }

  info(`Installing Ixora skills from the bundled ${PACKAGE_NAME} package …`);

  try {
    await execa("npx", buildSkillsArgv(opts), { stdio: "inherit" });
  } catch (err: unknown) {
    // execa throws with the child's exit code on a non-zero exit; recover it
    // defensively and propagate so callers/CI see the real failure code
    // (same idiom as runCompose in src/lib/compose.ts).
    const exitCode =
      err && typeof err === "object" && "exitCode" in err
        ? (err as { exitCode: number }).exitCode
        : 1;
    error(`Skills install failed (npx skills exited ${exitCode}).`);
    process.exit(exitCode || 1);
  }

  success("Ixora skills installed.");
}

interface SkillsListEntry {
  name: string;
  scope?: string;
}

/**
 * Ask the `skills` CLI which skills are installed in the target scope and
 * return the ones that belong to the Ixora bundle, in IXORA_SKILLS order.
 * Scoping the list query (`-g`/`-p`) to the scope we'll update keeps the
 * picker honest — we only ever offer skills that an update could actually
 * change.
 */
async function listInstalledIxoraSkills(global: boolean): Promise<string[]> {
  const { stdout } = await execa("npx", [
    `skills@${SKILLS_CLI_VERSION}`,
    "list",
    global ? "-g" : "-p",
    "--json",
  ]);
  const installed = new Set(
    (JSON.parse(stdout) as SkillsListEntry[]).map((entry) => entry.name),
  );
  return IXORA_SKILLS.map((skill) => skill.name).filter((name) =>
    installed.has(name),
  );
}

/**
 * Multi-select of installed Ixora skills, pre-checked. Returns the chosen
 * names, or null when the user hits Esc to cancel (mirrors the Esc-to-cancel
 * pattern in src/lib/picker.ts).
 */
async function promptSkillsToUpdate(
  names: string[],
): Promise<string[] | null> {
  const descriptions = new Map<string, string>(
    IXORA_SKILLS.map((skill) => [skill.name, skill.description]),
  );
  // Fold each skill's description inline next to its name (dimmed, aligned)
  // rather than into inquirer's separate description pane, which leaves a
  // blank-line gap below the list when only a couple of skills are shown.
  const width = Math.max(...names.map((name) => name.length)) + 2;

  if (process.stdin.isTTY) readline.emitKeypressEvents(process.stdin);
  const ac = new AbortController();
  const onKey = (
    _ch: string | undefined,
    key: { name?: string } | undefined,
  ): void => {
    if (key?.name === "escape") ac.abort();
  };
  process.stdin.on("keypress", onKey);

  try {
    return await checkbox<string>(
      {
        message: "Select Ixora skills to update (Esc to cancel)",
        choices: names.map((name) => ({
          name: `${name.padEnd(width)}${dim(descriptions.get(name) ?? "")}`,
          value: name,
          // Keep inquirer's post-submit echo compact (just the skill name)
          // instead of the padded, dimmed row.
          short: name,
          checked: true,
        })),
        loop: false,
      },
      { signal: ac.signal },
    );
  } catch (e) {
    if ((e as Error)?.name === "AbortPromptError") return null;
    throw e;
  } finally {
    process.stdin.off("keypress", onKey);
  }
}

async function runSkillsUpdate(opts: SkillsUpdateOptions): Promise<void> {
  try {
    await ensureNpx();
  } catch (e: unknown) {
    die((e as Error).message);
  }

  const skillsDir = bundledSkillsDir();
  if (!existsSync(skillsDir)) {
    die(
      `Bundled Ixora skills not found at ${skillsDir}. ` +
        `Reinstall ${PACKAGE_NAME} and try again.`,
    );
  }

  const scopeLabel = opts.global ? "global" : "project";

  let installed: string[];
  try {
    installed = await listInstalledIxoraSkills(Boolean(opts.global));
  } catch {
    die("Could not list installed skills. Is the skills CLI available?");
  }

  // Never run a no-op update and report success — point the user at install.
  if (installed.length === 0) {
    die(
      `No Ixora skills installed in ${scopeLabel} scope. ` +
        `Run \`ixora skills install${opts.global ? " --global" : ""}\` first.`,
    );
  }

  // No TTY (piped/CI) or --yes: skip the picker and update everything installed.
  const interactive = Boolean(process.stdin.isTTY) && !opts.yes;
  const selected = interactive
    ? await promptSkillsToUpdate(installed)
    : installed;

  if (selected === null) return; // Esc-cancelled
  if (selected.length === 0) {
    info("No skills selected; nothing to update.");
    return;
  }

  info(`Re-syncing Ixora skills (${scopeLabel}): ${selected.join(", ")} …`);

  try {
    await execa("npx", buildSkillsUpdateArgv(selected, opts), {
      stdio: "inherit",
    });
  } catch (err: unknown) {
    const exitCode =
      err && typeof err === "object" && "exitCode" in err
        ? (err as { exitCode: number }).exitCode
        : 1;
    error(`Skills update failed (npx skills exited ${exitCode}).`);
    process.exit(exitCode || 1);
  }

  success("Skills update complete.");
}

export const skillsCommand = new Command("skills").description(
  "Install the Ixora skills bundle for your coding agent",
);

skillsCommand
  .command("install")
  .alias("add")
  .description("Install the Ixora skills bundle (use-ixora, build-ibmi-agent)")
  .option(
    "-g, --global",
    "Install to your user directory instead of the current project",
  )
  .option("-y, --yes", "Skip confirmation prompts (non-interactive)")
  .option(
    "--agent <agents...>",
    "Coding agents to install to (e.g. claude-code cursor; default: auto-detect)",
  )
  // Takes no positional arguments — the install target is hardcoded. Reject
  // stray args (e.g. `ixora skills install other/repo`) instead of silently
  // installing the Ixora bundle and misleading the user.
  .allowExcessArguments(false)
  .action(async (opts: SkillsInstallOptions) => {
    assertValidAgents(opts.agent);
    await runSkillsInstall(opts);
  });

skillsCommand
  .command("list")
  .description("List the skills in the Ixora bundle")
  .allowExcessArguments(false)
  .action(async (_opts: unknown, cmd: Command) => {
    await outputList(
      cmd,
      IXORA_SKILLS.map((skill) => ({ ...skill })),
      {
        columns: ["Skill", "Description"],
        keys: ["name", "description"],
        hints: { name: { protected: true }, description: { format: fmt.firstLine } },
      },
    );
  });

skillsCommand
  .command("update")
  .alias("upgrade")
  .description(`Re-sync installed Ixora skills from the bundled ${PACKAGE_NAME} package`)
  .option(
    "-g, --global",
    "Update skills in your user directory instead of the current project",
  )
  .option(
    "-y, --yes",
    "Skip the picker and update every installed Ixora skill (non-interactive)",
  )
  .option(
    "--agent <agents...>",
    "Coding agents to re-sync (e.g. claude-code cursor; default: auto-detect)",
  )
  // Takes no positional arguments — the skill set is derived from what's
  // installed, never user-supplied (same scoping guarantee as `install`).
  .allowExcessArguments(false)
  .action(async (opts: SkillsUpdateOptions) => {
    assertValidAgents(opts.agent);
    await runSkillsUpdate(opts);
  });
