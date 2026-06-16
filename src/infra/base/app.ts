import { logger } from "../logging.js";
import type { ContainerContext } from "./context.js";
import { InfraBase, type InfraBaseOptions } from "./base.js";
import { InfraResource, isInfraResource } from "./resource.js";

export interface InfraAppOptions extends InfraBaseOptions {
  name: string;
  image?: { name: string; tag?: string | null } | null;
  imageStr?: string | null;
  imageName?: string | null;
  imageTag?: string | null;
  entrypoint?: string | string[] | null;
  command?: string | string[] | null;

  installRequirements?: boolean;
  requirementsFile?: string;
  setPythonPath?: boolean;
  pythonPath?: string | null;
  addPythonPaths?: string[] | null;

  openPort?: boolean;
  portNumber?: number;
  containerPort?: number | null;
  containerPortName?: string;
  hostPort?: number | null;

  resources?: InfraResource[] | null;
  printEnvOnLoad?: boolean;
}

const INFRA_APP_DEFAULTS = {
  image: null,
  imageStr: null,
  imageName: null,
  imageTag: null,
  entrypoint: null,
  command: null,
  installRequirements: false,
  requirementsFile: "requirements.txt",
  setPythonPath: true,
  pythonPath: null,
  addPythonPaths: null,
  openPort: false,
  portNumber: 80,
  containerPort: null,
  containerPortName: "http",
  hostPort: null,
  resources: null,
  printEnvOnLoad: false,
  containerEnv: null,
  containerContext: null,
};

/** Base class for infrastructure apps. Port of agno's InfraApp. */
export class InfraApp extends InfraBase {
  declare name: string;
  declare image: { name: string; tag?: string | null } | null;
  declare imageStr: string | null;
  declare imageName: string | null;
  declare imageTag: string | null;
  declare entrypoint: string | string[] | null;
  declare command: string | string[] | null;

  declare installRequirements: boolean;
  declare requirementsFile: string;
  declare setPythonPath: boolean;
  declare pythonPath: string | null;
  declare addPythonPaths: string[] | null;

  declare openPort: boolean;
  declare portNumber: number;
  declare containerPort: number | null;
  declare containerPortName: string;
  declare hostPort: number | null;

  declare resources: InfraResource[] | null;
  declare printEnvOnLoad: boolean;

  declare containerEnv: Record<string, unknown> | null;
  declare containerContext: ContainerContext | null;

  protected cachedResources: InfraResource[] | null = null;

  constructor(opts: InfraAppOptions) {
    super(opts);
    Object.assign(this, INFRA_APP_DEFAULTS, opts);
    // agno field validators: container/host port fall back to port_number.
    if (this.containerPort == null) this.containerPort = this.portNumber;
    if (this.hostPort == null) this.hostPort = this.portNumber;
  }

  get __infraKind(): "app" {
    return "app";
  }

  getAppName(): string {
    return this.name;
  }

  getImageStr(): string {
    if (this.image) return `${this.image.name}:${this.image.tag ?? "latest"}`;
    if (this.imageStr) return this.imageStr;
    if (this.imageName && this.imageTag) return `${this.imageName}:${this.imageTag}`;
    if (this.imageName) return `${this.imageName}:latest`;
    return "";
  }

  /** Overridden by backend apps (e.g. DockerApp) to produce resources. */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  buildResources(_buildContext: unknown): InfraResource[] | null {
    logger.debug(`buildResources not defined for ${this.getAppName()}`);
    return null;
  }

  getDependencies(): InfraResource[] | null {
    if (this.dependsOn == null) return null;
    return this.dependsOn.filter(isInfraResource);
  }

  addAppPropertiesToResources(resources: InfraResource[]): InfraResource[] {
    const appGroup = this.getGroupName();
    const appOutputDir = this.getAppName();
    const appDependencies = this.getDependencies();

    // Fields propagated from app → resource when the resource leaves them unset.
    // Booleans default to `false` (not null) so, as in agno, they don't
    // propagate; `force` defaults to null and does.
    const propagated: (keyof InfraResource)[] = [
      "skipCreate",
      "skipRead",
      "skipUpdate",
      "skipDelete",
      "recreateOnUpdate",
      "useCache",
      "force",
      "debugMode",
      "waitForCreate",
      "waitForUpdate",
      "waitForDelete",
      "saveOutput",
    ];

    for (const resource of resources) {
      for (const key of propagated) {
        const appVal = (this as unknown as Record<string, unknown>)[key];
        const resVal = (resource as unknown as Record<string, unknown>)[key];
        if (resVal == null && appVal != null) {
          (resource as unknown as Record<string, unknown>)[key] = appVal;
        }
      }
      if (resource.infraSettings == null && this.infraSettings != null) {
        resource.setInfraSettings(this.infraSettings);
      }
      if (resource.group == null && appGroup != null) {
        resource.group = appGroup;
      }
      resource.outputDir = appOutputDir;

      if (appDependencies != null) {
        if (resource.dependsOn == null) {
          resource.dependsOn = [...appDependencies];
        } else {
          resource.dependsOn.push(...appDependencies);
        }
      }
    }
    return resources;
  }

  getResources(buildContext: unknown): InfraResource[] {
    if (this.cachedResources != null && this.cachedResources.length > 0) {
      return this.cachedResources;
    }
    const baseResources: InfraResource[] = this.resources ? [...this.resources] : [];
    const appResources = this.buildResources(buildContext);
    if (appResources != null) baseResources.push(...appResources);

    this.cachedResources = this.addAppPropertiesToResources(baseResources);
    return this.cachedResources;
  }

  matchesFilters(groupFilter?: string | null): boolean {
    if (groupFilter != null) {
      const groupName = this.getGroupName();
      if (groupName == null || !groupName.includes(groupFilter)) return false;
    }
    return true;
  }

  shouldCreate(groupFilter?: string | null): boolean {
    if (!this.enabled || this.skipCreate) return false;
    return this.matchesFilters(groupFilter);
  }

  shouldDelete(groupFilter?: string | null): boolean {
    if (!this.enabled || this.skipDelete) return false;
    return this.matchesFilters(groupFilter);
  }

  shouldUpdate(groupFilter?: string | null): boolean {
    if (!this.enabled || this.skipUpdate) return false;
    return this.matchesFilters(groupFilter);
  }
}

export function isInfraApp(o: unknown): o is InfraApp {
  return (
    o != null &&
    typeof o === "object" &&
    (o as { __infraKind?: unknown }).__infraKind === "app"
  );
}
