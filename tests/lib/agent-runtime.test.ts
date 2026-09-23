import { describe, expect, it } from "vitest";

import type { ApplyResponse, GitSource } from "../../src/lib/agent-manifest.js";
import {
  BindError,
  bindCommandFor,
  columns,
  connectionChoices,
  formatFindings,
  formatManifestReport,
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
};
const OHRELEASE: Connection = { ...OHINSPECT, name: "ohrelease@acmeprod", user: "OHRELEASE" };

function row(slot: string, connection: Connection | null): BindingRow {
  return { slot, description: null, requires: {}, connection };
}

function response(patch: Partial<ApplyResponse>): ApplyResponse {
  return {
    agent_id: "order-holds",
    action: "updated",
    version: 4,
    previous_version: 3,
    label: "v1.1.0",
    previous_label: "v1.0.0",
    changes: [],
    warnings: [],
    unbound: [],
    bind_command: null,
    findings: [],
    checks: [],
    ...patch,
  };
}

const TAG: GitSource = { source: { ref: "v1.1.0", commit: "3f9c2e1", dirty: false }, display: "v1.1.0" };
const BRANCH: GitSource = {
  source: { ref: "main", commit: "3f9c2e1", dirty: false },
  display: "main@3f9c2e1",
};
const DIRTY: GitSource = { ...TAG, source: { ...TAG.source, dirty: true } };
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
  it("J1: first apply of an unbound agent prints the bind command", () => {
    const lines = formatManifestReport(
      response({
        action: "created",
        version: 1,
        previous_version: null,
        previous_label: null,
        unbound: ["inspect", "release"],
        bind_command: "ixora agents bind order-holds inspect=<connection> release=<connection>",
      }),
      { mode: "apply", instance: "local", git: BRANCH, connections: NONE },
    );
    expect(lines).toEqual([
      "Applied order-holds version 1 (main@3f9c2e1)",
      "Not runnable: 2 profiles unbound",
      "  ixora agents bind order-holds inspect=<connection> release=<connection>",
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
      { mode: "apply", instance: "prod", git: TAG, connections: new Map([["inspect", "ohinspect@acmeprod"]]) },
    );
    expect(lines).toEqual([
      "Applied order-holds version 4 (v1.1.0)",
      "  authority  + ORDLIB/ORDDTL *USE for inspect",
      "  ohinspect@acmeprod lacks ORDLIB/ORDDTL *USE. Run:",
      "    GRTOBJAUT OBJ(ORDLIB/ORDDTL) OBJTYPE(*FILE) USER(OHINSPECT) AUT(*USE)",
    ]);
  });

  it("J4: diff heads the changes with instance, current version and source", () => {
    const diff = (git: GitSource, patch: Partial<ApplyResponse>) =>
      formatManifestReport(response({ version: null, ...patch }), {
        mode: "diff",
        instance: "prod",
        git,
        connections: NONE,
      });
    expect(diff(DIRTY, { changes: [{ class: "content", summary: "instructions.md ~2 lines" }] })).toEqual([
      "order-holds on prod: version 3 (v1.0.0) → working tree",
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
      "order-holds on prod: version 3 (v1.0.0) → v1.1.0",
      "  surface    + line_items (inspect)",
      "  authority  + ORDLIB/ORDDTL *FILE *USE → inspect",
      "  warning    line_items: ORDLIB.ORDDTL is not declared",
      "  note       release is unbound; its tools were not checked",
    ]);
    expect(diff(TAG, { action: "unchanged", previous_label: null })).toEqual([
      "order-holds on prod: version 3 → v1.1.0",
      "  no changes",
    ]);
    expect(
      diff(
        { source: { ref: null, commit: null, dirty: false }, display: null },
        { action: "created", previous_version: null, previous_label: null },
      ),
    ).toEqual(["order-holds on prod: new agent → working tree"]);
  });

  it("reports an unchanged apply and marks a dirty source", () => {
    expect(
      formatManifestReport(response({ action: "unchanged", version: null }), {
        mode: "apply",
        instance: "prod",
        git: TAG,
        connections: NONE,
      }),
    ).toEqual(["order-holds unchanged at version 3"]);
    expect(
      formatManifestReport(response({}), { mode: "apply", instance: "prod", git: DIRTY, connections: NONE })[0],
    ).toBe("Applied order-holds version 4 (v1.1.0, dirty)");
  });
});

describe("formatRuntime", () => {
  const runtime: AgentRuntime = {
    id: "order-holds",
    name: "Order Holds",
    source: "manifest",
    version: 4,
    label: "v1.1.0",
    source_ref: "v1.1.0",
    source_commit: "3f9c2e1",
    dirty: false,
    profiles: [row("inspect", OHINSPECT), row("release", OHRELEASE)],
    unbound: [],
    model: { id: "anthropic:claude-sonnet-4-6", rule: "default" },
    schedules: [{ id: "s1", name: "order-holds-daily", cron: "0 7 * * 1-5", enabled: true }],
  };

  it("J5: version, profiles, model with its rule, schedules", () => {
    expect(formatRuntime(runtime, "Reports orders stuck on hold.")).toEqual([
      "order-holds  version 4 (v1.1.0)",
      "",
      "PROFILE  CONNECTION          USER       SPECIAL AUTHORITIES",
      "inspect  ohinspect@acmeprod  OHINSPECT  (none)",
      "release  ohrelease@acmeprod  OHRELEASE  (none)",
      "",
      "NAME         Order Holds",
      "DESCRIPTION  Reports orders stuck on hold.",
      "MODEL        anthropic:claude-sonnet-4-6  (instance default)",
      "SCHEDULE     order-holds-daily  0 7 * * 1-5",
    ]);
  });

  it("marks unbound slots and paused schedules, and names a code-defined agent", () => {
    const lines = formatRuntime(
      {
        ...runtime,
        label: null,
        source_ref: "main",
        dirty: true,
        profiles: [row("inspect", OHINSPECT), row("release", null)],
        unbound: ["release"],
        model: { id: "openai:gpt-5", rule: "override" },
        schedules: [{ id: "s1", name: "daily", cron: "0 7 * * *", enabled: false }],
      },
      null,
    );
    expect(lines[0]).toBe("order-holds  version 4 (main@3f9c2e1, dirty)");
    expect(lines).toContain("release  (unbound)");
    expect(lines).toContain("MODEL     openai:gpt-5  (override)");
    expect(lines).toContain("SCHEDULE  daily  0 7 * * *  (paused)");
    expect(lines.slice(-2)).toEqual([
      "Not runnable: 1 profile unbound",
      "  ixora agents bind order-holds release=<connection>",
    ]);

    const code = formatRuntime(
      { ...runtime, source: "code", version: null, label: null, profiles: [row("default", OHINSPECT)], schedules: [] },
      null,
    );
    expect(code[0]).toBe("order-holds  code-defined");
    expect(code).toContain("SCHEDULE  (none)");

    const studio = formatRuntime(
      { ...runtime, source: "stored", version: 2, label: null, source_ref: null, source_commit: null, dirty: null },
      null,
    );
    expect(studio[0]).toBe("order-holds  version 2 (built in Studio)");
  });
});
