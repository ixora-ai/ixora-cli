import type Docker from "dockerode";

import { logger } from "../../logging.js";
import type { DockerApiClient } from "../api-client.js";
import { DockerResource, type DockerResourceOptions } from "./base.js";

export interface DockerNetworkOptions extends DockerResourceOptions {
  driver?: string | null;
  options?: Record<string, unknown> | null;
  internal?: boolean | null;
  labels?: Record<string, unknown> | null;
  enableIpv6?: boolean | null;
  attachable?: boolean | null;
  scope?: string | null;
  ingress?: boolean | null;
}

/** A Docker network. Port of agno's DockerNetwork (not deleted/updated by default). */
export class DockerNetwork extends DockerResource {
  declare driver: string | null;
  declare options: Record<string, unknown> | null;
  declare internal: boolean | null;
  declare labels: Record<string, unknown> | null;
  declare enableIpv6: boolean | null;
  declare attachable: boolean | null;
  declare scope: string | null;
  declare ingress: boolean | null;

  constructor(opts: DockerNetworkOptions) {
    super(opts);
    Object.assign(
      this,
      {
        resourceType: "Network",
        driver: null,
        options: null,
        internal: null,
        labels: null,
        enableIpv6: null,
        attachable: null,
        scope: null,
        ingress: null,
        // Networks are shared infrastructure: keep them on `down`/`patch`.
        skipDelete: true,
        skipUpdate: true,
      },
      opts,
    );
  }

  protected override async _create(client: DockerApiClient): Promise<boolean> {
    logger.debug(`Creating: ${this.getResourceName()}`);
    const opts: Record<string, unknown> = { Name: this.name };
    if (this.driver != null) opts.Driver = this.driver;
    if (this.internal != null) opts.Internal = this.internal;
    if (this.attachable != null) opts.Attachable = this.attachable;
    if (this.labels != null) opts.Labels = this.labels;
    if (this.options != null) opts.Options = this.options;
    if (this.enableIpv6 != null) opts.EnableIPv6 = this.enableIpv6;
    if (this.scope != null) opts.Scope = this.scope;
    if (this.ingress != null) opts.Ingress = this.ingress;

    const network = await client.apiClient.createNetwork(
      opts as unknown as Docker.NetworkCreateOptions,
    );
    if (network != null) {
      logger.debug(`Network created: ${this.name}`);
      this.activeResource = network;
      return true;
    }
    logger.debug("Network could not be created");
    return false;
  }

  protected override async _read(client: DockerApiClient): Promise<unknown> {
    logger.debug(`Reading: ${this.getResourceName()}`);
    try {
      const networks = await client.apiClient.listNetworks();
      for (const network of networks) {
        if (network.Name === this.name) {
          logger.debug(`Network ${this.name} exists`);
          this.activeResource = network;
          return network;
        }
      }
    } catch {
      logger.debug(`Network ${this.name} not found`);
    }
    return null;
  }

  protected override async _delete(client: DockerApiClient): Promise<boolean> {
    logger.debug(`Deleting: ${this.getResourceName()}`);
    const existing = await this._read(client);
    if (existing == null) return true;
    try {
      this.activeResource = null;
      await client.apiClient.getNetwork(this.name).remove();
    } catch (e) {
      logger.exception(`Error while deleting network: ${String(e)}`);
    }
    try {
      await client.apiClient.getNetwork(this.name).inspect();
    } catch {
      logger.debug("Network is deleted");
      return true;
    }
    return false;
  }
}
