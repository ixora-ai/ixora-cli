/** Context passed when building Docker resources. Port of DockerBuildContext. */
export interface DockerBuildContext {
  /** Docker network name to attach containers to. */
  network: string;
}
