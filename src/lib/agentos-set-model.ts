import { select } from "@inquirer/prompts";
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

interface ModelListClient {
  models: {
    list(): Promise<
      { id?: string | null; provider?: string | null }[]
    >;
  };
}

/**
 * Resolve the model argument for a set-model command. With an argument it's
 * validated as `provider:model-id`; without one a TTY gets a picker over the
 * instance's GET /models catalog. Returns null (with the error already
 * written and exitCode set) when resolution fails.
 */
export async function resolveModelChoice(
  client: ModelListClient,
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

  const models = (await client.models.list()).filter(
    (m): m is { id: string; provider: string } => !!m.id && !!m.provider,
  );
  if (!models.length) {
    writeError(
      "No models reported by this instance. Pass a model explicitly (provider:model-id).",
    );
    process.exitCode = 1;
    return null;
  }

  // GET /models reports the display provider (e.g. "Anthropic"); Agno's model
  // factory expects the lowercase prefix ("anthropic:...").
  const choices = models.map((m) => `${m.provider.toLowerCase()}:${m.id}`);
  return await select<string>({
    message: "Select a model",
    choices: choices.map((value) => ({ name: value, value })),
  });
}
