import type { Options as ExecaOptions } from "execa";
import { execa } from "./lazy-deps.js";
import { existsSync, mkdirSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  CLI_NAME,
  COMPOSE_FILE,
  COMPOSE_PROJECT,
  ENV_FILE,
  IXORA_DIR,
  IXORA_DIR_DISPLAY,
  SYSTEMS_CONFIG,
} from "./constants.js";
import type { StackProfile } from "./constants.js";
import {
  type ComposeCmd,
  detectComposeCmd,
  getComposeParts,
} from "./platform.js";
import {
  envGet,
  isCliOnlyKey,
  readEnvEntries,
  writeApiEnvFile,
} from "./env.js";
import { isRef, resolveEnvSecrets } from "./secrets.js";
import { ensurePrivateDir } from "./private-file.js";
import { ensureAdminToken, ensureVaultKeyFile, vaultKeyName } from "./stack-keys.js";
import { getManagedSystems, readSystems } from "./systems.js";
import { generateMultiCompose } from "./templates/multi-compose.js";
import { imageVersionRefusal } from "./version-gate.js";
import { error, bold, warn } from "./ui.js";

interface RunComposeOptions extends ExecaOptions {
  throwOnError?: boolean;
  profile?: StackProfile;
}

/**
 * Resolve secret references from .env into an env map for the compose
 * subprocess. Compose's ${VAR} interpolation reads process env with higher
 * precedence than --env-file, so injected values win over the on-disk refs
 * and plaintext never touches disk.
 *
 * Failures are fatal only for `up` (starting containers with blank
 * credentials is worse than stopping); read-only/teardown commands (ps, logs,
 * down) proceed with a warning so a broken keyring can't wedge the stack.
 */
function resolveSecretEnv(args: string[]): Record<string, string> {
  const refs: Record<string, string> = {};
  for (const { key, value } of readEnvEntries()) {
    // CLI-only keys (e.g. the GHCR pull token) and the SYSTEM_<ID>_* instance
    // credentials are never consumed by compose: resolving them here would
    // hand them to the compose process and let a broken keyring wedge `up`
    // over a credential it doesn't need.
    if (isRef(value) && !isCliOnlyKey(key) && !key.startsWith("SYSTEM_")) refs[key] = value;
  }
  if (Object.keys(refs).length === 0) return {};

  const { resolved, failures } = resolveEnvSecrets(refs);
  if (failures.length > 0) {
    const lines = failures.map((f) => `  ${f.key}  (${f.ref})  ${f.message}`);
    if (args.includes("up")) {
      error(`Cannot resolve ${failures.length} secret reference(s):`);
      for (const line of lines) console.error(line);
      console.error(`\n  Diagnose with: ${bold(`${CLI_NAME} stack secrets status`)}`);
      console.error(
        `  Or store a key in .env as plaintext: ${bold(`${CLI_NAME} stack config set <KEY>`)} (prompts for the value)`,
      );
      process.exit(1);
    }
    warn(
      `${failures.length} secret reference(s) could not be resolved (continuing — not needed for this command)`,
    );
  }
  return resolved;
}

/**
 * Base env for compose subprocesses. Silences podman's ">>>> Executing
 * external compose provider …" stderr banner (docker ignores the variable).
 * An explicit user setting wins.
 *
 * HOME backs the compose file's `${HOME}/.ixora/...` bind-mount sources.
 * Windows shells set USERPROFILE instead of HOME, and compose interpolates
 * an unset variable to "" — turning the mount source into `/.ixora/...` and
 * failing `up` with "mkdir /.ixora: permission denied". `homedir()` resolves
 * from USERPROFILE on Windows, so the fallback fixes exactly that case.
 */
function composeBaseEnv(): Record<string, string> {
  return {
    PODMAN_COMPOSE_WARNING_LOGS:
      process.env["PODMAN_COMPOSE_WARNING_LOGS"] ?? "false",
    HOME: process.env["HOME"] || homedir(),
  };
}

function buildComposeArgv(
  composeCmd: ComposeCmd,
  args: string[],
  profile?: StackProfile,
): { bin: string; argv: string[] } {
  const [bin, subArgs] = getComposeParts(composeCmd);
  const argv = [
    ...subArgs,
    "-p",
    COMPOSE_PROJECT,
    "-f",
    COMPOSE_FILE,
    "--env-file",
    ENV_FILE,
    ...(profile ? ["--profile", profile] : []),
    ...args,
  ];
  return { bin, argv };
}

/**
 * podman's `compose` wrapper ends a failed run with one more stderr line —
 * `Error: executing <provider> <full argv>: exit status N` — that restates
 * the exit code and leaks the compose binary, project, file and env-file
 * paths. The engine's own reason (`no such service: X`, `manifest unknown`)
 * is on the lines above it, so this one is dropped from the relay.
 */
