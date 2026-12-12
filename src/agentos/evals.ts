import { parseNonNegativeInt, parsePositiveInt, parseThreshold } from "../lib/agentos-options.js";
import { Command, Option } from "commander";
import { getClient, instanceLabel, urlContext } from "../lib/agentos-client.js";
import { handleError } from "../lib/agentos-errors.js";
import {
  getOutputFormat,
  outputDetail,
  outputList,
  writeSuccess,
  writeWarning,
} from "../lib/agentos-output.js";
import { isPromptCancellation } from "../lib/agentos-admin.js";
import type { AgentOSClient } from "@ibm/agentos-sdk";
import { ago, PICK_LIMIT, pageChoices, pickArgument } from "../lib/agentos-pick.js";

const EVAL_TYPES = [
  "accuracy",
  "agent_as_judge",
  "performance",
  "reliability",
] as const;
type EvalType = (typeof EVAL_TYPES)[number];

/** Types whose result comes from a judge model call rather than the run itself. */
const SCORED_EVAL_TYPES: ReadonlySet<string> = new Set([
  "accuracy",
  "agent_as_judge",
]);

const SCORING_STRATEGIES = ["numeric", "binary"] as const;

/**
 * Project an EvalSchema into the flat record the `get`/`run` tables render.
 *
 * The API exposes no top-level input/output/expected_output/score. Accuracy
 * keeps input and expected_output in `eval_input`; every scored type keeps
 * the per-iteration results (input, output, expected_output|criteria, score)
 * in `eval_data.results[]` with the aggregate in `eval_data.avg_score`; and
 * reliability reports `eval_status` plus the tool-call lists. The POST
 * /eval-runs response omits `eval_input`, so `results[0]` is the fallback.
 * Reliability and performance runs store no input anywhere, so Input stays
 * blank for those types.
 */
export function flattenEvalRun(
  e: Record<string, unknown>,
): Record<string, unknown> {
  const evalInput = (e.eval_input ?? {}) as Record<string, unknown>;
  const evalData = (e.eval_data ?? {}) as Record<string, unknown>;
  const first = (
    Array.isArray(evalData.results) ? (evalData.results[0] ?? {}) : {}
  ) as Record<string, unknown>;
  return {
    id: e.id ?? "",
    name: e.name ?? "",
    eval_type: e.eval_type ?? "",
    agent_id: e.agent_id ?? "",
    team_id: e.team_id ?? "",
    model_id: e.model_id ?? "",
    user_id: e.user_id ?? "",
    input: evalInput.input ?? first.input ?? "",
    output: first.output ?? "",
    expected_output: evalInput.expected_output ?? first.expected_output ?? "",
    score: evalData.avg_score ?? "",
    eval_status: evalData.eval_status ?? "",
    passed_tool_calls: evalData.passed_tool_calls ?? "",
    failed_tool_calls: evalData.failed_tool_calls ?? "",
    created_at: e.created_at ?? "",
  };
}

const EVAL_DETAIL = {
  labels: [
    "ID",
    "Name",
    "Eval Type",
    "Agent ID",
    "Team ID",
    "Model ID",
    "Owner",
    "Input",
    "Output",
    "Expected Output",
    "Score",
    "Eval Status",
    "Passed Tool Calls",
    "Failed Tool Calls",
    "Created At",
  ],
  keys: [
    "id",
    "name",
    "eval_type",
    "agent_id",
    "team_id",
    "model_id",
    "user_id",
    "input",
    "output",
    "expected_output",
    "score",
    "eval_status",
    "passed_tool_calls",
    "failed_tool_calls",
    "created_at",
  ],
};

export const evalsCommand = new Command("evals").description(
  "Manage eval runs",
);

evalsCommand
  .command("list")
  .description("List eval runs")
  .option("--agent-id <id>", "Filter by agent ID")
  .option("--team-id <id>", "Filter by team ID")
  .option("--workflow-id <id>", "Filter by workflow ID")
  .option("--model-id <id>", "Filter by model ID")
  .option("--type <type>", "Filter by eval type")
  .option(
    "--limit <n>",
    "Results per page",
    parsePositiveInt,
    20,
  )
  .option("--page <n>", "Page number", parsePositiveInt, 1)
  .option("--sort-by <field>", "Sort field")
  .addOption(
    new Option("--sort-order <order>", "Sort order").choices(["asc", "desc"]),
  )
  .option("--db-id <id>", "Database ID")
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      const result = await client.evals.list({
        agentId: opts.agentId,
        teamId: opts.teamId,
        workflowId: opts.workflowId,
        modelId: opts.modelId,
        type: opts.type,
        page: opts.page,
        limit: opts.limit,
        sortBy: opts.sortBy,
        sortOrder: opts.sortOrder,
        dbId: opts.dbId,
      });

      const data = (result as Record<string, unknown>).data as Record<
        string,
        unknown
      >[];
      const meta = (result as Record<string, unknown>).meta as
        | {
            page: number;
            limit: number;
            total_pages: number;
            total_count: number;
          }
        | undefined;

      await outputList(
        cmd,
        data,
        {
          columns: [
            "ID",
            "NAME",
            "EVAL_TYPE",
            "AGENT_ID",
            "OWNER",
            "CREATED_AT",
          ],
          keys: [
            "id",
            "name",
            "eval_type",
            "agent_id",
            "user_id",
            "created_at",
          ],
          meta,
        },
      );
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

