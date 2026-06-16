import { logger } from "../../logging.js";
import type { DockerApiClient } from "../api-client.js";
import { DockerResource, type DockerResourceOptions } from "./base.js";

export interface DockerVolumeOptions extends DockerResourceOptions {
  driver?: string | null;
  driverOpts?: Record<string, string> | null;
  labels?: Record<string, unknown> | null;
}

/** A Docker volume. Port of agno's DockerVolume. */
export class DockerVolume extends DockerResource {
  declare driver: string | null;
  declare driverOpts: Record<string, string> | null;
  declare labels: Record<string, unknown> | null;

  constructor(opts: DockerVolumeOptions) {
    super(opts);
    Object.assign(
      this,
      { resourceType: "Volume", driver: null, driverOpts: null, labels: null },
      opts,
    );
  }

  protected override async _create(client: DockerApiClient): Promise<boolean> {
    logger.debug(`Creating: ${this.getResourceName()}`);
    const opts: Record<string, unknown> = { Name: this.name };
    if (this.driver != null) opts.Driver = this.driver;
    if (this.driverOpts != null) opts.DriverOpts = this.driverOpts;
    if (this.labels != null) opts.Labels = this.labels;

    const volume = await client.apiClient.createVolume(opts);
    if (volume != null) {
      logger.debug(`Volume created: ${this.name}`);
      this.activeResource = volume;
      return true;
    }
    return false;
  }

  protected override async _read(client: DockerApiClient): Promise<unknown> {
    logger.debug(`Reading: ${this.getResourceName()}`);
    try {
      const result = await client.apiClient.listVolumes();
      const volumes = result?.Volumes ?? [];
      for (const volume of volumes) {
        if (volume.Name === this.name) {
          logger.debug(`Volume ${this.name} exists`);
          this.activeResource = volume;
          return volume;
        }
      }
    } catch {
      logger.debug(`Volume ${this.name} not found`);
    }
    return null;
  }

  protected override async _delete(client: DockerApiClient): Promise<boolean> {
    logger.debug(`Deleting: ${this.getResourceName()}`);
    const existing = await this._read(client);
    if (existing == null) return true;
    try {
      this.activeResource = null;
      await client.apiClient.getVolume(this.name).remove({ force: true });
    } catch (e) {
      logger.exception(`Error while deleting volume: ${String(e)}`);
    }
    try {
      await client.apiClient.getVolume(this.name).inspect();
    } catch {
      logger.debug("Volume is deleted");
      return true;
    }
    return false;
  }
}
