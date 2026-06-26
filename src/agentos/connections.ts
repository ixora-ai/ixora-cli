import { APIError } from "@worksofadam/agentos-sdk";
import type { AgentOSClient } from "@worksofadam/agentos-sdk";
import { password } from "@inquirer/prompts";
import { Command } from "commander";
import { getBaseUrl, getClient, urlContext } from "../lib/agentos-client.js";
import { handleError } from "../lib/agentos-errors.js";
import {
  getOutputFormat,
  outputDetail,
  outputList,
  writeError,
  writeSuccess,
} from "../lib/agentos-output.js";

// NOTE: per-connection memory namespace (--memory-namespace / --shared-memory)
// is intentionally NOT exposed yet. The platform API carries `memory_namespace`,
// but @worksofadam/agentos-sdk's CreateConnectionOptions/UpdateConnectionOptions
// do not — adding the flag requires an SDK bump. Do not hand-roll raw requests.

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Resolve a `<name|id>` argument to a connection UUID. A UUID is returned
 * as-is; a name is looked up via list(). On miss, writes an actionable error
 * and returns null (the caller must short-circuit).
 */
async function resolveConnectionId(
  client: AgentOSClient,
  nameOrId: string,
): Promise<string | null> {
  if (UUID_RE.test(nameOrId)) return nameOrId;
  const all = await client.auth.connections.list();
  const match = all.find((c) => c.name === nameOrId);
  if (match) return match.id;
  const configured = all.map((c) => `'${c.name}'`).join(", ") || "(none)";
  writeError(
    `Connection '${nameOrId}' not found. Configured: ${configured}. ` +
      "Run `ixora connections list`.",
  );
  process.exitCode = 1;
  return null;
}

const CONNECTION_COLUMNS = ["ID", "NAME", "HOST", "PORT", "USER", "DEFAULT"];
const CONNECTION_KEYS = [
  "id",
  "name",
  "host",
  "port",
  "ibmi_user",
  "is_default",
];

async function listConnections(cmd: Command): Promise<void> {
  try {
    const client = getClient(cmd);
    const connections = await client.auth.connections.list();
    outputList(cmd, connections as unknown as Record<string, unknown>[], {
      columns: CONNECTION_COLUMNS,
      keys: CONNECTION_KEYS,
    });
  } catch (err) {
    handleError(err, { url: getBaseUrl(cmd) });
  }
}

export const connectionsCommand = new Command("connections")
  .alias("conn")
  .description("Manage IBM i connections (ibmi auth mode)")
  .action(async (_options, cmd: Command) => {
    // Bare `ixora connections` lists, mirroring `agents`/`teams` ergonomics.
    await listConnections(cmd);
  });

connectionsCommand
  .command("list")
  .description("List IBM i connections")
  .action(async (_options, cmd: Command) => {
    await listConnections(cmd);
  });

connectionsCommand
  .command("create")
  .alias("add")
  .argument("<name>", "Connection name (e.g. prod)")
  .description("Register a new IBM i connection")
  .option("--host <host>", "IBM i hostname or IP")
  .option("--port <port>", "Mapepire port", (v: string) => Number.parseInt(v, 10))
  .option("--user <user>", "IBM i user profile")
  .option("--password <password>", "IBM i password (prompts if omitted)")
  .option("--default", "Set as the default connection")
  .action(async (name: string, options, cmd: Command) => {
    try {
      if (!options.host) {
        writeError("Error: --host is required.");
        process.exitCode = 1;
        return;
      }
      if (!options.user) {
        writeError("Error: --user is required.");
        process.exitCode = 1;
        return;
      }
      const port = options.port ?? 8076;
      if (Number.isNaN(port) || port < 1 || port > 65535) {
        writeError(`Invalid --port '${options.port}'. Expected 1-65535.`);
        process.exitCode = 1;
        return;
      }

      let pass: string | undefined = options.password;
      if (!pass) {
        if (!process.stdin.isTTY) {
          writeError(
            "Password required. Pass --password or run interactively.",
          );
          process.exitCode = 1;
          return;
        }
        pass = await password({ message: `Password for ${options.user}@${options.host}:` });
      }
      if (!pass) {
        writeError("Password is required.");
        process.exitCode = 1;
        return;
      }

      const client = getClient(cmd);
      const created = await client.auth.connections.create({
        name,
        host: options.host,
        port,
        user: options.user,
        password: pass,
        isDefault: Boolean(options.default),
      });
      if (getOutputFormat(cmd) === "json") {
        outputDetail(cmd, created as unknown as Record<string, unknown>, {
          labels: [],
          keys: [],
        });
        return;
      }
      writeSuccess(`Created connection '${created.name}' (${created.id}).`);
    } catch (err) {
      if (err instanceof APIError && err.status === 409) {
        writeError(`Connection '${name}' already exists.`);
        process.exitCode = 1;
        return;
      }
      handleError(err, { url: getBaseUrl(cmd) });
    }
  });

