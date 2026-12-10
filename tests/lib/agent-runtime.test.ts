import { describe, expect, it } from "vitest";

import type { ApplyResponse, ManifestSource } from "../../src/lib/agent-manifest.js";
import type { ConnectionView } from "../../src/lib/connection-document.js";
import {
  columns,
  connectionChoices,
  formatFindings,
  formatManifestReport,
  runtimeDetail,
  type AgentRuntime,
} from "../../src/lib/agent-runtime.js";

function response(patch: Partial<ApplyResponse>): ApplyResponse {
  return {
    agent_id: "order-holds",
    action: "updated",
    version: 4,
    previous_version: 3,
    source: TAG,
    previous_source: { ref: "v1.0.0", commit: "9a1b2c3", dirty: false },
    changes: [],
    warnings: [],
    findings: [],
    checks: [],
    suggested_requires: {},
    references: [],
    skills: [],
    toolkits: [],
    sources: [],
    lends: [],
    ...patch,
  };
}

const TAG: ManifestSource = { ref: "v1.1.0", commit: "3f9c2e1", dirty: false };
const BRANCH: ManifestSource = { ref: "main", commit: "3f9c2e1", dirty: false };
const DIRTY: ManifestSource = { ...TAG, dirty: true };
const OUTSIDE_GIT: ManifestSource = { ref: null, commit: null, dirty: false };
const NONE = new Map<string, string>();

describe("columns / connectionChoices", () => {
  it("aligns cells two spaces apart without trailing spaces", () => {
    expect(columns([["A", "BB", "C"], ["AAA", "", ""]])).toEqual(["A    BB  C", "AAA"]);
  });

  it("shows each connection's name, type, scope and target, and chooses it by id", () => {
    const view = (id: string, name: string, type: string, scope: string, document: Record<string, unknown>) =>
      ({ id, name, type, scope, document }) as unknown as ConnectionView;
    const choices = connectionChoices([
      view("1", "devuser@acmedev", "ibmi", "personal", { host: "acmedev.example.com", user: "DEVUSER" }),
      view("2", "crm_ro", "postgres", "instance", { host: "db", user: "crm_ro", database: "crm" }),
    ]);
    expect(choices).toEqual([
      { name: "devuser@acmedev  ibmi      personal  DEVUSER@acmedev.example.com", value: "1" },
      { name: "crm_ro           postgres  instance  crm_ro@db/crm", value: "2" },
    ]);
  });
});

describe("formatFindings", () => {
  it("prints the fix for a missing authority and flags what could not be checked", () => {
    const lines = formatFindings(
      [
        { slot: "inspect", kind: "object", target: "ORDLIB/ORDHDR", required: "*USE", status: "ok", fix: null },
        {
          slot: "inspect",
          kind: "object",
          target: "ORDLIB/ORDDTL",
          required: "*USE",
          status: "missing",
          fix: "GRTOBJAUT OBJ(ORDLIB/ORDDTL) OBJTYPE(*FILE) USER(OHINSPECT) AUT(*USE)",
        },
        { slot: "release", kind: "special", target: "*JOBCTL", required: "", status: "missing", fix: null },
        { slot: "release", kind: "sql_privilege", target: "PROCEDURE ORDLIB.RELEASE_HOLD", required: "EXECUTE", status: "unknown", fix: null },
      ],
      new Map([["inspect", "ohinspect@acmeprod"]]),
    );
    expect(lines).toEqual([
      "  ohinspect@acmeprod lacks ORDLIB/ORDDTL *USE. Run:",
      "    GRTOBJAUT OBJ(ORDLIB/ORDDTL) OBJTYPE(*FILE) USER(OHINSPECT) AUT(*USE)",
      "  source release lacks *JOBCTL.",
      "  source release: could not check PROCEDURE ORDLIB.RELEASE_HOLD EXECUTE",
    ]);
  });
});

