import type { TableSpec } from "./agentos-output.js";

/** Where a setting's value comes from (`GET /agents/{id}/inspect`). */
export type SettingSource = "manifest" | "stored" | "code" | "override" | "ixora" | "default";

/** One agno setting of an agent: its value, agno's default, and its source. */
export interface AgentSetting {
  name: string;
  section: string;
  value: unknown;
  default: unknown;
  source: SettingSource;
}

/**
 * `GET /agents/{id}/inspect`: every agno setting the agent runs with, in
 * section order (`other` last).
 */
export interface AgentInspect {
  id: string;
  name: string | null;
  source: "manifest" | "code" | "stored";
  version: number | null;
  agno_version: string;
  settings: AgentSetting[];
}

/**
 * A setting's value as cell text: `-` for none, a model as `id (provider)`
 * with its other settings, a list comma-separated, a multi-line string as its
 * first line and a line count, any other object as JSON.
 */
export function settingText(value: unknown): string {
  if (value === null || value === undefined) return "-";
  if (typeof value === "string") {
    const lines = value.trim().split("\n");
    return lines.length > 1 ? `${lines[0]} … (${lines.length} lines)` : value;
  }
  if (Array.isArray(value)) return value.length === 0 ? "[]" : value.map(settingText).join(", ");
  if (typeof value === "object") {
    const { id, provider, name: _name, ...rest } = value as Record<string, unknown>;
    if (typeof id === "string" && typeof provider === "string") {
      const extra = Object.entries(rest).map(([k, v]) => `${k}=${settingText(v)}`);
      return [`${id} (${provider})`, ...extra].join(" ");
    }
    return JSON.stringify(value);
  }
  return String(value);
}

export const SETTINGS_TABLE: TableSpec = {
  columns: ["SECTION", "SETTING", "VALUE", "SOURCE", "DEFAULT"],
  keys: ["section", "name", "value", "source", "default"],
  hints: { default: { priority: 1 } },
};

/**
 * Table rows for `agents inspect`: the common sections by default, every
 * setting with `all`, only those not at agno's default with `changed`. A
 * section is named on its first row only.
 */
export function settingRows(
  settings: AgentSetting[],
  opts: { all?: boolean; changed?: boolean },
): Array<Record<string, string>> {
  const shown = opts.changed
    ? settings.filter((s) => s.source !== "default")
    : opts.all
      ? settings
      : settings.filter((s) => s.section !== "other");
  return shown.map((s, i) => ({
    section: i > 0 && shown[i - 1]?.section === s.section ? "" : s.section,
    name: s.name,
    value: settingText(s.value),
    source: s.source,
    default: s.source === "default" ? "" : settingText(s.default),
  }));
}

/** The `agents inspect` detail rows: agent, name, version, agno version. */
export function inspectDetail(view: AgentInspect): Array<[string, string]> {
  const rows: Array<[string, string]> = [["Agent", view.id]];
  if (view.name) rows.push(["Name", view.name]);
  const version =
    view.source === "code"
      ? "code-defined"
      : view.version == null
        ? "no version"
        : `version ${view.version} (${view.source === "stored" ? "built in Studio" : "manifest"})`;
  rows.push(["Version", version], ["agno", view.agno_version]);
  return rows;
}
