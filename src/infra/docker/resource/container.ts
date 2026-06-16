import type Docker from "dockerode";

import { printInfo } from "../../console.js";
import { logger } from "../../logging.js";
import type { DockerApiClient } from "../api-client.js";
import { DockerResource, type DockerResourceOptions } from "./base.js";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

type EnvInput = Record<string, unknown> | string[];
type PortsInput = Record<string, number | string | [string, number]>;
type VolumesInput = Record<string, { bind: string; mode?: string }> | string[];

export interface DockerContainerOptions extends DockerResourceOptions {
  name: string;
  image?: string | null;
  command?: string | string[] | null;
  entrypoint?: string | string[] | null;

  autoRemove?: boolean;
  detach?: boolean;
  remove?: boolean | null;
  restartPolicy?: { Name: string; MaximumRetryCount?: number } | null;

  environment?: EnvInput | null;
  healthcheck?: Record<string, unknown> | null;
  hostname?: string | null;
  labels?: Record<string, string> | null;
  network?: string | null;
  networkMode?: string | null;
  platform?: string | null;

  ports?: PortsInput | null;
  stdinOpen?: boolean | null;
  stdout?: boolean | null;
  stderr?: boolean | null;
  tty?: boolean | null;

  volumes?: VolumesInput | null;
  workingDir?: string | null;
  user?: string | number | null;
  devices?: string[] | null;
}

function toArray(v: string | string[] | null | undefined): string[] | undefined {
  if (v == null) return undefined;
  if (Array.isArray(v)) return v;
  const trimmed = v.trim();
  return trimmed === "" ? undefined : trimmed.split(/\s+/);
}

function toEnvArray(env: EnvInput | null): string[] | undefined {
  if (env == null) return undefined;
  if (Array.isArray(env)) return env;
  return Object.entries(env).map(([k, v]) => `${k}=${String(v)}`);
}

function portKey(k: string): string {
  return k.includes("/") ? k : `${k}/tcp`;
}

/** A Docker container. Port of agno's DockerContainer. */
export class DockerContainer extends DockerResource {
  declare image: string | null;
  declare command: string | string[] | null;
  declare entrypoint: string | string[] | null;
  declare autoRemove: boolean;
  declare detach: boolean;
  declare remove: boolean | null;
  declare restartPolicy: { Name: string; MaximumRetryCount?: number } | null;
  declare environment: EnvInput | null;
  declare healthcheck: Record<string, unknown> | null;
  declare hostname: string | null;
  declare labels: Record<string, string> | null;
  declare network: string | null;
  declare networkMode: string | null;
  declare platform: string | null;
  declare ports: PortsInput | null;
  declare stdinOpen: boolean | null;
  declare stdout: boolean | null;
  declare stderr: boolean | null;
  declare tty: boolean | null;
  declare volumes: VolumesInput | null;
  declare workingDir: string | null;
  declare user: string | number | null;
  declare devices: string[] | null;
  declare containerStatus: string | null;

  constructor(opts: DockerContainerOptions) {
    super(opts);
    Object.assign(
      this,
      {
        resourceType: "Container",
        image: null,
        command: null,
        entrypoint: null,
        autoRemove: true,
        detach: true,
        remove: null,
        restartPolicy: null,
        environment: null,
        healthcheck: null,
        hostname: null,
        labels: null,
        network: null,
        networkMode: null,
        platform: null,
        ports: null,
        stdinOpen: null,
        stdout: null,
        stderr: null,
        tty: null,
        volumes: null,
        workingDir: null,
        user: null,
        devices: null,
        containerStatus: null,
      },
      opts,
    );
  }

  private buildCreateOptions(): Docker.ContainerCreateOptions {
    const opts: Record<string, unknown> = { name: this.name, Image: this.image };

    const cmd = toArray(this.command);
    if (cmd) opts.Cmd = cmd;
    const entrypoint = toArray(this.entrypoint);
    if (entrypoint) opts.Entrypoint = entrypoint;
    const env = toEnvArray(this.environment);
    if (env) opts.Env = env;
    if (this.labels != null) opts.Labels = this.labels;
    if (this.hostname != null) opts.Hostname = this.hostname;
    if (this.user != null) opts.User = String(this.user);
    if (this.workingDir != null) opts.WorkingDir = this.workingDir;
    if (this.tty != null) opts.Tty = this.tty;
    if (this.stdinOpen != null) opts.OpenStdin = this.stdinOpen;
    if (this.stdout != null) opts.AttachStdout = this.stdout;
    if (this.stderr != null) opts.AttachStderr = this.stderr;
    if (this.healthcheck != null) opts.Healthcheck = this.healthcheck;
    if (this.platform != null) opts.platform = this.platform;

    const exposedPorts: Record<string, Record<string, never>> = {};
    const portBindings: Record<string, Array<{ HostIp?: string; HostPort: string }>> = {};
    if (this.ports != null) {
      for (const [k, v] of Object.entries(this.ports)) {
        const key = portKey(k);
        exposedPorts[key] = {};
        if (Array.isArray(v)) portBindings[key] = [{ HostIp: v[0], HostPort: String(v[1]) }];
        else portBindings[key] = [{ HostPort: String(v) }];
      }
      if (Object.keys(exposedPorts).length > 0) opts.ExposedPorts = exposedPorts;
    }

    const binds: string[] = [];
    if (this.volumes != null) {
      if (Array.isArray(this.volumes)) binds.push(...this.volumes);
      else {
        for (const [src, spec] of Object.entries(this.volumes)) {
          binds.push(`${src}:${spec.bind}${spec.mode ? `:${spec.mode}` : ""}`);
        }
      }
    }

    const hostConfig: Record<string, unknown> = {};
    if (binds.length > 0) hostConfig.Binds = binds;
    if (Object.keys(portBindings).length > 0) hostConfig.PortBindings = portBindings;
    if (this.restartPolicy != null) hostConfig.RestartPolicy = this.restartPolicy;
    if (this.autoRemove || this.remove) hostConfig.AutoRemove = true;
    const netMode = this.networkMode ?? this.network;
    if (netMode != null) hostConfig.NetworkMode = netMode;
    if (this.devices != null) {
      hostConfig.Devices = this.devices.map((d) => {
        const [host, cont = host, perms = "rwm"] = d.split(":");
        return { PathOnHost: host, PathInContainer: cont, CgroupPermissions: perms };
      });
    }
    if (Object.keys(hostConfig).length > 0) opts.HostConfig = hostConfig;

    return opts as unknown as Docker.ContainerCreateOptions;
  }

