/**
 * Install order for Docker resources (lowest first): Network → Image → Volume →
 * Container. Keyed by resource type (`getResourceType()`) so it survives
 * minification, unlike agno's class-name keys. Port of DockerResourceInstallOrder.
 */
export const DockerResourceInstallOrder: Record<string, number> = {
  Network: 1,
  Image: 2,
  Volume: 3,
  Container: 4,
};

export function installOrderOf(r: { getResourceType(): string }): number {
  return DockerResourceInstallOrder[r.getResourceType()] ?? 5000;
}
