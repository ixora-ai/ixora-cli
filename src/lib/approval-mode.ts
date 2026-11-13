/**
 * An agent's approval mode: whether its confirmation-required tools pause the
 * run for a person's approval (`confirm`) or run without pausing (`bypass`).
 * The server stores and enforces it (`PUT /agents/{id}/approval-mode`,
 * `/approval-mode` for the instance default); a run under `bypass` records
 * the tools it ran unconfirmed in `metadata.ixora_approval`.
 */
import chalk from "chalk";

export const APPROVAL_MODES = ["confirm", "bypass"] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];

/** Which setting chose the mode: the agent's own (`override`) or the instance default. */
export type ApprovalRule = "override" | "default";

/** `PUT /agents/{id}/approval-mode` and the runtime view's `approval`. */
export interface ApprovalView {
  mode: ApprovalMode;
  rule: ApprovalRule;
}

/** `GET /approval-mode`: `builtin` means nothing is stored (confirm). */
export interface DefaultApproval {
  mode: ApprovalMode;
  source: "api" | "builtin";
}

/** Help text for the two modes; shared by both setting commands. */
export const BYPASS_HELP = [
  "Modes:",
  "  confirm  Each call to a confirmation-required tool (validate_and_run_sql,",
  "           run_cl, run_write_tool, a toolkit tool under confirm) pauses the",
  "           run for approval. The default.",
  "  bypass   Those calls run without asking: SQL, write statements and CL",
  "           commands run on the caller's IBM i profile. The IBM i toolkit's",
  "           own checks and the profile's authority still apply.",
].join("\n");

export function isApprovalMode(value: string): value is ApprovalMode {
  return (APPROVAL_MODES as readonly string[]).includes(value);
}

export function approvalRuleLabel(rule: ApprovalRule): string {
  return rule === "override" ? "agent setting" : "instance default";
}

/** `bypass (agent setting)`; bypass in yellow in a terminal. */
export function approvalText(view: ApprovalView): string {
  const mode = view.mode === "bypass" ? chalk.yellow(view.mode) : view.mode;
  return `${mode} (${approvalRuleLabel(view.rule)})`;
}

/** A run's `metadata.ixora_approval` marker; null when the run had none. */
function marker(run: Record<string, unknown>): { rule: ApprovalRule; tools: string[] } | null {
  const meta = run.metadata as Record<string, unknown> | null | undefined;
  const mark = meta?.ixora_approval as Record<string, unknown> | undefined;
  if (!mark || mark.mode !== "bypass") return null;
  const tools = Array.isArray(mark.tools) ? mark.tools.filter((t): t is string => typeof t === "string") : [];
  return { rule: mark.rule === "override" ? "override" : "default", tools };
}

function toolName(tool: unknown): string | null {
  const name = (tool as { tool_name?: unknown } | null)?.tool_name;
  return typeof name === "string" ? name : null;
}

/**
 * Collects, per agent, the calls of a run (and its team members' runs) that
 * ran without confirmation under `bypass`: a call to a tool the run's marker
 * names. Fed stream events one by one, or a whole non-streamed result.
 */
export class BypassTracker {
  private readonly marks = new Map<string, { rule: ApprovalRule; tools: string[] }>();
  private readonly calls = new Map<string, string[]>();

  /** A stream event: tool-call completions and run completions carry what is read. */
  observeEvent(ev: Record<string, unknown>): void {
    const agent = String(ev.agent_id ?? "");
    if (ev.event === "ToolCallCompleted") {
      const name = toolName(ev.tool);
      if (name) this.calls.set(agent, [...(this.calls.get(agent) ?? []), name]);
    } else if (ev.event === "RunCompleted") {
      const mark = marker(ev);
      if (mark) this.marks.set(agent, mark);
    }
  }

  /** A non-streamed agent or team result, members included. */
  observeResult(run: Record<string, unknown> | null | undefined): void {
    if (!run) return;
    const agent = String(run.agent_id ?? "");
    const mark = marker(run);
    if (mark) {
      this.marks.set(agent, mark);
      const names = (Array.isArray(run.tools) ? run.tools : []).map(toolName).filter((n): n is string => n !== null);
      this.calls.set(agent, [...(this.calls.get(agent) ?? []), ...names]);
    }
    if (Array.isArray(run.member_responses)) {
      for (const member of run.member_responses) this.observeResult(member as Record<string, unknown>);
    }
  }

  /**
   * One line per agent that ran calls without confirmation, e.g.
   * `ibmi-agent ran 2 calls without confirmation (approval mode bypass, agent setting): validate_and_run_sql ×2`.
   */
  lines(): string[] {
    const out: string[] = [];
    for (const [agent, mark] of this.marks) {
      const counts = new Map<string, number>();
      for (const name of this.calls.get(agent) ?? []) {
        if (mark.tools.includes(name)) counts.set(name, (counts.get(name) ?? 0) + 1);
      }
      const total = [...counts.values()].reduce((a, b) => a + b, 0);
      if (total === 0) continue;
      const tools = [...counts].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name)).join(", ");
      const who = agent ? `${agent} ran` : "Ran";
      out.push(
        `${who} ${total} call${total === 1 ? "" : "s"} without confirmation (approval mode bypass, ${approvalRuleLabel(mark.rule)}): ${tools}`,
      );
    }
    return out;
  }

  /** Write the lines to stderr, so JSON on stdout stays as it is. */
  report(): void {
    for (const line of this.lines()) process.stderr.write(`${chalk.yellow("!")} ${line}\n`);
  }
}