const PROVIDER_EXIT_LINE = /^Error: executing .*: exit status \d+\s*$/;

export function* dropProviderExitLine(line: unknown): Generator<string> {
  const text = String(line);
  if (!PROVIDER_EXIT_LINE.test(text)) yield text;
}

export async function runCompose(
  composeCmd: ComposeCmd,
  args: string[],
  options: RunComposeOptions = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const { throwOnError, profile, ...execaOpts } = options;
  const { bin, argv } = buildComposeArgv(composeCmd, args, profile);
  const secretEnv = resolveSecretEnv(args);

  try {
    const result = await execa(bin, argv, {
      stdin: "inherit",
      stdout: "inherit",
      // Relayed live through the line filter above. compose reports progress
      // on stderr and, seeing a pipe, renders it as plain lines (one per
      // event) rather than the animated TTY form.
      stderr: [dropProviderExitLine, "inherit"],
      env: { ...composeBaseEnv(), ...secretEnv },
      ...execaOpts,
    });
    return {
      stdout: String(result.stdout ?? ""),
      stderr: String(result.stderr ?? ""),
      exitCode: result.exitCode ?? 0,
    };
  } catch (err: unknown) {
    const exitCode =
      err && typeof err === "object" && "exitCode" in err
        ? (err as { exitCode: number }).exitCode
        : 1;

    if (throwOnError) {
      throw new Error(
        `Compose command failed (exit ${exitCode}): ${args.join(" ")}`,
      );
    }

    // The engine's reason was relayed above; this is the single verdict.
    const subcommand = args[0];
    error(`${composeCmd} ${subcommand} failed (exit ${exitCode})`);
    if (subcommand !== "logs") {
      console.log(`  Check ${bold(`${CLI_NAME} stack logs`)} for details.`);
    }
    if (args.includes("pull") || args.includes("up")) {
      console.log(
        `  If images failed to pull ("denied"/"unauthorized"): registry auth is missing or expired — run ${bold(`${CLI_NAME} stack register`)}`,
      );
    }
    process.exit(exitCode);
  }
}

export async function runComposeCapture(
  composeCmd: ComposeCmd,
  args: string[],
  options: { profile?: StackProfile } = {},
): Promise<string> {
  const { bin, argv } = buildComposeArgv(composeCmd, args, options.profile);
  const secretEnv = resolveSecretEnv(args);
  const result = await execa(bin, argv, {
    stdio: "pipe",
    env: { ...composeBaseEnv(), ...secretEnv },
  });
  return result.stdout;
}

/**
 * Why the stack must not start on the database password it has, or null.
 * `stack install` generates DB_PASS for a new volume; a stack without one (a
 * volume older than that, or a lost .env) runs Postgres with the image
 * default `ai`, which any local process could use to write to the database.
 */
export function dbPasswordRefusal(envFile: string = ENV_FILE): string | null {
  const pass = envGet("DB_PASS", envFile);
  if (pass !== "" && pass !== "ai") return null;
  return (
    `The stack's database uses the default password 'ai' (DB_PASS is ${pass ? "'ai'" : "not set"} in ${IXORA_DIR_DISPLAY}/.env), and ${CLI_NAME} no longer starts it that way.\n` +
    `  Give it a generated password: see "The database uses the default password" in the CLI's docs/troubleshooting.md.\n` +
    `  If its data can go: ${CLI_NAME} stack uninstall --purge, then ${CLI_NAME} stack install.`
  );
}

export function writeComposeFile(envFile: string = ENV_FILE): void {
  // Every command that (re)starts containers writes the compose file first, so
  // refusing here keeps this CLI from rewriting (keys included) and running an
  // install pinned to another major's images, or a database on the default
  // password.
  const refusal =
    imageVersionRefusal(envGet("IXORA_VERSION", envFile)) ?? dbPasswordRefusal(envFile);
  if (refusal) throw new Error(refusal);
  ensurePrivateDir(IXORA_DIR);
  // The api services bind-mount ~/.ixora/user_tools. We create it eagerly
  // rather than leaning on the compose bind's `create_host_path: true` — that
  // option is a no-op under Podman on Windows (the docker-compose shim in the
  // Podman machine sees the host path missing and `statfs` fails), so the dir
  // must exist before `up`.
  mkdirSync(join(IXORA_DIR, "user_tools"), { recursive: true });
  // Each api-<id> mounts its vault key file and gets its admin token's hash.
  // Both are created here when missing (a new instance's first start) and
  // never replaced.
  const stackIds = getManagedSystems(readSystems()).map((sys) => sys.id);
  for (const id of stackIds) {
    ensureVaultKeyFile(vaultKeyName(id, envFile));
    ensureAdminToken(id, envFile, stackIds);
  }
  // api.env must exist before compose parses the file's `env_file:` entries.
  writeApiEnvFile(envFile);
  const content = generateMultiCompose(envFile);
  writeFileSync(COMPOSE_FILE, content, "utf-8");
}

