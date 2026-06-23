/** Starter templates for `ixora workspace create`. Mirrors agno's InfraStarterTemplate. */
export const InfraStarterTemplate = {
  agentos_docker: "agentos-docker",
  agentos_aws: "agentos-aws",
  agentos_railway: "agentos-railway",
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
