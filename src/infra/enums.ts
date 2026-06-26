/** Starter templates for `ixora workspace create` — IBM i AgentOS templates. */
export const InfraStarterTemplate = {
  ibmi_agentos_docker: "ibmi-agentos-docker",
  ibmi_agentos_openshift: "ibmi-agentos-openshift",
} as const;

export type InfraStarterTemplate =
  (typeof InfraStarterTemplate)[keyof typeof InfraStarterTemplate];

export const INFRA_STARTER_TEMPLATES: InfraStarterTemplate[] = Object.values(
  InfraStarterTemplate,
);

export function isInfraStarterTemplate(
  value: string,
): value is InfraStarterTemplate {
  return (INFRA_STARTER_TEMPLATES as string[]).includes(value);
}
