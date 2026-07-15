import { AgentOSClient } from "@worksofadam/agentos-sdk";
import { resolveAgentOSTarget } from "./agentos-resolver.js";
import { getActiveAgentModel, getActiveLeaderModel, getActiveTeamModel } from "./models.js";

/** Which default a `stack models set` invocation changed. */
export type ModelScope = "agent" | "team" | "leader";

export interface LiveApplyResult {
  /** True when a single local stack was reachable and PATCHes were attempted. */
  applied: boolean;
  agents: number;
  leaders: number;
  members: number;
}

const EMPTY: LiveApplyResult = {
  applied: false,
  agents: 0,
  leaders: 0,
  members: 0,
};

/** PATCH one component's model, swallowing errors (e.g. a builder/DB-backed
 * agent returns 404 — it rebuilds per request and isn't code-defined). */
async function patchModel(
  client: AgentOSClient,
  path: string,
  body: Record<string, string>,
): Promise<boolean> {
  try {
    // Raw object — the SDK's request() stringifies the body itself (passing a
    // string double-encodes → 422; matches teams.ts set-model).
    await client.request("PATCH", path, {
      body: body as unknown as BodyInit,
      headers: { "Content-Type": "application/json" },
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Best-effort: push a just-persisted model default to the running local stack
 * so it takes effect without a restart. Mirrors what a restart would resolve —
 * standalone agents plus the leaders/members that inherit follow the base;
 * explicit overrides are respected because the per-role value is read back from
 * the env we just wrote (getActive* inherit the base when their override is
 * unset).
 *
 * Returns `applied: false` (caller falls back to the restart hint) when no
 * single managed local stack is running — not installed, stopped, ambiguous
 * (2+ instances), or the only target is external/workspace. Never throws.
 */
export async function applyModelLive(scope: ModelScope): Promise<LiveApplyResult> {
  let client: AgentOSClient;
  try {
    const ctx = await resolveAgentOSTarget({});
    // Only a managed compose stack reads ~/.ixora/.env — never live-apply the
    // local env change to an external/workspace instance.
    if (ctx.kind !== "stack") return EMPTY;
    client = new AgentOSClient({
      baseUrl: ctx.baseUrl,
      apiKey: ctx.securityKey,
      timeout: ctx.timeout * 1000,
    });
  } catch {
    return EMPTY;
  }

  const result: LiveApplyResult = {
    applied: true,
    agents: 0,
    leaders: 0,
    members: 0,
  };
  try {
    // A base change moves every standalone agent.
    if (scope === "agent") {
      const agentModel = getActiveAgentModel();
      for (const agent of await client.agents.list()) {
        if (
          agent.id &&
          (await patchModel(client, `/agents/${encodeURIComponent(agent.id)}/model`, {
            model: agentModel,
          }))
        ) {
          result.agents++;
        }
      }
    }

    const teams =
      scope === "agent" || scope === "leader" || scope === "team"
        ? await client.teams.list()
        : [];

    // Leaders follow their resolved value when the base or the leader override changed.
    if (scope === "agent" || scope === "leader") {
      const leaderModel = getActiveLeaderModel();
      for (const team of teams) {
        if (
          team.id &&
          (await patchModel(client, `/teams/${encodeURIComponent(team.id)}/model`, {
            model: leaderModel,
          }))
        ) {
          result.leaders++;
        }
      }
    }

    // Members follow their resolved value when the base or the member override changed.
    if (scope === "agent" || scope === "team") {
      const memberModel = getActiveTeamModel();
      for (const team of teams) {
        if (!team.id) continue;
        const full = await client.teams.get(team.id);
        for (const member of full.members ?? []) {
          if (
            member?.id &&
            (await patchModel(client, `/teams/${encodeURIComponent(team.id)}/model`, {
              model: memberModel,
              member_id: member.id,
            }))
          ) {
            result.members++;
          }
        }
      }
    }
  } catch {
    // Partial failure mid-enumeration: keep applied=true and report what landed
    // — the persisted env change reconciles the rest on the next restart.
  }
  return result;
}