export function requireInstalled(): void {
  // .env alone can exist from a pre-install `ixora stack register` and does
  // not mean "installed" — a configured system does. (The compose file is
  // NOT required: start/restart regenerate it from these two files.)
  if (!existsSync(ENV_FILE) || !existsSync(SYSTEMS_CONFIG)) {
    throw new Error(`ixora is not installed. Run: ${CLI_NAME} stack install`);
  }
}

export function requireComposeFile(): void {
  if (!existsSync(COMPOSE_FILE)) {
    throw new Error(`ixora is not installed. Run: ${CLI_NAME} stack install`);
  }
}

export function resolveService(input: string): string {
  // Strip the compose project prefix ("ixora-") and trailing "-N" replica
  // suffix if present. docker compose v2 separates with dashes (ixora-api-1);
  // podman-compose uses underscores (ixora_api_1) — accept both.
  const project = COMPOSE_PROJECT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return input
    .replace(new RegExp(`^${project}[-_]`), "")
    .replace(/[-_]\d+$/, "");
}

/**
 * One normalized entry from `compose ps --format json`.
 *
 * Docker Compose v2 emits NDJSON (or, in older versions, a JSON array) with
 * top-level `Service` and `Name` keys. podman-compose delegates to
 * `podman ps`, whose JSON array entries have neither — the service is only
 * in Labels["com.docker.compose.service"] and the container name in the
 * `Names` array. parseComposePs normalizes both dialects to this shape.
 */
export interface ComposePsPublisher {
  URL?: string;
  /** The container-side (target) port. */
  TargetPort?: number;
  /** The host-side (published) port. */
  PublishedPort?: number;
  Protocol?: string;
}

export interface ComposePsEntry {
  Service?: string;
  State?: string;
  Name?: string;
  /** Normalized published-port mappings (docker `Publishers` + podman dialects). */
  Publishers?: ComposePsPublisher[];
}

interface RawPodmanPort {
  host_port?: number;
  container_port?: number;
  protocol?: string;
}

interface RawPsEntry {
  Service?: string;
  State?: string;
  Name?: string;
  Names?: string[] | string;
  Labels?: Record<string, string> | string;
  /** docker compose v2 shape. */
  Publishers?: ComposePsPublisher[];
  /** podman dialects: an array of {host_port,container_port} OR a docker-style string. */
  Ports?: RawPodmanPort[] | string;
}

const SERVICE_LABEL = "com.docker.compose.service";

export function parseComposePs(output: string): ComposePsEntry[] {
  return parseJsonEntries<RawPsEntry>(output).map((entry) => ({
    Service: entry.Service ?? serviceFromLabels(entry.Labels),
    State: entry.State,
    Name:
      entry.Name ?? (Array.isArray(entry.Names) ? entry.Names[0] : entry.Names),
    Publishers: publishersFromRaw(entry),
  }));
}

/**
 * Normalize published ports across runtimes into `ComposePsPublisher[]`:
 *   - docker compose v2 → `Publishers: [{TargetPort, PublishedPort, ...}]`
 *   - podman array      → `Ports: [{host_port, container_port}]`
 *   - podman/string     → `Ports: "0.0.0.0:8000->8000/tcp, :::8000->8000/tcp"`
 * so callers only ever read `entry.Publishers`.
 */
function publishersFromRaw(entry: RawPsEntry): ComposePsPublisher[] {
  if (Array.isArray(entry.Publishers) && entry.Publishers.length > 0) {
    return entry.Publishers;
  }
  if (Array.isArray(entry.Ports)) {
    return entry.Ports.filter((p) => p.host_port).map((p) => ({
      TargetPort: p.container_port,
      PublishedPort: p.host_port,
      Protocol: p.protocol,
    }));
  }
  if (typeof entry.Ports === "string" && entry.Ports.trim()) {
    return parsePortsString(entry.Ports);
  }
  return [];
}

