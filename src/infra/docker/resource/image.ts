import { readdirSync } from "node:fs";

import { execa } from "../../../lib/lazy-deps.js";

import { printInfo } from "../../console.js";
import { logger } from "../../logging.js";
import type { DockerApiClient } from "../api-client.js";
import { DockerResource, type DockerResourceOptions } from "./base.js";

export interface DockerImageOptions extends DockerResourceOptions {
  name: string;
  tag?: string | null;
  path?: string | null;
  dockerfile?: string | null;
  pushImage?: boolean;
  useBuildx?: boolean;
  rm?: boolean;
  skipDockerCache?: boolean;
  buildargs?: Record<string, string> | null;
  labels?: Record<string, unknown> | null;
  target?: string | null;
  networkMode?: string | null;
  platform?: string | null;
  platforms?: string[] | null;
}

/** A Docker image. Port of agno's DockerImage (buildx is the default build path). */
export class DockerImage extends DockerResource {
  declare tag: string | null;
  declare path: string | null;
  declare dockerfile: string | null;
  declare pushImage: boolean;
  declare useBuildx: boolean;
  declare rm: boolean;
  declare skipDockerCache: boolean;
  declare buildargs: Record<string, string> | null;
  declare labels: Record<string, unknown> | null;
  declare target: string | null;
  declare networkMode: string | null;
  declare platform: string | null;
  declare platforms: string[] | null;

  constructor(opts: DockerImageOptions) {
    super(opts);
    Object.assign(
      this,
      {
        resourceType: "Image",
        tag: null,
        path: null,
        dockerfile: null,
        pushImage: false,
        useBuildx: true,
        rm: true,
        skipDockerCache: false,
        buildargs: null,
        labels: null,
        target: null,
        networkMode: null,
        platform: null,
        platforms: null,
        // Images are never deleted on `down`; cache is off so they rebuild.
        skipDelete: true,
        useCache: false,
      },
      opts,
    );
  }

  getImageStr(): string {
    return this.tag ? `${this.name}:${this.tag}` : `${this.name}:latest`;
  }

  private async buildx(): Promise<boolean> {
    const args: string[] = ["buildx", "build", "--tag", this.getImageStr()];
    if (this.dockerfile != null) args.push("--file", this.dockerfile);
    if (this.buildargs != null) {
      for (const [k, v] of Object.entries(this.buildargs)) {
        args.push("--build-arg", `${k}=${v}`);
      }
    }
    if (this.skipDockerCache || this.force === true) args.push("--no-cache");
    if (!this.rm) args.push("--rm=false");
    if (this.target != null) args.push("--target", this.target);
    if (this.networkMode != null) args.push("--network", this.networkMode);
    if (this.platforms != null && this.platforms.length > 0) {
      args.push("--platform", this.platforms.join(","));
    } else if (this.platform != null) {
      args.push("--platform", this.platform);
    }
    // agno's buildx gates --pull on `pull` only (it does not force a base-image
    // re-pull on --force); keep parity.
    if (this.pull === true) args.push("--pull");
    args.push(this.pushImage ? "--push" : "--load");
    args.push(this.path ?? ".");

    printInfo(`Building image: ${this.getImageStr()}`);
    try {
      await execa("docker", args, { stdio: "inherit" });
      return true;
    } catch (e) {
      logger.error(`Image build failed: ${String(e)}`);
      return false;
    }
  }

  private async dockerodeBuild(client: DockerApiClient): Promise<boolean> {
    const contextDir = this.path ?? ".";
    printInfo(`Building image: ${this.getImageStr()}`);
    try {
      const src = readdirSync(contextDir);
      const stream = await client.apiClient.buildImage(
        { context: contextDir, src },
        {
          t: this.getImageStr(),
          dockerfile: this.dockerfile ?? undefined,
          nocache: this.skipDockerCache || this.force === true,
          rm: this.rm,
          pull: this.pull === true || this.force === true || undefined,
          buildargs: this.buildargs ?? undefined,
          target: this.target ?? undefined,
          labels: (this.labels ?? undefined) as Record<string, string> | undefined,
          networkmode: this.networkMode ?? undefined,
        },
      );
      await new Promise<void>((resolve, reject) => {
        client.apiClient.modem.followProgress(
          stream,
          (err: Error | null) => (err ? reject(err) : resolve()),
          (event: { stream?: string; error?: string }) => {
            if (event.error) reject(new Error(event.error));
            else if (event.stream) process.stderr.write(event.stream);
          },
        );
      });
      return true;
    } catch (e) {
      logger.error(`Image build failed: ${String(e)}`);
      return false;
    }
  }

  private async buildImage(client: DockerApiClient): Promise<boolean> {
    if (this.useBuildx || (this.platforms != null && this.platforms.length > 0)) {
      return this.buildx();
    }
    return this.dockerodeBuild(client);
  }

  protected override async _read(client: DockerApiClient): Promise<unknown> {
    logger.debug(`Reading: ${this.getImageStr()}`);
    try {
      const info = await client.apiClient.getImage(this.getImageStr()).inspect();
      if (info != null) {
        this.activeResource = info;
        return info;
      }
    } catch {
      logger.debug(`Image ${this.getImageStr()} not found`);
    }
    return null;
  }

  protected override async _create(client: DockerApiClient): Promise<boolean> {
    logger.debug(`Creating: ${this.getResourceName()}`);
    return this.buildImage(client);
  }

  protected override async _update(client: DockerApiClient): Promise<boolean> {
    return this._create(client);
  }

  protected override async _delete(client: DockerApiClient): Promise<boolean> {
    logger.debug(`Deleting: ${this.getResourceName()}`);
    const existing = await this._read(client);
    if (existing == null) {
      logger.debug("No image to delete");
      return true;
    }
    try {
      this.activeResource = null;
      await client.apiClient.getImage(this.getImageStr()).remove({ force: true });
      return true;
    } catch (e) {
      logger.exception(`Error while deleting image: ${String(e)}`);
      return false;
    }
  }

  // agno overrides create() to honor `force` (skip the cache check entirely).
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