describe("formatManifestReport", () => {
  it("J4: an authority change names the connection that lacks it and the grant", () => {
    const lines = formatManifestReport(
      response({
        changes: [{ class: "authority", summary: "+ ORDLIB/ORDDTL *USE for inspect" }],
        findings: [
          {
            slot: "inspect",
            kind: "object",
            target: "ORDLIB/ORDDTL",
            required: "*USE",
            status: "missing",
            fix: "GRTOBJAUT OBJ(ORDLIB/ORDDTL) OBJTYPE(*FILE) USER(OHINSPECT) AUT(*USE)",
          },
        ],
      }),
      { mode: "apply", instance: "prod", connections: new Map([["inspect", "ohinspect@acmeprod"]]) },
    );
    expect(lines).toEqual([
      "Applied order-holds version 4 (v1.1.0@3f9c2e1) on prod",
      "  authority  + ORDLIB/ORDDTL *USE for inspect",
      "  ohinspect@acmeprod lacks ORDLIB/ORDDTL *USE. Run:",
      "    GRTOBJAUT OBJ(ORDLIB/ORDDTL) OBJTYPE(*FILE) USER(OHINSPECT) AUT(*USE)",
    ]);
  });

  it("J4: diff heads the changes with instance, current version and source", () => {
    const diff = (source: ManifestSource, patch: Partial<ApplyResponse>) =>
      formatManifestReport(response({ version: null, source, ...patch }), {
        mode: "diff",
        instance: "prod",
        connections: NONE,
      });
    expect(diff(DIRTY, { changes: [{ class: "content", summary: "instructions.md ~2 lines" }] })).toEqual([
      "order-holds on prod: version 3 (v1.0.0@9a1b2c3) → v1.1.0@3f9c2e1, dirty",
      "  content    instructions.md ~2 lines",
    ]);
    expect(
      diff(TAG, {
        changes: [
          { class: "surface", summary: "+ line_items (inspect)" },
          { class: "authority", summary: "+ ORDLIB/ORDDTL *FILE *USE → inspect" },
        ],
        checks: [
          { tool: "line_items", source: "inspect", level: "warning", message: "ORDLIB.ORDDTL is not declared" },
          { tool: null, source: "release", level: "note", message: "release's tools were not checked" },
        ],
      }),
    ).toEqual([
      "order-holds on prod: version 3 (v1.0.0@9a1b2c3) → v1.1.0@3f9c2e1",
      "  surface    + line_items (inspect)",
      "  authority  + ORDLIB/ORDDTL *FILE *USE → inspect",
      "  warning    line_items: ORDLIB.ORDDTL is not declared",
      "  note       release's tools were not checked",
    ]);
    expect(diff(TAG, { action: "unchanged", version: 3, previous_source: TAG })).toEqual([
      "order-holds on prod: version 3 (v1.1.0@3f9c2e1) → v1.1.0@3f9c2e1",
      "  no changes",
    ]);
    expect(diff(TAG, { previous_source: OUTSIDE_GIT })[0]).toBe(
      "order-holds on prod: version 3 → v1.1.0@3f9c2e1",
    );
    expect(
      diff(OUTSIDE_GIT, { action: "created", previous_version: null, previous_source: null }),
    ).toEqual(["order-holds on prod: new agent → files outside git"]);
  });

  it("reports an unchanged apply with its version's source, and marks a dirty or missing source", () => {
    const apply = (patch: Partial<ApplyResponse>) =>
      formatManifestReport(response(patch), { mode: "apply", instance: "prod", connections: NONE });
    expect(apply({ action: "unchanged", version: 3, source: BRANCH })).toEqual([
      "order-holds unchanged at version 3 (main@3f9c2e1) on prod",
    ]);
    expect(apply({ source: DIRTY })[0]).toBe("Applied order-holds version 4 (v1.1.0@3f9c2e1, dirty) on prod");
    expect(apply({ source: OUTSIDE_GIT })[0]).toBe("Applied order-holds version 4 on prod");
  });

  it("names each skill's and toolkit's resolved scope, and each toolkit's host, after the changes, even when nothing changed", () => {
    const skills = [
      { name: "ibmi", version: 1, scope: "builtin" as const, owner: null },
      { name: "shop-rules", version: 2, scope: "instance" as const, owner: null },
      { name: "ops-runbook", version: 4, scope: "personal" as const, owner: "alice" },
    ];
    const toolkits = [
      { name: "web", scope: "builtin" as const, owner: null, host: "search.parallel.ai" },
      { name: "jira", scope: "instance" as const, owner: null, host: "jira.acmedev.example" },
      { name: "github", scope: "personal" as const, owner: "alice", host: "api.githubcopilot.com" },
    ];
    const listed = [
      "  skill      ibmi (builtin) v1",
      "  skill      shop-rules (instance) v2",
      "  skill      ops-runbook (personal: alice) v4",
      "  toolkit    web (builtin) sends data to search.parallel.ai, outside this instance",
      "  toolkit    jira (instance) sends data to jira.acmedev.example, outside this instance",
      "  toolkit    github (personal: alice) sends data to api.githubcopilot.com, outside this instance",
    ];
    expect(
      formatManifestReport(
        response({ skills, toolkits, changes: [{ class: "surface", summary: "+ toolkit github" }] }),
        { mode: "apply", instance: "prod", connections: NONE },
      ),
    ).toEqual([
      "Applied order-holds version 4 (v1.1.0@3f9c2e1) on prod",
      "  surface    + toolkit github",
      ...listed,
    ]);
    expect(
      formatManifestReport(
        response({ skills, toolkits, action: "unchanged", version: 3, previous_source: TAG }),
        { mode: "diff", instance: "prod", connections: NONE },
      ),
    ).toEqual(["order-holds on prod: version 3 (v1.1.0@3f9c2e1) → v1.1.0@3f9c2e1", "  no changes", ...listed]);
    expect(
      formatManifestReport(response({ skills, toolkits, action: "unchanged", version: 3 }), {
        mode: "apply",
        instance: "prod",
        connections: NONE,
      }).slice(1),
    ).toEqual(listed);
  });

  it("prints the *ALLOBJ note among the checks", () => {
    const note =
      "source 'system' was checked as DEVUSER (devuser@acmedev), which has *ALLOBJ: every object check passes, so these findings say nothing about least privilege. Check it under a profile without *ALLOBJ.";
    const lines = formatManifestReport(
      response({ checks: [{ tool: null, source: "system", level: "note", message: note }] }),
      { mode: "diff", instance: "local", connections: NONE },
    );
    expect(lines).toContain(`  note       ${note}`);
  });
});

