import { Command, InvalidArgumentError } from "commander";
import {
  formatTimestamp,
  isPromptCancellation,
  jsonBody,
  promptSecret,
  readStdinSecret,
} from "../lib/agentos-admin.js";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { ConfigError, handleError } from "../lib/agentos-errors.js";
import {
  askText,
  canPick,
  confirmAction,
  needArgument,
  pickOne,
} from "../lib/agentos-pick.js";
import { PROVIDER_SETTING_NAMES } from "../lib/constants.js";
import {
  getOutputFormat,
  outputList,
  reportMutation,
} from "../lib/agentos-output.js";

// `ixora secrets` (admin) — instance secrets in the instance's vault
// (`/secrets`), exported to the instance's environment at startup when that
// variable is not already set. Values are write-only; nothing reads them back.
// Model provider keys are not secrets: they go to `ixora models providers`.
// Not to be confused with `ixora stack secrets`, which manages the local OS
// keyring.

const SECRET_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;

type JsonObject = Record<string, unknown>;

/** A `GET /secrets` row: metadata only, never the value. */
interface SecretInfo {
  name: string;
  created_at: string | null;
  updated_at: string | null;
}

const NAME_RULE =
  "Use an environment variable name: upper-case letters, digits, and underscores, starting with a letter (e.g. PARALLEL_API_KEY).";

function parseSecretName(value: string): string {
  if (!SECRET_NAME.test(value)) throw new InvalidArgumentError(NAME_RULE);
  return value;
}

/** Model provider settings belong to `ixora models providers`, never the vault. */
function providerRefusal(name: string): string | undefined {
  const provider = PROVIDER_SETTING_NAMES[name];
  return provider
    ? `${name} is a model provider setting and cannot be an instance secret. Add the provider with: ixora models providers add ${provider}`
    : undefined;
}

async function listSecrets(cmd: Command): Promise<SecretInfo[]> {
  return getClient(cmd).request<SecretInfo[]>("GET", "/secrets");
}

/** `set` in a terminal with no name: an existing secret to overwrite, or a new name typed. */
async function chooseSecretName(cmd: Command): Promise<string> {
  const secrets = await listSecrets(cmd);
  const existing =
    secrets.length === 0
      ? null
      : await pickOne<string | null>(
          "Secret to set",
          [
            { name: "New secret", value: null },
            ...secrets.map((s) => ({ name: s.name, value: s.name, description: "Overwrite its value" })),
          ],
          { empty: "" }, // "New secret" is always a choice
        );
  return (
    existing ??
    askText("Secret name (e.g. PARALLEL_API_KEY)", {
      validate: (v) => (SECRET_NAME.test(v) ? (providerRefusal(v) ?? true) : NAME_RULE),
    })
  );
}

export const secretsCommand = new Command("secrets").description(
  "Manage instance secrets such as integration API keys (admin)",
);

secretsCommand
  .command("set")
  .argument(
    "[name]",
    "Environment variable name, e.g. PARALLEL_API_KEY; omit it to choose in a terminal",
    parseSecretName,
  )
  .description("Store a secret in the instance vault (value prompted, or --value-stdin)")
  .option("--value-stdin", "Read the value from stdin instead of prompting")
  .action(async (nameArg: string | undefined, _options, cmd: Command) => {
    try {
      const fromStdin = Boolean(cmd.optsWithGlobals().valueStdin);
      let name: string;
      if (nameArg !== undefined) {
        const refusal = providerRefusal(nameArg);
        if (refusal) throw new ConfigError(refusal);
        name = nameArg;
      } else if (canPick(cmd) && !fromStdin) {
        name = await chooseSecretName(cmd);
      } else {
        throw needArgument("a secret name", "ixora secrets list");
      }
      if (!fromStdin && !process.stdin.isTTY) {
        throw new ConfigError(
          "No terminal to prompt for the value. Pipe it with --value-stdin.",
        );
      }
      const value = fromStdin
        ? await readStdinSecret("--value-stdin")
        : await promptSecret(`Value for ${name}:`);
      await getClient(cmd).request("PUT", `/secrets/${name}`, jsonBody({ value }));
      reportMutation(
        cmd,
        { name, action: "set" },
        `Stored ${name} on ${instanceLabel(cmd)}. Restart the instance to apply it; a variable already set in the instance's environment takes precedence.`,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, urlContext(cmd));
    }
  });

secretsCommand
  .command("list")
  .description("List instance secrets (names only; values are never shown)")
  .action(async (_options, cmd: Command) => {
    try {
      const secrets = await listSecrets(cmd);
      const rows =
        getOutputFormat(cmd) === "table"
          ? secrets.map((s) => ({
              name: s.name,
              created: formatTimestamp(s.created_at),
              updated: formatTimestamp(s.updated_at),
            }))
          : (secrets as unknown as JsonObject[]);
      await outputList(cmd, rows, {
        columns: ["NAME", "CREATED", "UPDATED"],
        keys: ["name", "created", "updated"],
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

secretsCommand
  .command("remove")
  .argument("[name]", "Secret name; omit it to choose in a terminal", parseSecretName)
  .description("Remove a secret from the instance vault")
  .action(async (nameArg: string | undefined, _options, cmd: Command) => {
    let name = nameArg;
    try {
      if (name === undefined) {
        if (!canPick(cmd)) throw needArgument("a secret name", "ixora secrets list");
        const instance = instanceLabel(cmd);
        name = await pickOne(
          "Secret to remove",
          (await listSecrets(cmd)).map((s) => ({ name: s.name, value: s.name })),
          { empty: `No instance secrets on ${instance}. Store one first: ixora secrets set` },
        );
        if (!(await confirmAction(`Remove secret ${name} on ${instance}?`))) {
          process.stderr.write("Nothing changed.\n");
          return;
        }
      }
      await getClient(cmd).request("DELETE", `/secrets/${name}`);
      reportMutation(
        cmd,
        { name, action: "removed" },
        `Removed ${name} on ${instanceLabel(cmd)}. Restart the instance to apply it.`,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, {
        resource: "Secret",
        identifier: name,
        listCommand: "ixora secrets list",
        ...urlContext(cmd),
      });
    }
  });
