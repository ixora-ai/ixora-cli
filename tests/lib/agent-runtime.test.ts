import { describe, expect, it } from "vitest";

import type { ApplyResponse, ManifestSource } from "../../src/lib/agent-manifest.js";
import {
  BindError,
  bindCommandFor,
  columns,
  connectionChoices,
  formatFindings,
  formatManifestReport,
  formatProfiles,
  formatReadiness,
  formatRuntime,
  parseBindArgs,
  type AgentRuntime,
  type BindingRow,
  type Connection,
} from "../../src/lib/agent-runtime.js";

const OHINSPECT: Connection = {
  id: "5f0b8a52-6a3e-4a0c-9d5e-2f1c0d9e8a71",
  owner: "ops",
  name: "ohinspect@acmeprod",
  host: "acmeprod.example.com",
  port: 8076,
  user: "OHINSPECT",
  system_name: "ACMEPROD",
  release: "7.5",
  special_authorities: [],
  group_profile: null,
  options: {},
  tls_fingerprint: `sha256:${"ab".repeat(32)}`,
  credential_version: 1,
  created_at: "2026-09-23T10:22:05Z",
  updated_at: "2026-09-23T10:22:05Z",
  last_checked_at: null,
  last_used_at: null,
  is_default: false,
};
const OHRELEASE: Connection = { ...OHINSPECT, name: "ohrelease@acmeprod", user: "OHRELEASE" };
const ADAM: Connection = {
  ...OHINSPECT,
  owner: "adam",
  name: "adam@acmeprod",
  user: "ADAM",
  special_authorities: ["*ALLOBJ"],
  is_default: true,
};

/** A slot bound to `connection`; unbound, it runs on `fallback` (the caller's default) if given. */
function row(slot: string, connection: Connection | null, fallback?: Connection): BindingRow {
  const effective = connection
    ? { connection, via: "binding" as const }
    : fallback
      ? { connection: fallback, via: "default" as const }
      : null;
  return { slot, description: null, requires: {}, connection, effective };
}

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
    unbound: [],
    bind_command: null,
    default_connection: null,
    defaulted: [],
    findings: [],
    checks: [],
    suggested_requires: {},
    references: [],
    skills: [],
    toolkits: [],
    ...patch,
  };
}

const TAG: ManifestSource = { ref: "v1.1.0", commit: "3f9c2e1", dirty: false };
const BRANCH: ManifestSource = { ref: "main", commit: "3f9c2e1", dirty: false };
const DIRTY: ManifestSource = { ...TAG, dirty: true };
const OUTSIDE_GIT: ManifestSource = { ref: null, commit: null, dirty: false };
const NONE = new Map<string, string>();

describe("parseBindArgs", () => {
  it("maps slot=connection pairs, and a lone bare connection to the only slot", () => {
    expect(parseBindArgs(["inspect=ohinspect@acmeprod", "release = ohrelease@acmeprod"])).toEqual({
      inspect: "ohinspect@acmeprod",
      release: "ohrelease@acmeprod",
    });
    expect(parseBindArgs(["adam@acmedev"])).toEqual({ "": "adam@acmedev" });
  });

  it.each([
    [["inspect="], /Invalid binding 'inspect='/],
    [["=adam@acmedev"], /Invalid binding '=adam@acmedev'/],
    [["adam@acmedev", "release=x"], /Name the slot for 'adam@acmedev'/],
    [["inspect=a", "inspect=b"], /Slot 'inspect' is bound twice/],
  ])("rejects %j", (args, pattern) => {
    expect(() => parseBindArgs(args)).toThrow(BindError);
    expect(() => parseBindArgs(args)).toThrow(pattern);
  });
});

describe("bindCommandFor", () => {
  it("names only the unbound slots, and drops the slot for a single-slot agent", () => {
    expect(bindCommandFor("order-holds", [row("inspect", OHINSPECT), row("release", null)])).toBe(
      "ixora agents bind order-holds release=<connection>",
    );
    expect(bindCommandFor("jobs", [row("default", null)])).toBe("ixora agents bind jobs <connection>");
    expect(bindCommandFor("jobs", [row("default", OHINSPECT)])).toBeNull();
  });
});

