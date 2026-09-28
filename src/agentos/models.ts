import { type AgentOSClient, APIError } from "@worksofadam/agentos-sdk";
import chalk from "chalk";
import { Command } from "commander";
import { isPromptCancellation, jsonBody } from "../lib/agentos-admin.js";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { ConfigError, handleError, sanitizeServerMessage } from "../lib/agentos-errors.js";
import { parsePositiveInt } from "../lib/agentos-options.js";
import {
  askText,
  canPick,
  confirmAction,
  needArgument,
  pickOne,
} from "../lib/agentos-pick.js";
import {
  getOutputFormat,
  outputList,
  printJson,
  writeError,
} from "../lib/agentos-output.js";
import type { CatalogModel } from "../lib/agentos-set-model.js";
import { parseModelId } from "../lib/models.js";
import {
  addProviderInteractively,
  type ModelProvider,
  providerHint,
  providersCommand,
  reportRefusal,
} from "./model-providers.js";

// `ixora models` — the instance's model catalog (`/models`): the environment
// entries (the instance defaults and IXORA_MODELS), which only a restart
// changes, plus the models admins add here, which apply on the next request.
// `ixora models default` sets the instance's default model (`/models/default`);
// `ixora models providers` manages the provider sign-ons models use.

/** `POST /models`: the entry, and whether this call added it. */
interface CatalogAddResult extends CatalogModel {
  action: "created" | "unchanged";
}

/** A `GET /models` entry: `default` marks the instance's effective default. */
type ListedModel = CatalogModel & { default: boolean };

/** `GET /models/default`: the effective default, stored (`api`) or from the environment. */
interface DefaultModel {
  model: string;
  source: "api" | "environment";
}

/** `PUT /models/default`: the new default and the one it replaced. */
interface DefaultModelSet extends DefaultModel {
  previous: string;
}

export const modelsCommand = new Command("models").description(
  "Manage the model catalog and model providers",
);

function parseModel(value: string): string {
  const model = value.trim();
  if (!parseModelId(model)) {
    throw new ConfigError(
      `Invalid model '${value}'. Expected provider:model-id (e.g. anthropic:claude-sonnet-4-6).`,
    );
  }
  return model;
}

/** The model-ID part after `provider:` (the platform's allowlist). */
const MODEL_ID_RE = /^[A-Za-z0-9._:/@+-]{1,200}$/;

/**
 * `models add` with no model: choose one of the instance's providers, then
 * type the model ID. The catalog entry is `<provider>:<model-id>`.
 */
async function chooseModel(client: AgentOSClient, instance: string): Promise<string> {
  const providers = (await client.request<ModelProvider[]>("GET", "/model-providers")).filter(
    (p) => p.active,
  );
  let provider = await pickOne(
    "Provider",
    [
      ...providers.map((p) => ({
        name: `${p.name}  ${chalk.dim(providerHint(p))}`,
        value: p.name,
      })),
      {
        name: `Add a provider… ${chalk.dim("(anthropic, openai, google, a custom API provider or an OpenAI-compatible server)")}`,
        value: ADD_PROVIDER,
      },
    ],
    { empty: `No model providers on ${instance}. Add one first: ixora models providers add` },
  );
  let served: string[] = [];
  if (provider === ADD_PROVIDER) {
    const added = await addProviderInteractively(client, instance);
    provider = added.name;
    served = added.served_models ?? [];
  }
  // A server that lists its models offers them; typing another ID stays possible.
  let id: string;
  if (served.length > 0) {
    const picked = await pickOne(
      "Model",
      [...served.map((s) => ({ name: s, value: s })), { name: "Type another model ID", value: TYPE_ID }],
      { empty: "No models" },
    );
    id = picked === TYPE_ID ? await askModelId(provider) : picked;
  } else {
    id = await askModelId(provider);
  }
  return parseModel(`${provider}:${id}`);
}

/** Picker values that are never provider names or model IDs (both refuse NUL). */
const ADD_PROVIDER = "\u0000add-provider";
const TYPE_ID = "\u0000type-id";

async function askModelId(provider: string): Promise<string> {
  return askText(`Model ID (the part after '${provider}:')`, {
    validate: (v) => MODEL_ID_RE.test(v) || "Letters, digits and . _ : / @ + - only, at most 200",
  });
}

/**
 * `models remove` with no model: choose one of the entries added through the
 * API (source api); the environment's entries change only with a restart.
 */
async function chooseAdded(client: AgentOSClient, instance: string): Promise<string> {
  const added = (await client.request<CatalogModel[]>("GET", "/models")).filter(
    (m) => m.source === "api",
  );
  return pickOne(
    "Model",
    added.map((m) => ({ name: m.model, value: m.model })),
    { empty: `No models added through the API on ${instance}. Add one first: ixora models add` },
  );
}

