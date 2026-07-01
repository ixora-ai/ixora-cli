import { describe, it, expect } from "vitest";
import { renderPackComponents } from "../../src/lib/picker.js";
import type { ManifestPack, ManifestPackComponent } from "../../src/lib/manifest.js";

function component(
  overrides: Partial<ManifestPackComponent>,
): ManifestPackComponent {
  return {
    id: "x",
    kind: "agents",
    label: "",
    description: "",
    needs: [],
    gated_by: null,
    ...overrides,
  };
}

function pack(components: ManifestPackComponent[]): ManifestPack {
  return {
    id: "ibmi-core",
    name: "IBM i Core",
    version: "1.0",
    description: "",
    depends_on: [],
    gated_by: null,
    components,
  };
}

describe("renderPackComponents", () => {
  it("groups components by kind, one line per kind", () => {
    const out = renderPackComponents(
      pack([
        component({ id: "sysadmin", kind: "agents", label: "SysAdmin" }),
        component({ id: "security", kind: "agents", label: "Security" }),
        component({ id: "ops", kind: "teams", label: "IBM i Ops" }),
        component({ id: "checkup", kind: "workflows", label: "Daily Checkup" }),
        component({ id: "kb-sec", kind: "knowledge", label: "Security KB" }),
      ]),
    );
    const lines = out.split("\n");
    expect(lines[0]).toContain("ibmi-core ships:");
    expect(lines[1]).toContain("agents");
    expect(lines[1]).toContain("SysAdmin, Security");
    expect(lines[2]).toContain("teams");
    expect(lines[2]).toContain("IBM i Ops");
    expect(lines[3]).toContain("workflows");
    expect(lines[3]).toContain("Daily Checkup");
    expect(lines[4]).toContain("knowledge");
    expect(lines[4]).toContain("Security KB");
  });

  it("falls back to the component id when label is empty", () => {
    const out = renderPackComponents(pack([component({ id: "text2sql" })]));
    expect(out).toContain("text2sql");
  });

  it("marks gated components with their env var", () => {
    const out = renderPackComponents(
      pack([component({ label: "Slack Agent", gated_by: "SLACK_TOKEN" })]),
    );
    expect(out).toContain("Slack Agent (requires SLACK_TOKEN)");
  });

  it("handles a pack with no components", () => {
    const out = renderPackComponents(pack([]));
    expect(out).toContain("ships no components");
  });
});
