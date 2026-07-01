import { describe, it, expect } from "vitest";
import { renderPackComponents } from "../../src/lib/picker.js";
import type { ManifestPack, ManifestPackComponent } from "../../src/lib/manifest.js";

/** Assertions target text, not styling — chalk may or may not colorize here. */
// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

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
  it("renders the packs-list Kind|ID|Component table with singular kinds", () => {
    const out = stripAnsi(renderPackComponents(
      pack([
        component({ id: "ibmi-agent", kind: "agents", label: "IBM i Agent" }),
        component({ id: "ibmi-team", kind: "teams", label: "IBM i Team" }),
        component({
          id: "security-assessment-v2",
          kind: "workflows",
          label: "Security Assessment Workflow",
        }),
        component({
          id: "ibmi-knowledge",
          kind: "knowledge",
          label: "IBM i Knowledge Base",
        }),
      ]),
    ));
    for (const cell of [
      "Kind",
      "ID",
      "Component",
      "ibmi-agent",
      "IBM i Agent",
      "ibmi-team",
      "security-assessment-v2",
      "Security Assessment Workflow",
      "IBM i Knowledge Base",
    ]) {
      expect(out).toContain(cell);
    }
    // Kinds render singular, one row per component.
    expect(out).toMatch(/│ agent\s+│/);
    expect(out).toMatch(/│ team\s+│/);
    expect(out).toMatch(/│ workflow\s+│/);
    expect(out).toMatch(/│ knowledge\s+│/);
    // Indented so the table nests under the highlighted pack row.
    for (const line of out.split("\n")) {
      expect(line).toMatch(/^   /);
    }
  });

  it("keeps only the header separator, no per-row separators", () => {
    const out = stripAnsi(renderPackComponents(
      pack([
        component({ id: "a", label: "A" }),
        component({ id: "b", label: "B" }),
      ]),
    ));
    const separators = out
      .split("\n")
      .filter((line) => line.trimStart().startsWith("├"));
    expect(separators).toHaveLength(1);
  });

  it("falls back to the component id when label is empty", () => {
    const out = stripAnsi(renderPackComponents(pack([component({ id: "text2sql" })])));
    expect(out).toMatch(/│ text2sql\s+│ text2sql\s+│/);
  });

  it("marks gated components with their env var", () => {
    const out = stripAnsi(renderPackComponents(
      pack([component({ label: "Slack Agent", gated_by: "SLACK_TOKEN" })]),
    ));
    expect(out).toContain("Slack Agent (requires SLACK_TOKEN)");
  });

  it("handles a pack with no components", () => {
    const out = stripAnsi(renderPackComponents(pack([])));
    expect(out).toContain("ships no components");
  });
});
