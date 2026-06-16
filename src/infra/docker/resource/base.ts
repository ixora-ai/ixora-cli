import { printInfo } from "../../console.js";
import { logger } from "../../logging.js";
import { InfraResource, type InfraResourceOptions } from "../../base/resource.js";
import { DockerApiClient } from "../api-client.js";

export interface DockerResourceOptions extends InfraResourceOptions {
  id?: string | null;
  shortId?: string | null;
  attrs?: Record<string, unknown> | null;
  pull?: boolean | null;
}

const DOCKER_RESOURCE_DEFAULTS = {
  id: null,
  shortId: null,
  attrs: null,
  pull: null,
};

/** Base class for Docker resources. Port of agno's DockerResource. */
export class DockerResource extends InfraResource {
  declare id: string | null;
  declare shortId: string | null;
  declare attrs: Record<string, unknown> | null;
  declare pull: boolean | null;

  protected dockerClient: DockerApiClient | null = null;

  constructor(opts: DockerResourceOptions) {
    super(opts);
    Object.assign(this, DOCKER_RESOURCE_DEFAULTS, opts);
  }

  getDockerClient(): DockerApiClient {
    if (this.dockerClient != null) return this.dockerClient;
    this.dockerClient = new DockerApiClient();
    return this.dockerClient;
  }

  // ---- Backend hooks (overridden by concrete resources) ----
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  protected async _read(_client: DockerApiClient): Promise<unknown> {
    logger.warning(`@_read method not defined for ${this.getResourceName()}`);
    return true;
  }
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  protected async _create(_client: DockerApiClient): Promise<boolean> {
    logger.warning(`@_create method not defined for ${this.getResourceName()}`);
    return true;
  }
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  protected async _update(_client: DockerApiClient): Promise<boolean> {
    logger.warning(`@_update method not defined for ${this.getResourceName()}`);
    return true;
  }
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  protected async _delete(_client: DockerApiClient): Promise<boolean> {
    logger.warning(`@_delete method not defined for ${this.getResourceName()}`);
    return false;
  }

  // ---- Public lifecycle wrappers (exact port of base.py) ----

  override async read(dockerClient?: DockerApiClient): Promise<unknown> {
    if (this.useCache && this.activeResource != null) return this.activeResource;
    if (this.skipRead) {
      printInfo(`Skipping read: ${this.getResourceName()}`);
      return true;
    }
    const client = dockerClient ?? this.getDockerClient();
    return this._read(client);
  }

  override async isActive(dockerClient: DockerApiClient): Promise<boolean> {
    this.activeResource = await this._read(dockerClient);
    return this.activeResource != null;
  }

  override async create(dockerClient?: DockerApiClient): Promise<boolean> {
    if (this.skipCreate) {
      printInfo(`Skipping create: ${this.getResourceName()}`);
      return true;
    }
    const client = dockerClient ?? this.getDockerClient();
    if (this.useCache && (await this.isActive(client))) {
      this.resourceCreated = true;
      printInfo(`${this.getResourceType()}: ${this.getResourceName()} already exists`);
    } else {
      this.resourceCreated = await this._create(client);
      if (this.resourceCreated) {
        printInfo(`${this.getResourceType()}: ${this.getResourceName()} created`);
      }
    }
    if (this.resourceCreated) {
      if (this.saveOutput) this.saveOutputFile();
      logger.debug(`Running post-create for ${this.getResourceType()}: ${this.getResourceName()}`);
      return this.postCreate(client);
    }
    logger.error(`Failed to create ${this.getResourceType()}: ${this.getResourceName()}`);
    return this.resourceCreated;
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  protected async postCreate(_client: DockerApiClient): Promise<boolean> {
    return true;
  }

  override async update(dockerClient?: DockerApiClient): Promise<boolean> {
    if (this.skipUpdate) {
      printInfo(`Skipping update: ${this.getResourceName()}`);
      return true;
    }
    const client = dockerClient ?? this.getDockerClient();
    if (await this.isActive(client)) {
      this.resourceUpdated = await this._update(client);
    } else {
      printInfo(`${this.getResourceType()}: ${this.getResourceName()} not active, creating...`);
      return this.create(client);
    }
    if (this.resourceUpdated) {
      printInfo(`${this.getResourceType()}: ${this.getResourceName()} updated`);
      if (this.saveOutput) this.saveOutputFile();
      logger.debug(`Running post-update for ${this.getResourceType()}: ${this.getResourceName()}`);
      return this.postUpdate(client);
    }
    logger.error(`Failed to update ${this.getResourceType()}: ${this.getResourceName()}`);
    return this.resourceUpdated;
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  protected async postUpdate(_client: DockerApiClient): Promise<boolean> {
    return true;
  }

  override async delete(dockerClient?: DockerApiClient): Promise<boolean> {
    if (this.skipDelete) {
      printInfo(`Skipping delete: ${this.getResourceName()}`);
      return true;
    }
    const client = dockerClient ?? this.getDockerClient();
    if (await this.isActive(client)) {
      this.resourceDeleted = await this._delete(client);
    } else {
      printInfo(`${this.getResourceType()}: ${this.getResourceName()} does not exist`);
      return true;
    }
    if (this.resourceDeleted) {
      printInfo(`${this.getResourceType()}: ${this.getResourceName()} deleted`);
      if (this.saveOutput) this.deleteOutputFile();
      logger.debug(`Running post-delete for ${this.getResourceType()}: ${this.getResourceName()}`);
      return this.postDelete(client);
    }
    logger.error(`Failed to delete ${this.getResourceType()}: ${this.getResourceName()}`);
    return this.resourceDeleted;
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  protected async postDelete(_client: DockerApiClient): Promise<boolean> {
    return true;
  }
}
