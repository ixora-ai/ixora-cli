import { join } from "node:path";

import { InfraApp, type InfraAppOptions } from "../../base/app.js";
import type { ContainerContext } from "../../base/context.js";
import { InfraResource, isInfraResource } from "../../base/resource.js";
import { IXORA_DIR } from "../../../lib/flavor.js";
import { logger } from "../../logging.js";
import type { DockerBuildContext } from "../context.js";
import { DockerResources } from "../resources.js";
import { DockerContainer } from "../resource/container.js";
import { DockerImage } from "../resource/image.js";
import { DockerNetwork } from "../resource/network.js";

export interface DockerAppOptions extends InfraAppOptions {
  infraDirContainerPath?: string;
  mountInfraDir?: boolean;
  createVolume?: boolean;
  volumeDir?: string | null;
  volumeName?: string | null;
  volumeContainerPath?: string;
  mountResources?: boolean;
  resourcesDir?: string;
  resourcesDirContainerPath?: string;
  mountConfig?: boolean;
  containerName?: string | null;
  containerLabels?: Record<string, string> | null;
  containerDetach?: boolean;
  containerAutoRemove?: boolean;
  containerRemove?: boolean;
  containerUser?: string | number | null;
  containerStdinOpen?: boolean;
  containerStdout?: boolean | null;
  containerStderr?: boolean | null;
  containerTty?: boolean;
  containerHealthcheck?: Record<string, unknown> | null;
  containerHostname?: string | null;
  containerPlatform?: string | null;
  containerWorkingDir?: string | null;
  containerRestartPolicy?: { Name: string; MaximumRetryCount?: number } | null;
  containerVolumes?: Record<string, { bind: string; mode?: string }> | null;
  containerPorts?: Record<string, number | string | [string, number]> | null;
}

const DOCKER_APP_DEFAULTS = {
  infraDirContainerPath: "/app",
  mountInfraDir: false,
  createVolume: false,
  volumeDir: null,
  volumeName: null,
  volumeContainerPath: "/mnt/app",
  mountResources: false,
  resourcesDir: "workspace/resources",
  resourcesDirContainerPath: "/mnt/resources",
  // agno mounts ~/.config/ag; ixora has no such dir, so this defaults off.
  mountConfig: false,
  containerName: null,
  containerLabels: null,
  containerDetach: true,
  containerAutoRemove: true,
  containerRemove: true,
  containerUser: null,
  containerStdinOpen: true,
  containerStdout: true,
  containerStderr: true,
  containerTty: true,
  containerHealthcheck: null,
  containerHostname: null,
  containerPlatform: null,
  containerWorkingDir: null,
  containerRestartPolicy: null,
  containerVolumes: null,
  containerPorts: null,
};

/** Base class for Docker apps. Port of agno's DockerApp. */
export class DockerApp extends InfraApp {
  declare infraDirContainerPath: string;
  declare mountInfraDir: boolean;
  declare createVolume: boolean;
  declare volumeDir: string | null;
  declare volumeName: string | null;
  declare volumeContainerPath: string;
  declare mountResources: boolean;
  declare resourcesDir: string;
  declare resourcesDirContainerPath: string;
  declare mountConfig: boolean;
  declare containerName: string | null;
  declare containerLabels: Record<string, string> | null;
  declare containerDetach: boolean;
  declare containerAutoRemove: boolean;
  declare containerRemove: boolean;
  declare containerUser: string | number | null;
  declare containerStdinOpen: boolean;
  declare containerStdout: boolean | null;
  declare containerStderr: boolean | null;
  declare containerTty: boolean;
  declare containerHealthcheck: Record<string, unknown> | null;
  declare containerHostname: string | null;
  declare containerPlatform: string | null;
  declare containerWorkingDir: string | null;
  declare containerRestartPolicy: { Name: string; MaximumRetryCount?: number } | null;
  declare containerVolumes: Record<string, { bind: string; mode?: string }> | null;
  declare containerPorts: Record<string, number | string | [string, number]> | null;

  constructor(opts: DockerAppOptions) {
    super(opts);
    Object.assign(this, DOCKER_APP_DEFAULTS, opts);
  }

  getContainerName(): string {
    return this.containerName ?? this.getAppName();
  }

  getContainerContext(): ContainerContext {
    if (this.containerContext != null) return this.containerContext;
    const infraName = this.infraName;
    if (infraName == null) throw new Error("Could not determine infraName");
    const infraRootInContainer = this.infraDirContainerPath;
    const parentParts = infraRootInContainer.split("/").slice(0, -1);
    this.containerContext = {
      infraName,
      infraRoot: infraRootInContainer,
      infraParent: parentParts.join("/"),
      requirementsFile:
        this.requirementsFile != null
          ? `${infraRootInContainer}/${this.requirementsFile}`
          : null,
    };
    return this.containerContext;
  }

