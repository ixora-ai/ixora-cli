/** Context passed when building containers. Port of agno's ContainerContext. */
export interface ContainerContext {
  /** Infra name. */
  infraName: string;
  /** Path to the infra directory inside the container. */
  infraRoot: string;
  /** Path to the infra parent directory inside the container. */
  infraParent: string;
  /** Path to requirements.txt relative to infraRoot. */
  requirementsFile?: string | null;
}
