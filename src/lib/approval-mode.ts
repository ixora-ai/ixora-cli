/**
 * An agent's approval mode: whether its confirmation-required tools pause the
 * run for a person's approval (`confirm`) or run without pausing (`bypass`).
 * The server stores and enforces it (`PUT /agents/{id}/approval-mode`,
 * `/approval-mode` for the instance default); a run under `bypass` records
 * the tools whose confirmation it removed in `metadata.ixora_approval`.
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

/** Help text for the two modes. */
export const BYPASS_HELP = [
  "Modes:",
  "  confirm  Each call to a confirmation-required tool (validate_and_run_sql,",
  "           run_cl, run_write_tool, a toolkit tool under confirm) pauses the",
  "           run for approval. The default.",
  "  bypass   Those calls run without asking, on the caller's IBM i profile.",
  "           validate_and_run_sql runs what the connection's access allows:",
  "           CALL on 'read call' (the default), QSYS2.QCMDEXC and so any CL",
  "           command included; any statement on 'all'. Bind a 'read only'",
  "           connection to keep the agent to reads.",
  "",
  "An owner's bypass applies to the owner's own runs; an admin's applies to",
  "everyone. A team takes no mode: its leader's tools follow the instance",
  "default, and each member follows the agent it copies. Ixora Assistant's",
  "own confirmations always pause.",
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