evalsCommand
  .command("get")
  .argument("[eval_run_id]", "Eval run ID; omit it to choose in a terminal")
  .description("Get eval run details")
  .option("--db-id <id>", "Database ID")
  .action(async (evalRunId: string | undefined, _options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const client = getClient(cmd);
      evalRunId ??= await chooseEvalRun(cmd, client, opts.dbId);
      const result = await client.evals.get(evalRunId, { dbId: opts.dbId });

      const format = getOutputFormat(cmd);
      if (format === "json") {
        outputDetail(cmd, result as Record<string, unknown>, {
          labels: [],
          keys: [],
        });
        return;
      }

      outputDetail(
        cmd,
        flattenEvalRun(result as Record<string, unknown>),
        EVAL_DETAIL,
      );
    } catch (err) {
      if (isPromptCancellation(err)) throw err;
      handleError(err, {
        resource: "Eval run",
        identifier: evalRunId,
        listCommand: "ixora evals list",
        ...urlContext(cmd),
      });
    }
  });

evalsCommand
  .command("run")
  .description(
    "Create and run an eval synchronously (may take 30+s for LLM-judge evals)",
  )
  .option("--agent-id <id>", "Agent to evaluate (mutex with --team-id)")
  .option("--team-id <id>", "Team to evaluate (mutex with --agent-id)")
  .requiredOption(
    "--eval-type <type>",
    `One of: ${EVAL_TYPES.join("|")}`,
  )
  .requiredOption("--input <text>", "Input prompt for the evaluation")
  .option(
    "--expected-output <text>",
    "Required for --eval-type accuracy",
  )
  .option(
    "--criteria <text>",
    "Required for --eval-type agent_as_judge",
  )
  .option(
    "--expected-tool-calls <csv>",
    "Required for --eval-type reliability (comma-separated tool names)",
  )
  .option("--model-id <id>", "Model ID to use for evaluation")
  .option("--model-provider <name>", "Model provider name")
  .option(
    "--scoring-strategy <s>",
    `Scoring strategy: ${SCORING_STRATEGIES.join("|")} (default: binary)`,
  )
  .option(
    "--threshold <n>",
    "Score threshold, an integer from 1 to 10, only with numeric scoring",
    parseThreshold,
  )
  .option(
    "--warmup-runs <n>",
    "Number of warmup runs before measuring",
    parseNonNegativeInt,
  )
  .option("--db-id <id>", "Database ID")
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();

      const hasAgent = Boolean(opts.agentId);
      const hasTeam = Boolean(opts.teamId);
      if (hasAgent === hasTeam) {
        cmd.error(
          "Exactly one of --agent-id or --team-id is required",
        );
      }

      const evalType = opts.evalType as string;
      if (!(EVAL_TYPES as readonly string[]).includes(evalType)) {
        cmd.error(
          `--eval-type must be one of: ${EVAL_TYPES.join(", ")}`,
        );
      }

      if (
        opts.scoringStrategy &&
        !(SCORING_STRATEGIES as readonly string[]).includes(
          opts.scoringStrategy as string,
        )
      ) {
        cmd.error(
          `--scoring-strategy must be one of: ${SCORING_STRATEGIES.join(", ")}`,
        );
      }

      if (evalType === "accuracy" && !opts.expectedOutput) {
        cmd.error("--expected-output is required for --eval-type accuracy");
      }
      if (evalType === "agent_as_judge" && !opts.criteria) {
        cmd.error("--criteria is required for --eval-type agent_as_judge");
      }
      if (evalType === "reliability" && !opts.expectedToolCalls) {
        cmd.error(
          "--expected-tool-calls is required for --eval-type reliability",
        );
      }
      // The server ignores either flag on its own (see below), so a lone one
      // is a silent no-op — reject it client-side instead.
      if (Boolean(opts.modelId) !== Boolean(opts.modelProvider)) {
        cmd.error("--model-id and --model-provider must be given together");
      }

      const expectedToolCalls = opts.expectedToolCalls
        ? String(opts.expectedToolCalls)
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;

      const client = getClient(cmd);

      // agno builds the judge model only when BOTH model_id and
      // model_provider are in the request; otherwise AccuracyEval /
      // AgentAsJudgeEval fall back to an OpenAI default whose failure the
      // server logs and swallows (the run is stored with `results: []`).
      // Default both from the evaluated component's own model: sent back
      // verbatim, the router keeps the configured model instance instead of
      // constructing a new one, so the judge runs on the instance's provider.
      let modelId = opts.modelId as string | undefined;
      let modelProvider = opts.modelProvider as string | undefined;
      if (!modelId) {
        const component = opts.agentId
          ? await client.agents.get(opts.agentId as string)
          : await client.teams.get(opts.teamId as string);
        const model = component.model;
        if (model?.model && model?.provider) {
          modelId = model.model;
          modelProvider = model.provider;
        }
      }

      // NOTE: We bypass `client.evals.create()` because the SDK
      // (v0.6.0) double-stringifies the body — it calls
      // `JSON.stringify(body)` inside the resource method, then the
      // shared transport stringifies again, so the server receives a
      // JSON string instead of an object and rejects with 422.
      // Calling `client.request()` with a raw object stringifies once.
      const body: Record<string, unknown> = {
        eval_type: evalType,
        input: opts.input,
      };
      if (opts.agentId) body.agent_id = opts.agentId;
      if (opts.teamId) body.team_id = opts.teamId;
      if (modelId) body.model_id = modelId;
      if (modelProvider) body.model_provider = modelProvider;
      if (opts.expectedOutput) body.expected_output = opts.expectedOutput;
      if (opts.criteria) body.criteria = opts.criteria;
      if (expectedToolCalls) body.expected_tool_calls = expectedToolCalls;
      if (opts.scoringStrategy) body.scoring_strategy = opts.scoringStrategy;
      if (opts.threshold !== undefined) body.threshold = opts.threshold;
      if (opts.warmupRuns !== undefined) body.warmup_runs = opts.warmupRuns;

      const params = new URLSearchParams();
      if (opts.dbId) params.append("db_id", String(opts.dbId));
      const qs = params.toString();
      const path = qs ? `/eval-runs?${qs}` : "/eval-runs";

      const result = (await client.request<unknown>("POST", path, {
        body: body as unknown as BodyInit,
        headers: { "Content-Type": "application/json" },
      })) as Record<string, unknown>;

      const format = getOutputFormat(cmd);
      if (format === "json") {
        outputDetail(cmd, result, { labels: [], keys: [] });
      } else {
        outputDetail(cmd, flattenEvalRun(result), EVAL_DETAIL);
      }

      // A scored run with no per-iteration result means every judge call
      // failed: agno logs the error and stores the run anyway, so the empty
      // list is the only client-visible trace. Don't let it read as success.
      const results = (result?.eval_data as Record<string, unknown> | undefined)
        ?.results;
      if (
        SCORED_EVAL_TYPES.has(evalType) &&
        Array.isArray(results) &&
        results.length === 0
      ) {
        writeWarning(
          `The judge model returned no score (the server logged the error and stored the run without results). Inspect the judge's run with \`ixora traces list --limit 2\`.`,
        );
      }
    } catch (err) {
      // The most common 404 here is the agent/team the eval points at, not
      // the eval itself. Surface whichever the user provided so the hint
      // pulls them straight to the right list.
      const opts = cmd.optsWithGlobals();
      const hasAgent = Boolean(opts.agentId);
      handleError(err, {
        resource: hasAgent ? "Agent" : "Team",
        identifier: hasAgent
          ? (opts.agentId as string)
          : (opts.teamId as string),
        listCommand: hasAgent ? "ixora agents list" : "ixora teams list",
        ...urlContext(cmd),
      });
    }
  });