connectionsCommand
  .command("get")
  .alias("show")
  .argument("<name|id>", "Connection name or UUID")
  .description("Show a connection's details")
  .action(async (nameOrId: string, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      const id = await resolveConnectionId(client, nameOrId);
      if (id === null) return;
      const conn = await client.auth.connections.get(id);
      if (getOutputFormat(cmd) === "json") {
        outputDetail(cmd, conn as unknown as Record<string, unknown>, {
          labels: [],
          keys: [],
        });
        return;
      }
      outputDetail(cmd, conn as unknown as Record<string, unknown>, {
        labels: ["ID", "Name", "Host", "Port", "User", "Default", "Active"],
        keys: ["id", "name", "host", "port", "ibmi_user", "is_default", "is_active"],
      });
    } catch (err) {
      handleError(err, {
        resource: "Connection",
        identifier: nameOrId,
        listCommand: "ixora connections list",
        ...urlContext(cmd),
      });
    }
  });

connectionsCommand
  .command("update")
  .argument("<name|id>", "Connection name or UUID")
  .description("Update a connection")
  .option("--name <name>", "New name")
  .option("--host <host>", "New host")
  .option("--port <port>", "New port", (v: string) => Number.parseInt(v, 10))
  .option("--user <user>", "New user")
  .option("--password <password>", "New password")
  .action(async (nameOrId: string, options, cmd: Command) => {
    try {
      const payload: Record<string, unknown> = {};
      if (options.name !== undefined) payload.name = options.name;
      if (options.host !== undefined) payload.host = options.host;
      if (options.user !== undefined) payload.user = options.user;
      if (options.password !== undefined) payload.password = options.password;
      if (options.port !== undefined) {
        if (Number.isNaN(options.port) || options.port < 1 || options.port > 65535) {
          writeError(`Invalid --port '${options.port}'. Expected 1-65535.`);
          process.exitCode = 1;
          return;
        }
        payload.port = options.port;
      }
      if (Object.keys(payload).length === 0) {
        writeError("Nothing to update. Specify at least one field to change.");
        process.exitCode = 1;
        return;
      }

      const client = getClient(cmd);
      const id = await resolveConnectionId(client, nameOrId);
      if (id === null) return;
      const updated = await client.auth.connections.update(id, payload);
      if (getOutputFormat(cmd) === "json") {
        outputDetail(cmd, updated as unknown as Record<string, unknown>, {
          labels: [],
          keys: [],
        });
        return;
      }
      writeSuccess(`Updated connection '${updated.name}' (${updated.id}).`);
    } catch (err) {
      handleError(err, {
        resource: "Connection",
        identifier: nameOrId,
        listCommand: "ixora connections list",
        ...urlContext(cmd),
      });
    }
  });

connectionsCommand
  .command("delete")
  .aliases(["rm", "remove"])
  .argument("<name|id>", "Connection name or UUID")
  .description("Delete a connection")
  .action(async (nameOrId: string, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      const id = await resolveConnectionId(client, nameOrId);
      if (id === null) return;
      await client.auth.connections.delete(id);
      writeSuccess(`Deleted connection '${nameOrId}'.`);
    } catch (err) {
      handleError(err, {
        resource: "Connection",
        identifier: nameOrId,
        listCommand: "ixora connections list",
        ...urlContext(cmd),
      });
    }
  });

connectionsCommand
  .command("set-default")
  .argument("<name|id>", "Connection name or UUID")
  .description("Set a connection as the default")
  .action(async (nameOrId: string, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      const id = await resolveConnectionId(client, nameOrId);
      if (id === null) return;
      const conn = await client.auth.connections.setDefault(id);
      writeSuccess(`Default connection set to '${conn.name}' (${conn.id}).`);
    } catch (err) {
      handleError(err, {
        resource: "Connection",
        identifier: nameOrId,
        listCommand: "ixora connections list",
        ...urlContext(cmd),
      });
    }
  });

connectionsCommand
  .command("test")
  .argument("<name|id>", "Connection name or UUID")
  .description("Test a connection (semantic exit code: 0 ok, 1 fail)")
  .action(async (nameOrId: string, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      const id = await resolveConnectionId(client, nameOrId);
      if (id === null) return;
      const result = await client.auth.connections.test(id);
      if (getOutputFormat(cmd) === "json") {
        outputDetail(cmd, result as unknown as Record<string, unknown>, {
          labels: [],
          keys: [],
        });
      }
      if (result.success) {
        writeSuccess(result.message || "Connection successful.");
      } else {
        writeError(result.message || "Connection failed.");
        process.exitCode = 1;
      }
    } catch (err) {
      handleError(err, {
        resource: "Connection",
        identifier: nameOrId,
        listCommand: "ixora connections list",
        ...urlContext(cmd),
      });
    }
  });
