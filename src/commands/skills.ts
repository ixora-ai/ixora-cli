import { Command } from "commander";
import { execa } from "execa";
import { outputList } from "../lib/agentos-output.js";
import {
  IXORA_SKILLS,
  IXORA_SKILLS_REPO,
  SKILLS_CLI_VERSION,
} from "../lib/constants.js";
import { die, error, info, success } from "../lib/ui.js";

interface SkillsInstallOptions {
  global?: boolean;
  yes?: boolean;
}

/**
 * Build the argv for `npx`, scoped so it can only ever install the Ixora
 * bundle. The source repo (`IXORA_SKILLS_REPO`) is hardcoded — there is no
 * input path that can change it — and only the two mapped flags can be
 * appended. Pure and unit-tested: this is the scoping guarantee.
 */
export function buildSkillsArgv(opts: SkillsInstallOptions): string[] {
  const argv = [`skills@${SKILLS_CLI_VERSION}`, "add", IXORA_SKILLS_REPO];
  if (opts.global) argv.push("-g");
  if (opts.yes) argv.push("-y");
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

  info(`Installing Ixora skills from ${IXORA_SKILLS_REPO} …`);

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
  // Takes no positional arguments — the install target is hardcoded. Reject
  // stray args (e.g. `ixora skills install other/repo`) instead of silently
  // installing the Ixora bundle and misleading the user.
  .allowExcessArguments(false)
  .action(async (opts: SkillsInstallOptions) => {
    await runSkillsInstall(opts);
  });

skillsCommand
  .command("list")
  .description("List the skills in the Ixora bundle")
  .allowExcessArguments(false)
  .action((_opts: unknown, cmd: Command) => {
    outputList(
      cmd,
      IXORA_SKILLS.map((skill) => ({ ...skill })),
      { columns: ["Skill", "Description"], keys: ["name", "description"] },
    );
  });