evalsCommand
  .command("delete")
  .description("Delete eval runs")
  .requiredOption(
    "--ids <ids>",
    "Comma-separated eval run IDs to delete (required)",
  )
  .option("--db-id <id>", "Database ID")
  .action(async (_options, cmd) => {
    try {
      const opts = cmd.optsWithGlobals();
      const parsedIds = (opts.ids as string)
        .split(",")
        .map((id: string) => id.trim());

      const client = getClient(cmd);
      await client.evals.delete({ ids: parsedIds, dbId: opts.dbId });
      writeSuccess("Eval runs deleted.");
    } catch (err) {
      handleError(err, urlContext(cmd));
    }
  });

/** `get` with no eval_run_id: choose from the latest eval runs. */
function chooseEvalRun(cmd: Command, client: AgentOSClient, dbId?: string): Promise<string> {
  return pickArgument(cmd, {
    what: "an eval run ID",
    listCommand: "ixora evals list",
    message: "Eval run",
    empty: `No eval runs on ${instanceLabel(cmd)} yet.`,
    load: async () =>
      pageChoices(await client.evals.list({ limit: PICK_LIMIT, dbId }), "id", (e) => ({
        label: e.name,
        details: [e.eval_type, e.agent_id ?? e.team_id ?? e.workflow_id, ago(e.created_at)],
      })),
  });
}
