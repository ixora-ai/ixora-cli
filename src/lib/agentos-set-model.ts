import type { AgentOSClient } from "@worksofadam/agentos-sdk";
import chalk from "chalk";
import type { Command } from "commander";
import { parseModelId } from "./models.js";
import { instanceLabel } from "./agentos-client.js";
import { writeError } from "./agentos-output.js";
import { canPick, needArgument, pickOne, type PickChoice } from "./agentos-pick.js";

/**
 * `PUT /agents/{id}/model` and `PATCH /teams/{id}/model` 400 refusals
 * (`error_id`) whose message says what to fix: a model outside the catalog
 * (the message names `ixora models add`), or one that cannot be built.
 */
export const MODEL_REFUSALS: ReadonlySet<string> = new Set([
  "model_not_in_catalog",
  "model_unavailable",
]);

/** Response shape of PATCH /teams/{id}/model (a live, in-memory switch). */
export interface SetModelResponse {
  component_id: string;
  member_id?: string;
  model: { id: string; provider: string };
}

/** Which rule picked an agent's model: its override, its manifest preference, or the instance default. */
export type ModelRule = "override" | "manifest" | "default";

/** Response shape of PUT /agents/{id}/model (a persistent override; `{"model": null}` clears it). */
export interface ModelWiring {
  model: string | null;
  rule: ModelRule;
}

export function modelRuleLabel(rule: ModelRule): string {
  if (rule === "override") return "override";
  if (rule === "manifest") return "manifest preference";
  return "instance default";
}

/** A `GET /models` entry: one model of the instance's catalog. */
export interface CatalogModel {
  /** `provider:model-id`, the value `--model`, `set-model` and `models add|remove` take. */
  model: string;
  provider: string;
  id: string;
  /** `environment`: the instance defaults and IXORA_MODELS; `api`: added with `ixora models add`. */
  source: "environment" | "api";
  /** Where the prefix's provider comes from; null when the instance has none. */
  provider_source: "api" | "environment" | "agno" | null;
  added_by: string | null;
  added_at: string | null;
}

/**
 * Resolve the model argument for a set-model command. With an argument it's
 * validated as `provider:model-id` (returns null, error written and exit 1,
 * when it is not). Without one, a terminal with table output picks from the
 * instance's GET /models catalog; otherwise it throws `needArgument`.
 */
export async function resolveModelChoice(
  cmd: Command,
  client: AgentOSClient,
  modelArg: string | undefined,
): Promise<string | null> {
  const arg = modelArg?.trim();
  if (arg) {
    if (!parseModelId(arg)) {
      writeError(
        `Invalid model '${arg}'. Expected provider:model-id (e.g. anthropic:claude-sonnet-4-6).`,
      );
      process.exitCode = 1;
      return null;
    }
    return arg;
  }
  if (!canPick(cmd)) throw needArgument("a model as provider:model-id", "ixora models list");

  const models = await client.request<CatalogModel[]>("GET", "/models");
  return pickOne(
    "Model",
    models.map((m) => ({ name: m.model, value: m.model })),
    { empty: `No models in the catalog on ${instanceLabel(cmd)}. Add one first: ixora models add` },
  );
}

/** Picker choices for agents or teams from their list endpoint: the id, with the name dimmed when it differs. */
export function componentChoices(
  items: Array<{ id?: string | null; name?: string | null }>,
): Array<PickChoice<string>> {
  return items.flatMap((item) =>
    item.id
      ? [
          {
            name: item.name && item.name !== item.id ? `${item.id}  ${chalk.dim(item.name)}` : item.id,
            value: item.id,
          },
        ]
      : [],
  );
}
