import { select } from "@inquirer/prompts";
import { envGet, removeEnvKey, updateEnvKey } from "../lib/env.js";
import { getManagedSystems, readSystems } from "../lib/systems.js";
import { bold, cyan, die, dim, info, success, warn } from "../lib/ui.js";

// The read-only safety default. `access` is a jt400/Mapepire JDBC option:
//   read only  -> SELECT only
//   read call  -> SELECT + stored-procedure CALL (our default)
//   all        -> full read/write
// Enforced at the JDBC connection, so it holds even if an agent calls
// execute_sql. The generated compose applies the same default when the env
// var is unset (see multi-compose.ts), so a never-configured instance is still
// read-only.
const DEFAULT_ACCESS = "read call";

/** `SYSTEM_<ID>_JDBC_OPTIONS` — the per-instance env key the compose reads. */
function jdbcEnvKey(id: string): string {
  return `SYSTEM_${id.toUpperCase().replace(/-/g, "_")}_JDBC_OPTIONS`;
}

/**
 * Parse the stored `key=value;key=value` string into an ordered map. Mirrors
 * the MCP server's DB2i_JDBC_OPTIONS parser: `;` splits pairs, first `=` splits
 * key/value, whitespace trimmed, empty segments ignored.
 */
function parseJdbcOptions(raw: string): Map<string, string> {
  const opts = new Map<string, string>();
  for (const segment of raw.split(";")) {
    const pair = segment.trim();
    if (!pair) continue;
    const eq = pair.indexOf("=");
    if (eq === -1) continue;
    const key = pair.slice(0, eq).trim();
    if (key) opts.set(key, pair.slice(eq + 1).trim());
  }
  return opts;
}

function serializeJdbcOptions(opts: Map<string, string>): string {
  return [...opts].map(([k, v]) => `${k}=${v}`).join(";");
}

/**
 * Keep `access` sticky: if the user never set it, prepend the read-only default
 * so adding an unrelated option (e.g. `naming`) never silently re-enables
 * writes. An explicit `access` (including `all`) is left untouched.
 */
function withDefaultAccess(opts: Map<string, string>): Map<string, string> {
  if (opts.has("access")) return opts;
  const withAccess = new Map<string, string>([["access", DEFAULT_ACCESS]]);
  for (const [k, v] of opts) withAccess.set(k, v);
  return withAccess;
}

/** Read the effective options for an instance (stored, or the default). */
function effectiveOptions(id: string): {
  opts: Map<string, string>;
  isDefault: boolean;
} {
  const stored = parseJdbcOptions(envGet(jdbcEnvKey(id)));
  if (stored.size === 0) {
    return { opts: new Map([["access", DEFAULT_ACCESS]]), isDefault: true };
  }
  return { opts: withDefaultAccess(stored), isDefault: false };
}

/** The effective `access` level for an instance and whether it is the default. */
export function effectiveAccess(id: string): {
  access: string;
  isDefault: boolean;
} {
  const { opts, isDefault } = effectiveOptions(id);
  return { access: opts.get("access") ?? DEFAULT_ACCESS, isDefault };
}

/** True when a map is exactly the read-call default and nothing else. */
function isPureDefault(opts: Map<string, string>): boolean {
  return opts.size === 1 && opts.get("access") === DEFAULT_ACCESS;
}

function accessNote(value: string): string {
  switch (value) {
    case "read only":
      return dim("read-only (SELECT only)");
    case "read call":
      return dim("read-only (SELECT + CALL)");
    case "all":
      return dim("READ/WRITE — writes allowed");
    default:
      return "";
  }
}

/** Resolve a managed instance id: explicit arg, the sole managed one, or a picker. */
async function resolveManagedSystem(systemId: string | undefined): Promise<string> {
  const systems = getManagedSystems(readSystems());
  if (systems.length === 0) {
    die(
      "No stack instances configured. Run `ixora stack install` first, or " +
        "`ixora stack add` to register one.",
    );
  }
  if (systemId) {
    assertManaged(systemId, systems);
    return systemId;
  }
  if (systems.length === 1) return systems[0].id;
  return await select<string>({
    message: "Which instance?",
    choices: systems.map((s) => ({
      value: s.id,
      name: `${s.id.padEnd(14)} ${dim(s.name)}`,
    })),
  });
}

