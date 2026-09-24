import type { AgentOSClient } from "@worksofadam/agentos-sdk";
import { clientForContext } from "./agentos-client.js";
import { resolveAgentOSTarget } from "./agentos-resolver.js";
import { getActiveLeaderModel, getActiveTeamModel } from "./models.js";

/** Which default a `stack models set` invocation changed. */
export type ModelScope = "agent" | "team" | "leader";

export interface LiveApplyResult {
  /** True when a single local stack was reachable and PATCHes were attempted. */
  applied: boolean;
  leaders: number;
  members: number;
}

const EMPTY: LiveApplyResult = {
  applied: false,
  leaders: 0,
  members: 0,
};

/** PATCH one team's leader or member model, swallowing errors (e.g. a
 * DB-backed team returns 404 — it rebuilds per request and isn't code-defined). */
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
 * so team leaders and members take it without a restart. Explicit overrides are
 * respected because the per-role value is read back from the env we just wrote
 * (getActive* inherit the base when their override is unset). Standalone agents
 * have no runtime-only model switch (`PUT /agents/{id}/model` persists a
 * per-agent override), so they pick up a base change on restart.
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
    client = clientForContext(ctx);
  } catch {
    return EMPTY;
  }

  const result: LiveApplyResult = {
    applied: true,
    leaders: 0,
    members: 0,
  };
  try {
    const teams = await client.teams.list();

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