  private async pullImage(client: DockerApiClient): Promise<void> {
    if (this.image == null) return;
    const stream = await client.apiClient.pull(
      this.image,
      this.platform != null ? { platform: this.platform } : {},
    );
    await new Promise<void>((resolve, reject) => {
      client.apiClient.modem.followProgress(stream, (err: Error | null) =>
        err ? reject(err) : resolve(),
      );
    });
  }

  private async runContainer(client: DockerApiClient): Promise<Docker.Container> {
    printInfo(`Starting container: ${this.name}`);
    if (this.pull) {
      try {
        await this.pullImage(client);
      } catch (e) {
        logger.debug(`Could not pull image: ${this.image}: ${String(e)}`);
      }
    }
    const container = await client.apiClient.createContainer(this.buildCreateOptions());
    await container.start();
    return container;
  }

  protected override async _read(client: DockerApiClient): Promise<unknown> {
    logger.debug(`Reading: ${this.getResourceName()}`);
    try {
      const containers = await client.apiClient.listContainers({
        all: true,
        filters: { name: [this.name] },
      });
      for (const info of containers) {
        if (info.Names?.some((n) => n === `/${this.name}` || n === this.name)) {
          logger.debug(`Container ${this.name} exists`);
          const handle = client.apiClient.getContainer(info.Id);
          this.activeResource = handle;
          this.containerStatus = info.State ?? null;
          return handle;
        }
      }
    } catch {
      logger.debug(`Container ${this.name} not found`);
    }
    return null;
  }

  protected override async _create(client: DockerApiClient): Promise<boolean> {
    logger.debug(`Creating: ${this.getResourceName()}`);
    const existing = (await this._read(client)) as Docker.Container | null;
    if (existing != null) {
      printInfo(`Deleting container ${this.name}`);
      await this._delete(client);
    }

    const container = await this.runContainer(client);
    let status: string | null = null;
    for (let i = 0; i < 15; i++) {
      const info = (await container.inspect()) as { State?: { Status?: string } };
      status = info.State?.Status ?? null;
      this.containerStatus = status;
      if (status === "running" || status === "created") break;
      await sleep(1000);
    }
    printInfo(`Container Status: ${status}`);
    if (status === "running" || status === "created") {
      this.activeResource = container;
      return true;
    }
    logger.debug("Container not found");
    return false;
  }

  protected override async _update(client: DockerApiClient): Promise<boolean> {
    return this._create(client);
  }

  protected override async _delete(client: DockerApiClient): Promise<boolean> {
    logger.debug(`Deleting: ${this.getResourceName()}`);
    const existing = (await this._read(client)) as Docker.Container | null;
    if (existing == null) return true;
    try {
      this.activeResource = null;
      try {
        await existing.stop();
      } catch (e) {
        logger.debug(`Could not stop container: ${String(e)}`);
      }
      if (!this.remove) {
        try {
          await existing.remove();
        } catch (e) {
          logger.debug(`Could not remove container: ${String(e)}`);
        }
      }
    } catch (e) {
      logger.exception(`Error while deleting container: ${String(e)}`);
    }
    for (let i = 0; i < 10; i++) {
      try {
        await existing.inspect();
        await sleep(1000);
      } catch {
        logger.debug("Container is deleted");
        return true;
      }
    }
    return true;
  }

  override async isActive(client: DockerApiClient): Promise<boolean> {
    const container = (await this.read(client)) as Docker.Container | null;
    if (container == null) return false;
    if (this.containerStatus === "exited" || this.containerStatus === "paused") {
      logger.debug(`Container status: ${this.containerStatus}`);
      return false;
    }
    return true;
  }

  override async create(dockerClient?: DockerApiClient): Promise<boolean> {
    const client = dockerClient ?? this.getDockerClient();
    if (this.force !== true) {
      if (this.useCache && (await this.isActive(client))) {
        printInfo(`${this.getResourceType()}: ${this.getResourceName()} already exists`);
        return true;
      }
    }
    const created = await this._create(client);
    if (created) {
      printInfo(`${this.getResourceType()}: ${this.getResourceName()} created`);
      return true;
    }
    logger.error(`Failed to create ${this.getResourceType()}: ${this.getResourceName()}`);
    return false;
  }
}