function assertManaged(
  id: string,
  systems = getManagedSystems(readSystems()),
): void {
  if (!systems.some((s) => s.id === id)) {
    die(
      `Instance '${id}' is not a stack instance. Run \`ixora stack list\` to ` +
        "see configured stack instances.",
    );
  }
}

function printInstance(id: string, name: string): void {
  const { opts, isDefault } = effectiveOptions(id);
  console.log(`  ${bold(id)}  ${dim(name)}`);
  for (const [key, value] of opts) {
    const note = key === "access" ? accessNote(value) : "";
    const flag = isDefault && key === "access" ? dim("(default)") : "";
    console.log(
      `    ${cyan(key.padEnd(10))} ${value}${note ? `  ${note}` : ""}${
        flag ? `  ${flag}` : ""
      }`,
    );
  }
  console.log();
}

/**
 * `ixora stack connection show [instance]` — show the JDBC connection options
 * for one instance, or all stack instances when none is given.
 */
export function cmdConnectionShow(systemId?: string): void {
  const systems = getManagedSystems(readSystems());
  if (systems.length === 0) {
    die(
      "No stack instances configured. Run `ixora stack install` or " +
        "`ixora stack add` first.",
    );
  }

  console.log();
  console.log(`  ${bold("Connection options")}  ${dim("(IBM i JDBC)")}`);
  console.log();

  if (systemId) {
    assertManaged(systemId, systems);
    const sys = systems.find((s) => s.id === systemId)!;
    printInstance(sys.id, sys.name);
  } else {
    for (const sys of systems) printInstance(sys.id, sys.name);
  }

  console.log(`  ${dim("Set:   ixora stack connection set <instance> <key> <value>")}`);
  console.log(`  ${dim("Unset: ixora stack connection unset <instance> <key>")}`);
  console.log();
}

/**
 * `ixora stack connection set <instance> <key> <value>` — upsert one JDBC
 * option. Keeps the read-call default unless `access` is explicitly changed;
 * warns when a value permits writes.
 */
export function cmdConnectionSet(
  systemId: string,
  key: string,
  value: string,
): void {
  assertManaged(systemId);

  const cleanKey = key.trim();
  const cleanValue = value.trim();
  if (!cleanKey) die("Option key must not be empty.");
  if (cleanKey.includes(";") || cleanKey.includes("=")) {
    die(`Invalid option key '${key}': must not contain ';' or '='.`);
  }
  if (cleanValue.includes(";")) {
    die(`Invalid value for '${cleanKey}': must not contain ';'.`);
  }

  const opts = withDefaultAccess(parseJdbcOptions(envGet(jdbcEnvKey(systemId))));
  opts.set(cleanKey, cleanValue);

  if (cleanKey === "access" && cleanValue !== "read only" && cleanValue !== "read call") {
    warn(
      `access='${cleanValue}' permits writes — this disables the read-only ` +
        `safety default for instance '${systemId}'.`,
    );
  }

  updateEnvKey(jdbcEnvKey(systemId), serializeJdbcOptions(opts));
  success(`Set ${cleanKey}=${cleanValue} on '${systemId}'.`);
  console.log(
    `  Restart to apply: ${bold(`ixora stack restart ${systemId}`)}`,
  );
}

/**
 * `ixora stack connection unset <instance> <key>` — remove one JDBC option.
 * `unset access` reverts the instance to the read-call default.
 */
export function cmdConnectionUnset(systemId: string, key: string): void {
  assertManaged(systemId);

  const cleanKey = key.trim();
  if (!cleanKey) die("Option key must not be empty.");

  const opts = parseJdbcOptions(envGet(jdbcEnvKey(systemId)));
  if (!opts.has(cleanKey)) {
    info(`Option '${cleanKey}' is not set on '${systemId}' — nothing to do.`);
    return;
  }
  opts.delete(cleanKey);

  const next = withDefaultAccess(opts);
  if (isPureDefault(next)) {
    // Back to the pure read-call default — drop the env key so the compose
    // fallback provides it and .env stays clean.
    removeEnvKey(jdbcEnvKey(systemId));
  } else {
    updateEnvKey(jdbcEnvKey(systemId), serializeJdbcOptions(next));
  }

  success(`Unset ${cleanKey} on '${systemId}'.`);
  console.log(
    `  Restart to apply: ${bold(`ixora stack restart ${systemId}`)}`,
  );
}
