import { type AgentOSClient, APIError } from "@worksofadam/agentos-sdk";
import chalk from "chalk";
import { Command } from "commander";
import { isPromptCancellation, jsonBody } from "../lib/agentos-admin.js";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { ConfigError, handleError } from "../lib/agentos-errors.js";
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
import { type ModelProvider, providerHint, providersCommand } from "./model-providers.js";

// `ixora models` — the instance's model catalog (`/models`): the environment
// entries (the instance defaults and IXORA_MODELS), which only a restart
// changes, plus the models admins add here, which apply on the next request.
// `ixora models providers` manages the provider sign-ons those models use.

/** `POST /models`: the entry, and whether this call added it. */
interface CatalogAddResult extends CatalogModel {
  action: "created" | "unchanged";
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
  const provider = await pickOne(
    "Provider",
    providers.map((p) => ({
      name: `${p.name}  ${chalk.dim(providerHint(p))}`,
      value: p.name,
    })),
    { empty: `No model providers on ${instance}. Add one first: ixora models providers add` },
  );
  const id = await askText(`Model ID (the part after '${provider}:')`, {
    validate: (v) => MODEL_ID_RE.test(v) || "Letters, digits and . _ : / @ + - only, at most 200",
  });
  return parseModel(`${provider}:${id}`);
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
      const models = await getClient(cmd).request<CatalogModel[]>("GET", "/models");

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
            }))
          : (paged as unknown as Record<string, unknown>[]);
      await outputList(cmd, rows, {
        columns: ["MODEL", "SOURCE", "PROVIDER", "ADDED BY"],
        keys: ["model", "source", "provider", "added_by"],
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
      if (err instanceof APIError && err.errorId === "model_unavailable") {
        writeError(err.message);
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
        writeError(err.message);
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

modelsCommand.addCommand(providersCommand);