/** Parse a docker-style ports string ("0.0.0.0:8000->8000/tcp, :::8000->8000/tcp"). */
function parsePortsString(ports: string): ComposePsPublisher[] {
  const out: ComposePsPublisher[] = [];
  for (const part of ports.split(",")) {
    // [host-ip:]<published>-><target>/<proto> — only published mappings carry "->".
    const m = part
      .trim()
      .match(/(?:[\d.:[\]]+:)?(\d+)->(\d+)(?:\/(\w+))?/);
    if (m) {
      out.push({
        PublishedPort: Number(m[1]),
        TargetPort: Number(m[2]),
        Protocol: m[3],
      });
    }
  }
  return out;
}

function serviceFromLabels(
  labels: RawPsEntry["Labels"],
): string | undefined {
  if (!labels) return undefined;
  if (typeof labels === "string") {
    // docker-style "key=value,key=value" label string
    for (const pair of labels.split(",")) {
      const eq = pair.indexOf("=");
      if (eq > 0 && pair.slice(0, eq) === SERVICE_LABEL) {
        return pair.slice(eq + 1);
      }
    }
    return undefined;
  }
  return labels[SERVICE_LABEL];
}

/** One entry from `compose images --format json` (docker compose v2 schema). */
export interface ComposeImage {
  ContainerName?: string;
  Repository?: string;
  Tag?: string;
  ID?: string;
  Size?: number;
}

export function parseComposeImages(output: string): ComposeImage[] {
  return parseJsonEntries<ComposeImage>(output);
}

/** Canonical compose file names, in lookup order. */
const WORKSPACE_COMPOSE_NAMES = [
  "compose.yaml",
  "compose.yml",
  "docker-compose.yaml",
  "docker-compose.yml",
];

/** First compose file present in `workspaceDir`, or null. */
export function findWorkspaceComposeFile(workspaceDir: string): string | null {
  for (const name of WORKSPACE_COMPOSE_NAMES) {
    const p = join(workspaceDir, name);
    if (existsSync(p)) return p;
  }
  return null;
}

export interface WorkspaceEndpoint {
  /** http://localhost:<published host port>. */
  baseUrl: string;
  publishedPort: number;
}

/**
 * Derive a running template workspace's AgentOS endpoint, name-independently:
 * run `<composeCmd> -f <file> ps --format json` in the workspace and return the
 * host port mapped to the AgentOS's container port (`containerPort`, the port
 * the app listens on inside the container — e.g. uvicorn `--port 8000`).
 *
 * Matches the CONTAINER side of the mapping (`TargetPort`), so `<hostPort>:8000`
 * resolves to `http://localhost:<hostPort>`. A mapping that does NOT publish the
 * container port (e.g. `8000:8123` when the app is on 8000) is correctly treated
 * as unreachable → null, so we never report a host port that nothing serves.
 *
 * Returns null when the workspace has no compose file, the ps call fails, or no
 * running container publishes that container port — i.e. "not running".
 * `opts.runPs` is injected for tests.
 */
export async function discoverWorkspaceEndpoint(
  workspaceDir: string,
  containerPort = 8000,
  opts: { runPs?: (composeFile: string) => Promise<string> } = {},
): Promise<WorkspaceEndpoint | null> {
  const composeFile = findWorkspaceComposeFile(workspaceDir);
  if (!composeFile) return null;

  let psJson: string;
  try {
    psJson = opts.runPs
      ? await opts.runPs(composeFile)
      : await runWorkspaceComposePs(composeFile);
  } catch {
    return null;
  }

  for (const entry of parseComposePs(psJson)) {
    if (entry.State !== "running") continue;
    for (const pub of entry.Publishers ?? []) {
      if (
        pub.TargetPort === containerPort &&
        pub.PublishedPort != null &&
        pub.PublishedPort > 0
      ) {
        return {
          baseUrl: `http://localhost:${pub.PublishedPort}`,
          publishedPort: pub.PublishedPort,
        };
      }
    }
  }
  return null;
}

/** `ps --format json` for a workspace's own compose (no `-p ixora`/COMPOSE_FILE). */
async function runWorkspaceComposePs(composeFile: string): Promise<string> {
  const composeCmd = await detectComposeCmd();
  const [bin, subArgs] = getComposeParts(composeCmd);
  const result = await execa(
    bin,
    [...subArgs, "-f", composeFile, "ps", "--format", "json"],
    { cwd: dirname(composeFile), stdio: "pipe", env: composeBaseEnv() },
  );
  return result.stdout;
}

/** Parse a JSON array, single JSON object, or NDJSON lines. */
function parseJsonEntries<T>(output: string): T[] {
  const trimmed = output.trim();
  if (!trimmed) return [];

  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed as T[];
    return [parsed as T];
  } catch {
    return trimmed
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => {
        try {
          return JSON.parse(line) as T;
        } catch {
          return null;
        }
      })
      .filter((x): x is T => x !== null);
  }
}