  getContainerEnv(containerContext: ContainerContext): Record<string, string> {
    const env: Record<string, string> = { ...(this.containerEnv ?? {}) } as Record<
      string,
      string
    >;
    Object.assign(env, {
      INSTALL_REQUIREMENTS: String(this.installRequirements),
      MOUNT_RESOURCES: String(this.mountResources),
      MOUNT_INFRA_DIR: String(this.mountInfraDir),
      PRINT_ENV_ON_LOAD: String(this.printEnvOnLoad),
      RESOURCES_DIR_CONTAINER_PATH: String(this.resourcesDirContainerPath),
      IXORA_RUNTIME: "docker",
      REQUIREMENTS_FILE_PATH: containerContext.requirementsFile ?? "",
      IXORA_INFRA_ROOT: containerContext.infraRoot ?? "",
    });

    if (this.setPythonPath) {
      let pythonPath = this.pythonPath;
      if (pythonPath == null) {
        pythonPath = containerContext.infraRoot;
        if (this.mountResources && this.resourcesDirContainerPath != null) {
          pythonPath = `${pythonPath}:${this.resourcesDirContainerPath}`;
        }
        if (this.addPythonPaths != null) {
          pythonPath = `${pythonPath}:${this.addPythonPaths.join(":")}`;
        }
      }
      if (pythonPath != null) env.PYTHONPATH = pythonPath;
    }

    const setFrom = (data: Record<string, unknown> | null): void => {
      if (data == null) return;
      for (const [k, v] of Object.entries(data)) {
        if (v != null) env[k] = String(v);
      }
    };
    setFrom(this.getEnvFileData());
    setFrom(this.getSecretFileData());
    setFrom(this.envVars);
    return env;
  }

  getContainerVolumes(
    containerContext: ContainerContext,
  ): Record<string, { bind: string; mode: string }> {
    if (this.infraRoot == null) {
      logger.error("Invalid infraRoot");
      return {};
    }
    const volumes: Record<string, { bind: string; mode: string }> = {};
    if (this.containerVolumes != null) {
      for (const [k, spec] of Object.entries(this.containerVolumes)) {
        volumes[k] = { bind: spec.bind, mode: spec.mode ?? "rw" };
      }
    }

    if (this.mountInfraDir) {
      volumes[String(this.infraRoot)] = { bind: containerContext.infraRoot, mode: "rw" };
    }
    if (this.createVolume) {
      let volumeHost = this.volumeName ?? `${this.getAppName()}-volume`;
      if (this.volumeDir != null) volumeHost = join(this.infraRoot, this.volumeDir);
      volumes[volumeHost] = { bind: this.volumeContainerPath, mode: "rw" };
    }
    if (this.mountResources) {
      volumes[join(this.infraRoot, this.resourcesDir)] = {
        bind: this.resourcesDirContainerPath,
        mode: "ro",
      };
    }
    if (this.mountConfig) {
      volumes[IXORA_DIR] = {
        bind: `${this.infraDirContainerPath}/.ixora`,
        mode: "ro",
      };
    }
    return volumes;
  }

  getContainerPorts(): Record<string, number | string | [string, number]> {
    const ports: Record<string, number | string | [string, number]> = {
      ...(this.containerPorts ?? {}),
    };
    if (this.openPort) {
      const containerPort = this.containerPort ?? this.portNumber;
      const hostPort = this.hostPort ?? this.portNumber;
      ports[String(containerPort)] = hostPort;
    }
    return ports;
  }

  getContainerCommand(): string[] | null {
    if (typeof this.command === "string") return this.command.trim().split(" ");
    return this.command;
  }

  override buildResources(buildContext: DockerBuildContext): InfraResource[] {
    logger.debug(`------------ Building ${this.getAppName()} ------------`);
    const containerContext = this.getContainerContext();
    const containerEnv = this.getContainerEnv(containerContext);
    const containerVolumes = this.getContainerVolumes(containerContext);
    const containerPorts = this.getContainerPorts();
    const containerCmd = this.getContainerCommand();

    const dockerContainer = new DockerContainer({
      name: this.getContainerName(),
      image: this.getImageStr(),
      entrypoint: this.entrypoint,
      command: containerCmd != null ? containerCmd.join(" ") : null,
      detach: this.containerDetach,
      autoRemove: this.debugMode ? false : this.containerAutoRemove,
      remove: this.debugMode ? false : this.containerRemove,
      healthcheck: this.containerHealthcheck,
      hostname: this.containerHostname,
      labels: this.containerLabels,
      environment: containerEnv,
      network: buildContext.network,
      platform: this.containerPlatform,
      ports: Object.keys(containerPorts).length > 0 ? containerPorts : null,
      restartPolicy: this.containerRestartPolicy,
      stdinOpen: this.containerStdinOpen,
      stderr: this.containerStderr,
      stdout: this.containerStdout,
      tty: this.containerTty,
      user: this.containerUser,
      volumes: Object.keys(containerVolumes).length > 0 ? containerVolumes : null,
      workingDir: this.containerWorkingDir,
      useCache: this.useCache,
    });

    const appResources: InfraResource[] = [];
    // image may be a DockerImage instance authored in the workspace bundle, so
    // check by brand rather than instanceof.
    if (this.image != null && isInfraResource(this.image)) {
      appResources.push(this.image);
    }
    appResources.push(new DockerNetwork({ name: buildContext.network }), dockerContainer);

    logger.debug(`------------ ${this.getAppName()} Built ------------`);
    return appResources;
  }

  override getInfraResources(): DockerResources {
    return new DockerResources({ name: this.getAppName(), apps: [this] });
  }
}

// Keep a value-import of DockerImage so workspace authors can `instanceof` it
// within their own bundle if needed; also documents the supported image type.
export { DockerImage };