describe("runtimeDetail", () => {
  const runtime: AgentRuntime = {
    id: "order-holds",
    name: "Order Holds",
    source: "manifest",
    version: 4,
    source_ref: "v1.1.0",
    source_commit: "3f9c2e1",
    dirty: false,
    runnable: true,
    allow_override: true,
    override_available: true,
    sources: [],
    model: { id: "anthropic:claude-sonnet-4-6", rule: "default" },
    approval: { mode: "bypass", rule: "override" },
    schedules: [{ id: "s1", name: "order-holds-daily", cron: "0 7 * * 1-5", enabled: true }],
  };

  it("J5: agent, name, description, version, model and approval mode with their rules, schedules, runnable, override", () => {
    expect(runtimeDetail(runtime, "Reports orders stuck on hold.")).toEqual([
      ["Agent", "order-holds"],
      ["Name", "Order Holds"],
      ["Description", "Reports orders stuck on hold."],
      ["Version", "version 4 (v1.1.0@3f9c2e1)"],
      ["Model", "anthropic:claude-sonnet-4-6 (instance default)"],
      ["Approvals", "bypass (agent setting)"],
      ["Schedules", "order-holds-daily  0 7 * * 1-5"],
      ["Runnable", "yes"],
      ["Override", "allowed (agents run --connection <source>=<name>)"],
    ]);
    expect(new Map(runtimeDetail({ ...runtime, runnable: false }, null)).get("Runnable")).toBe("no");
  });

  it("says whether a person may override the agent's connections", () => {
    const override = (patch: Partial<AgentRuntime>) => new Map(runtimeDetail({ ...runtime, ...patch }, null)).get("Override");
    expect(override({ allow_override: false, override_available: false })).toBe("not allowed");
    expect(override({ override_available: false })).toBe("allowed, but off while the agent uses a personal toolkit");
    // A code or Studio agent has no manifest to allow it: no row.
    expect(override({ source: "code", allow_override: false, override_available: false })).toBeUndefined();
    expect(override({ source: "stored", allow_override: false, override_available: false })).toBeUndefined();
  });

  it("names the instance default as the approval mode's source", () => {
    const fromDefault = new Map(runtimeDetail({ ...runtime, approval: { mode: "confirm", rule: "default" } }, null));
    expect(fromDefault.get("Approvals")).toBe("confirm (instance default)");
  });

  it("lists every schedule on its own line and marks a paused one", () => {
    const detail = new Map(
      runtimeDetail(
        {
          ...runtime,
          schedules: [
            { id: "s1", name: "daily", cron: "0 7 * * *", enabled: true },
            { id: "s2", name: "weekly", cron: "0 7 * * 1", enabled: false },
          ],
        },
        null,
      ),
    );
    expect(detail.get("Schedules")).toBe("daily  0 7 * * *\nweekly  0 7 * * 1  (paused)");
    expect(detail.has("Description")).toBe(false);
  });

  it("names the version of a dirty checkout, a code-defined agent and a Studio agent", () => {
    const version = (r: AgentRuntime): string | undefined => new Map(runtimeDetail(r, null)).get("Version");
    expect(version({ ...runtime, source_ref: "main", dirty: true })).toBe("version 4 (main@3f9c2e1, dirty)");
    expect(version({ ...runtime, source: "code", version: null })).toBe("code-defined");
    expect(
      version({ ...runtime, source: "stored", version: 2, source_ref: null, source_commit: null, dirty: null }),
    ).toBe("version 2 (built in Studio)");
    const model = new Map(runtimeDetail({ ...runtime, model: { id: "openai:gpt-5", rule: "override" }, schedules: [] }, null));
    expect(model.get("Model")).toBe("openai:gpt-5 (override)");
    expect(model.get("Schedules")).toBe("(none)");
  });

  it("lists the agent's files only when it has some", () => {
    const files = (filesystem: AgentRuntime["filesystem"] | undefined): string | undefined =>
      new Map(runtimeDetail({ ...runtime, filesystem } as AgentRuntime, null)).get("Files");
    expect(files(undefined)).toBeUndefined();
    expect(files({ company: "none", store: null })).toBeUndefined();
    expect(
      files({
        company: "read",
        store: {
          scope: "shared",
          name: "acmedev-perf",
          namespace: "shared/acmedev-perf",
          access: "read_write",
          owner: "devuser",
          private: true,
          agents: [],
        },
      }),
    ).toBe("Company files (read); shared store acmedev-perf (read_write, private)");
    expect(
      files({ company: "none", store: { scope: "user", name: null, namespace: "agent/x/{user_id}", access: "read" } }),
    ).toBe("user store (read)");
  });
});