describe("columns / connectionChoices", () => {
  it("aligns cells two spaces apart without trailing spaces", () => {
    expect(columns([["A", "BB", "C"], ["AAA", "", ""]])).toEqual(["A    BB  C", "AAA"]);
  });

  it("shows each connection's system, user and special authorities", () => {
    const choices = connectionChoices([
      { ...OHINSPECT, name: "adam@acmedev", user: "ADAM", system_name: "ACMEDEV", special_authorities: ["*ALLOBJ", "*JOBCTL"] },
      OHINSPECT,
    ]);
    expect(choices).toEqual([
      { name: "adam@acmedev        ACMEDEV   ADAM       *ALLOBJ *JOBCTL", value: "adam@acmedev" },
      { name: "ohinspect@acmeprod  ACMEPROD  OHINSPECT  (none)", value: "ohinspect@acmeprod" },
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
      "  profile release lacks *JOBCTL.",
      "  profile release: could not check PROCEDURE ORDLIB.RELEASE_HOLD EXECUTE",
    ]);
  });
});

describe("formatManifestReport", () => {
  const firstApply = {
    action: "created" as const,
    version: 1,
    previous_version: null,
    previous_source: null,
    unbound: ["inspect", "release"],
    bind_command: "ixora agents bind order-holds inspect=<connection> release=<connection>",
  };

  it("J1: unbound slots run on the applier's default; others and schedules get the bind line", () => {
    const lines = formatManifestReport(
      response({
        ...firstApply,
        source: BRANCH,
        default_connection: "ashedivy@common1",
        defaulted: ["inspect", "release"],
      }),
      { mode: "apply", instance: "local", connections: NONE },
    );
    expect(lines).toEqual([
      "Applied order-holds version 1 (main@3f9c2e1) on local",
      "  runs as you  inspect, release → your default ashedivy@common1",
      "  for other users and schedules: ixora agents bind order-holds inspect=<connection> release=<connection>",
    ]);
  });

  it("J1: without a default, unbound slots are not runnable and the default is offered", () => {
    const lines = formatManifestReport(response({ ...firstApply, source: BRANCH }), {
      mode: "apply",
      instance: "local",
      connections: NONE,
    });
    expect(lines).toEqual([
      "Applied order-holds version 1 (main@3f9c2e1) on local",
      "Not runnable: 2 profiles unbound",
      "  ixora agents bind order-holds inspect=<connection> release=<connection>",
      "  or set your default: ixora connections default <name>",
    ]);
  });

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
          { tool: "line_items", slot: "inspect", level: "warning", message: "ORDLIB.ORDDTL is not declared" },
          { tool: null, slot: "release", level: "note", message: "release is unbound; its tools were not checked" },
        ],
      }),
    ).toEqual([
      "order-holds on prod: version 3 (v1.0.0@9a1b2c3) → v1.1.0@3f9c2e1",
      "  surface    + line_items (inspect)",
      "  authority  + ORDLIB/ORDDTL *FILE *USE → inspect",
      "  warning    line_items: ORDLIB.ORDDTL is not declared",
      "  note       release is unbound; its tools were not checked",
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
      "profile 'default' was checked as DEVUSER (devuser@acmedev), which has *ALLOBJ: every object check passes, so these findings say nothing about least privilege. Check it under a profile without *ALLOBJ.";
    const lines = formatManifestReport(
      response({ checks: [{ tool: null, slot: "default", level: "note", message: note }] }),
      { mode: "diff", instance: "local", connections: NONE },
    );
    expect(lines).toContain(`  note       ${note}`);
  });
});

describe("formatProfiles / formatReadiness", () => {
  it("shows the connection each slot runs on for the caller, marking their default", () => {
    expect(
      formatProfiles([row("inspect", OHINSPECT), row("release", null, ADAM), row("audit", null)]),
    ).toEqual([
      "PROFILE  CONNECTION                    USER       SPECIAL AUTHORITIES",
      "inspect  ohinspect@acmeprod            OHINSPECT  (none)",
      "release  adam@acmeprod (your default)  ADAM       *ALLOBJ",
      "audit    (unbound)",
    ]);
  });

  it("names the bind line: not runnable, or needed by others and schedules, or nothing", () => {
    expect(formatReadiness("order-holds", [row("inspect", OHINSPECT), row("release", null)], false)).toEqual([
      "Not runnable: 1 profile unbound",
      "  ixora agents bind order-holds release=<connection>",
    ]);
    expect(
      formatReadiness("order-holds", [row("inspect", OHINSPECT), row("release", null, ADAM)], true),
    ).toEqual(["For other users and schedules: ixora agents bind order-holds release=<connection>"]);
    expect(formatReadiness("order-holds", [row("inspect", OHINSPECT)], true)).toEqual([]);
  });
});

