import { select } from "@inquirer/prompts";
import type { AgentOSClient } from "@worksofadam/agentos-sdk";
import { parseModelId } from "./models.js";
import { writeError } from "./agentos-output.js";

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
 * validated as `provider:model-id`; without one a TTY gets a picker over the
 * instance's GET /models catalog. Returns null (with the error already
 * written and exitCode set) when resolution fails.
 */
export async function resolveModelChoice(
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

  if (!process.stdin.isTTY) {
    writeError(
      "Model required in non-interactive mode (e.g. anthropic:claude-sonnet-4-6).",
    );
    process.exitCode = 1;
    return null;
  }

  const models = await client.request<CatalogModel[]>("GET", "/models");
  if (!models.length) {
    writeError(
      "No models reported by this instance. Pass a model explicitly (provider:model-id).",
    );
    process.exitCode = 1;
    return null;
  }

  return await select<string>({
    message: "Select a model",
    choices: models.map((m) => ({ name: m.model, value: m.model })),
  });
}