/**
 * The agents a `model_in_use` refusal names. The SDK keeps only the detail
 * ("Model 'x' is set on agents a, b with 'ixora agents set-model'. …"), not
 * the `agents` field, so they are read from it; [] when it is worded otherwise.
 */
function agentsInDetail(detail: string): string[] {
  const names = /set on agents? (.+?) with 'ixora agents set-model'/.exec(detail)?.[1];
  return names ? names.split(/,\s*/).filter(Boolean) : [];
}

modelsCommand
  .command("list")
  .description("List the instance's model catalog")
  .option(
    "--limit <n>",
    "Results per page",
    parsePositiveInt,
    20,
  )
  .option(
    "--page <n>",
    "Page number",
    parsePositiveInt,
    1,
  )
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const models = await getClient(cmd).request<ListedModel[]>("GET", "/models");

      const limit = opts.limit as number;
      const page = opts.page as number;
      const start = (page - 1) * limit;
      const paged = models.slice(start, start + limit);
      const meta = {
        page,
        limit,
        total_pages: Math.ceil(models.length / limit),
        total_count: models.length,
      };

      const rows =
        getOutputFormat(cmd) === "table"
          ? paged.map((m) => ({
              model: m.model,
              source: m.source,
              provider: m.provider_source ?? "missing",
              added_by: m.added_by ?? "",
              default: m.default ? "*" : "",
            }))
          : (paged as unknown as Record<string, unknown>[]);
      await outputList(cmd, rows, {
        columns: ["MODEL", "SOURCE", "PROVIDER", "ADDED BY", "DEFAULT"],
        keys: ["model", "source", "provider", "added_by", "default"],
        hints: { model: { protected: true } },
        meta,
      });
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

modelsCommand
  .command("add")
  .argument(
    "[model]",
    "Model in provider:model-id form (e.g. vllm-lab:meta-llama/Llama-3.1-8B); omit it to choose a provider and type the ID in a terminal",
  )
  .description("Add a model to the instance's catalog; agents can use it at once (admin)")
  .action(async (modelArg: string | undefined, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      let model: string;
      if (modelArg !== undefined) {
        model = parseModel(modelArg);
      } else if (canPick(cmd)) {
        model = await chooseModel(client, instanceLabel(cmd));
      } else {
        throw needArgument("a model as provider:model-id");
      }
      const result = await client.request<CatalogAddResult>(
        "POST",
        "/models",
        jsonBody({ model }),
      );
      if (getOutputFormat(cmd) !== "table") {
        printJson(result);
        return;
      }
      const instance = instanceLabel(cmd);
      if (result.action === "created") {
        process.stdout.write(
          `${chalk.green("✓")} Added ${result.model} to the catalog on ${instance}. Agents can use it now.\n`,
        );
      } else {
        process.stdout.write(
          `${result.model} is already in the catalog on ${instance} (${result.source}).\n`,
        );
      }
      if (result.provider_source === null) {
        process.stdout.write(
          `${chalk.dim(`No '${result.provider}' provider on ${instance} yet. Add it: ixora models providers add ${result.provider}`)}\n`,
        );
      }
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      // A provider added on the way (chooseModel) was refused.
      if (reportRefusal(err)) return;
      if (err instanceof APIError && err.errorId === "model_unavailable") {
        writeError(sanitizeServerMessage(err.message));
        process.exitCode = 1;
        return;
      }
      handleError(err, urlContext(cmd));
    }
  });

