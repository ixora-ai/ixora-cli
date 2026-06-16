import { InfraBase, type InfraBaseOptions } from "./base.js";

/** Result of a resource lifecycle op: `[completed, total]`. */
export type ResourceCount = [number, number];

export interface CreateResourcesOptions {
  groupFilter?: string | null;
  nameFilter?: string | null;
  typeFilter?: string | null;
  dryRun?: boolean;
  autoConfirm?: boolean;
  force?: boolean | null;
  pull?: boolean | null;
}

export interface InfraResourcesOptions extends InfraBaseOptions {
  apps?: unknown[] | null;
  resources?: unknown[] | null;
}

/**
 * A group of InfraResource and InfraApp objects managed together. Backends
 * (Docker) subclass this and implement the lifecycle methods. Port of agno's
 * InfraResources.
 */
export class InfraResources extends InfraBase {
  declare apps: unknown[] | null;
  declare resources: unknown[] | null;

  constructor(opts: InfraResourcesOptions = {}) {
    super(opts);
    Object.assign(this, { apps: null, resources: null }, opts);
  }

  get __infraKind(): "resources" {
    return "resources";
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async createResources(_opts: CreateResourcesOptions = {}): Promise<ResourceCount> {
    throw new Error("createResources not implemented");
  }

  async deleteResources(
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _opts: Omit<CreateResourcesOptions, "pull"> = {},
  ): Promise<ResourceCount> {
    throw new Error("deleteResources not implemented");
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async updateResources(_opts: CreateResourcesOptions = {}): Promise<ResourceCount> {
    throw new Error("updateResources not implemented");
  }
}

export function isInfraResources(o: unknown): o is InfraResources {
  return (
    o != null &&
    typeof o === "object" &&
    (o as { __infraKind?: unknown }).__infraKind === "resources"
  );
}