describe("formatRuntime", () => {
  const runtime: AgentRuntime = {
    id: "order-holds",
    name: "Order Holds",
    source: "manifest",
    version: 4,
    source_ref: "v1.1.0",
    source_commit: "3f9c2e1",
    dirty: false,
    profiles: [row("inspect", OHINSPECT), row("release", OHRELEASE)],
    unbound: [],
    runnable: true,
    schedulable: true,
    model: { id: "anthropic:claude-sonnet-4-6", rule: "default" },
    schedules: [{ id: "s1", name: "order-holds-daily", cron: "0 7 * * 1-5", enabled: true }],
  };

  it("J5: version, profiles, model with its rule, schedules, schedulable", () => {
    expect(formatRuntime(runtime, "Reports orders stuck on hold.")).toEqual([
      "order-holds  version 4 (v1.1.0@3f9c2e1)",
      "",
      "PROFILE  CONNECTION          USER       SPECIAL AUTHORITIES",
      "inspect  ohinspect@acmeprod  OHINSPECT  (none)",
      "release  ohrelease@acmeprod  OHRELEASE  (none)",
      "",
      "NAME         Order Holds",
      "DESCRIPTION  Reports orders stuck on hold.",
      "MODEL        anthropic:claude-sonnet-4-6  (instance default)",
      "SCHEDULE     order-holds-daily  0 7 * * 1-5",
      "SCHEDULABLE  yes",
    ]);
  });

  it("a slot on the caller's default runs for them but not for a schedule", () => {
    const lines = formatRuntime(
      {
        ...runtime,
        profiles: [row("inspect", OHINSPECT), row("release", null, ADAM)],
        unbound: ["release"],
        schedulable: false,
      },
      null,
    );
    expect(lines).toContain("release  adam@acmeprod (your default)  ADAM       *ALLOBJ");
    expect(lines).toContain("SCHEDULABLE  no");
    expect(lines.slice(-2)).toEqual([
      "",
      "For other users and schedules: ixora agents bind order-holds release=<connection>",
    ]);
  });

  it("marks unbound slots and paused schedules, and names a code-defined agent", () => {
    const lines = formatRuntime(
      {
        ...runtime,
        source_ref: "main",
        dirty: true,
        profiles: [row("inspect", OHINSPECT), row("release", null)],
        unbound: ["release"],
        runnable: false,
        schedulable: false,
        model: { id: "openai:gpt-5", rule: "override" },
        schedules: [{ id: "s1", name: "daily", cron: "0 7 * * *", enabled: false }],
      },
      null,
    );
    expect(lines[0]).toBe("order-holds  version 4 (main@3f9c2e1, dirty)");
    expect(lines).toContain("release  (unbound)");
    expect(lines).toContain("MODEL        openai:gpt-5  (override)");
    expect(lines).toContain("SCHEDULE     daily  0 7 * * *  (paused)");
    expect(lines.slice(-4)).toEqual([
      "SCHEDULABLE  no",
      "",
      "Not runnable: 1 profile unbound",
      "  ixora agents bind order-holds release=<connection>",
    ]);

    const code = formatRuntime(
      { ...runtime, source: "code", version: null, profiles: [row("default", OHINSPECT)], schedules: [] },
      null,
    );
    expect(code[0]).toBe("order-holds  code-defined");
    expect(code).toContain("SCHEDULE     (none)");

    const studio = formatRuntime(
      { ...runtime, source: "stored", version: 2, source_ref: null, source_commit: null, dirty: null },
      null,
    );
    expect(studio[0]).toBe("order-holds  version 2 (built in Studio)");
  });
});