modelsCommand
  .command("remove")
  .argument(
    "[model]",
    "Model in provider:model-id form; omit it to choose in a terminal",
  )
  .description("Remove a model you added from the instance's catalog (admin)")
  .action(async (modelArg: string | undefined, _options, cmd: Command) => {
    try {
      const client = getClient(cmd);
      let model: string;
      if (modelArg !== undefined) {
        model = parseModel(modelArg);
      } else if (canPick(cmd)) {
        model = await chooseAdded(client, instanceLabel(cmd));
        if (!(await confirmAction(`Remove ${model} from the catalog on ${instanceLabel(cmd)}?`))) {
          process.stderr.write("Nothing changed.\n");
          return;
        }
      } else {
        throw needArgument("a model as provider:model-id", "ixora models list");
      }
      await client.request("DELETE", `/models/${encodeURIComponent(model)}`);
      if (getOutputFormat(cmd) !== "table") {
        printJson({ removed: model });
        return;
      }
      process.stdout.write(
        `${chalk.green("✓")} Removed ${model} from the catalog on ${instanceLabel(cmd)}\n`,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      // model_not_found, model_from_environment and model_in_use say what to do.
      if (err instanceof APIError && err.errorId && err.status >= 400 && err.status < 500) {
        writeError(sanitizeServerMessage(err.message));
        if (err.errorId === "model_in_use") {
          for (const agent of agentsInDetail(err.message)) {
            process.stderr.write(`  ixora agents set-model ${agent} --clear\n`);
          }
        }
        process.exitCode = 1;
        return;
      }
      handleError(err, urlContext(cmd));
    }
  });

/** agno's admin scope; it holds every other scope. */
const ADMIN_SCOPE = "agent_os:admin";

/** True unless `/auth/me` shows a caller who may not set the default (`config:write`). */
async function callerSetsDefault(client: AgentOSClient): Promise<boolean> {
  try {
    const me = await client.request<{ scopes?: string[] }>("GET", "/auth/me");
    return me.scopes ? me.scopes.includes(ADMIN_SCOPE) || me.scopes.includes("config:write") : true;
  } catch {
    return true; // no /auth/me: the instance decides
  }
}

/** Refusals of `models default` whose detail says what to fix, printed bare. */
const DEFAULT_REFUSALS: ReadonlySet<string> = new Set(["model_not_in_catalog", "model_unavailable"]);

/** `PUT /models/default`; a model outside the catalog is added first (`POST /models`). */
async function setDefault(client: AgentOSClient, model: string): Promise<DefaultModelSet> {
  const put = () =>
    client.request<DefaultModelSet>("PUT", "/models/default", jsonBody({ model }));
  try {
    return await put();
  } catch (err) {
    if (!(err instanceof APIError) || err.errorId !== "model_not_in_catalog") throw err;
  }
  await client.request<CatalogAddResult>("POST", "/models", jsonBody({ model }));
  return put();
}

modelsCommand
  .command("default")
  .argument(
    "[model]",
    "Model in provider:model-id form; omit it to choose from the catalog in a terminal, or to show the default otherwise",
  )
  .option("--clear", "Go back to the instance environment's default")
  .description(
    "Show or set the instance's default model; agents on the default use a new one on their next request (admin to set)",
  )
  .action(async (modelArg: string | undefined, _options, cmd: Command) => {
    const opts = cmd.opts<{ clear?: boolean }>();
    try {
      const client = getClient(cmd);
      const instance = instanceLabel(cmd);
      const table = getOutputFormat(cmd) === "table";

      if (opts.clear) {
        if (modelArg !== undefined) throw new ConfigError("Give a model or --clear, not both.");
        await client.request("DELETE", "/models/default");
        const current = await client.request<DefaultModel>("GET", "/models/default");
        if (!table) {
          printJson(current);
          return;
        }
        process.stdout.write(
          `${chalk.green("✓")} Default model on ${instance} is now ${current.model} (the environment default). Agents on the default use it on their next request.\n`,
        );
        return;
      }

      let model: string;
      if (modelArg !== undefined) {
        model = parseModel(modelArg);
      } else if (canPick(cmd) && (await callerSetsDefault(client))) {
        const models = await client.request<ListedModel[]>("GET", "/models");
        model = await pickOne(
          "Default model",
          models.map((m) => ({
            name: m.default ? `${m.model}  ${chalk.dim("(current default)")}` : m.model,
            value: m.model,
          })),
          {
            empty: `No models in the catalog on ${instance}. Add one first: ixora models add`,
            default: models.find((m) => m.default)?.model,
          },
        );
      } else {
        const current = await client.request<DefaultModel>("GET", "/models/default");
        if (!table) {
          printJson(current);
          return;
        }
        process.stdout.write(`Default model on ${instance}: ${current.model} (${current.source})\n`);
        return;
      }

      // Setting the current default would store it and turn an environment
      // default into a stored one; leave it as it is.
      const current = await client.request<DefaultModel>("GET", "/models/default");
      if (current.model === model) {
        if (!table) {
          printJson(current);
          return;
        }
        process.stdout.write(
          `${model} is already the default model on ${instance} (${current.source}).\n`,
        );
        return;
      }

      const result = await setDefault(client, model);
      if (!table) {
        printJson(result);
        return;
      }
      process.stdout.write(
        `${chalk.green("✓")} Default model on ${instance} is now ${result.model}. Agents on the default use it on their next request.\n`,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      if (err instanceof APIError && DEFAULT_REFUSALS.has(err.errorId ?? "")) {
        writeError(sanitizeServerMessage(err.message));
        process.exitCode = 1;
        return;
      }
      handleError(err, urlContext(cmd));
    }
  });

modelsCommand.addCommand(providersCommand);
