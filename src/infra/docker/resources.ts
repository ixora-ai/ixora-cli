import { DEFAULT_INFRA_NETWORK } from "../constants.js";
import { confirmYesNo, printHeading, printInfo } from "../console.js";
import { logger } from "../logging.js";
import {
  InfraResources,
  type CreateResourcesOptions,
  type InfraResourcesOptions,
  type ResourceCount,
} from "../base/resources.js";
import { isInfraResource } from "../base/resource.js";
import { isInfraApp } from "../base/app.js";
import { DockerApiClient } from "./api-client.js";
import type { DockerBuildContext } from "./context.js";
import type { DockerApp } from "./app/base.js";
import type { DockerResource } from "./resource/base.js";
import { installOrderOf } from "./resource/types.js";

export interface DockerResourcesOptions extends InfraResourcesOptions {
  env?: string;
  infra?: string;
  network?: string;
  baseUrl?: string | null;
  apps?: DockerApp[] | null;
  resources?: DockerResource[] | null;
}

function containsByKey(list: DockerResource[], r: DockerResource): boolean {
  return list.some((x) => x.resourceKey() === r.resourceKey());
}

function isDockerContainer(r: DockerResource): boolean {
  return r.getResourceType() === "Container";
}

/** A group of Docker resources/apps managed together. Port of DockerResources. */
export class DockerResources extends InfraResources {
  declare env: string;
  declare infra: string;
  declare network: string;
  declare baseUrl: string | null;
  declare apps: DockerApp[] | null;
  declare resources: DockerResource[] | null;

  private _apiClient: DockerApiClient | null = null;

  constructor(opts: DockerResourcesOptions = {}) {
    super(opts);
    Object.assign(
      this,
      {
        env: "dev",
        infra: "docker",
        network: DEFAULT_INFRA_NETWORK,
        baseUrl: null,
        apps: null,
        resources: null,
      },
      opts,
    );
  }

  get dockerClient(): DockerApiClient {
    if (this._apiClient == null) {
      this._apiClient = new DockerApiClient({ baseUrl: this.baseUrl });
    }
    return this._apiClient;
  }

  private buildContext(): DockerBuildContext {
    return { network: this.network };
  }

  /** Collect the resources to act on from `resources` + `apps` (shared by all ops). */
  private collectResources(
    mode: "create" | "delete" | "update",
    groupFilter?: string | null,
    nameFilter?: string | null,
    typeFilter?: string | null,
  ): DockerResource[] {
    const out: DockerResource[] = [];
    const should = (r: DockerResource): boolean =>
      mode === "create"
        ? r.shouldCreate(groupFilter, nameFilter, typeFilter)
        : mode === "delete"
          ? r.shouldDelete(groupFilter, nameFilter, typeFilter)
          : r.shouldUpdate(groupFilter, nameFilter, typeFilter);

    if (this.resources != null) {
      for (const r of this.resources) {
        r.setInfraSettings(this.infraSettings);
        if (r.group == null && this.name != null) r.group = this.name;
        if (should(r)) {
          r.setInfraSettings(this.infraSettings);
          out.push(r);
        }
      }
    }

    const apps: DockerApp[] = [];
    if (this.apps != null) {
      for (const app of this.apps) {
        if (app.group == null && this.name != null) app.group = this.name;
        const appShould =
          mode === "create"
            ? app.shouldCreate(groupFilter)
            : mode === "delete"
              ? app.shouldDelete(groupFilter)
              : app.shouldUpdate(groupFilter);
        if (appShould) apps.push(app);
      }
    }

    if (apps.length > 0) {
      logger.debug(`Found ${apps.length} apps to ${mode}`);
      for (const app of apps) {
        app.setInfraSettings(this.infraSettings);
        const appResources = app.getResources(this.buildContext());
        if (appResources.length === 0) continue;

        // Only `create` follows app-level DockerApp dependencies (matches agno,
        // which comments the equivalent out for delete/update).
        if (mode === "create" && app.dependsOn != null) {
          for (const dep of app.dependsOn) {
            if (isInfraApp(dep)) {
              (dep as DockerApp).setInfraSettings(this.infraSettings);
              const depResources = (dep as DockerApp).getResources(this.buildContext());
              for (const dr of depResources) {
                if (isInfraResource(dr)) out.push(dr as unknown as DockerResource);
              }
            }
          }
        }

        for (const ar of appResources) {
          if (!isInfraResource(ar)) continue;
          const dr = ar as unknown as DockerResource;
          if (should(dr)) out.push(dr);
        }
      }
    }
    return out;
  }

  private dedupe(list: DockerResource[]): DockerResource[] {
    const out: DockerResource[] = [];
    for (const r of list) if (!containsByKey(out, r)) out.push(r);
    return out;
  }

  /** Order deps before the resource (create/update). */
  private depsBefore(resources: DockerResource[]): DockerResource[] {
    const final: DockerResource[] = [];
    for (const r of resources) {
      const deps = (r.dependsOn ?? []).filter(isInfraResource) as unknown as DockerResource[];
      if (r.dependsOn != null) {
        for (const dep of deps) if (!containsByKey(final, dep)) final.push(dep);
        if (!containsByKey(final, r)) final.push(r);
      } else if (!containsByKey(final, r)) {
        final.push(r);
      }
    }
    return final;
  }

  /** Order resource before its (reversed) deps (delete). */
  private depsAfterReversed(resources: DockerResource[]): DockerResource[] {
    const final: DockerResource[] = [];
    for (const r of resources) {
      if (r.dependsOn != null) {
        r.dependsOn.reverse();
        const deps = r.dependsOn.filter(isInfraResource) as unknown as DockerResource[];
        for (const dep of deps) {
          const idx = final.findIndex((x) => x.resourceKey() === dep.resourceKey());
          if (idx !== -1) final.splice(idx, 1);
        }
        if (!containsByKey(final, r)) final.push(r);
        for (const dep of deps) if (!containsByKey(final, dep)) final.push(dep);
      } else if (!containsByKey(final, r)) {
        final.push(r);
      }
    }
    return final;
  }

  private printList(verb: string, resources: DockerResource[]): void {
    for (const r of resources) {
      printInfo(`  -+-> ${r.getResourceType()}: ${r.getResourceName()}`);
    }
    printInfo(`\nNetwork: ${this.network}`);
    printInfo(`Total ${resources.length} resources`);
    void verb;
  }

  override async createResources(opts: CreateResourcesOptions = {}): Promise<ResourceCount> {
    const { groupFilter, nameFilter, typeFilter, dryRun, autoConfirm, force, pull } = opts;
    logger.debug("-*- Creating DockerResources");

    let resources = this.collectResources("create", groupFilter, nameFilter, typeFilter);
    resources.sort((a, b) => installOrderOf(a) - installOrderOf(b));
    resources = this.dedupe(resources);
    const final = this.depsBefore(resources);

    const total = final.length;
    let created = 0;
    if (total === 0) return [0, 0];

    if (dryRun) {
      printHeading("--**- Docker resources to create:");
      this.printList("create", final);
      return [0, 0];
    }
    if (!autoConfirm) {
      printHeading("\n--**-- Confirm resources to create:");
      this.printList("create", final);
      if (!(await confirmYesNo("\nConfirm deploy"))) {
        printInfo("-*- Skipping create");
        return [0, 0];
      }
    }

    for (const resource of final) {
      printInfo(`\n-==+==- ${resource.getResourceType()}: ${resource.getResourceName()}`);
      if (force === true) resource.force = true;
      if (pull === true) resource.pull = true;
      if (isDockerContainer(resource)) {
        const c = resource as unknown as { network: string | null };
        if (c.network == null && this.network != null) c.network = this.network;
      }
      try {
        if (await resource.create(this.dockerClient)) {
          created += 1;
        } else if (
          this.infraSettings != null &&
          !this.infraSettings.continueOnCreateFailure
        ) {
          return [created, total];
        }
      } catch (e) {
        logger.error(
          `Failed to create ${resource.getResourceType()}: ${resource.getResourceName()}`,
        );
        logger.error(e);
      }
    }

    printHeading(`\n--**-- Resources created: ${created}/${total}`);
    if (created !== total) {
      logger.error(`Resources created: ${created} do not match resources required: ${total}`);
    }
    return [created, total];
  }

  override async deleteResources(
    opts: Omit<CreateResourcesOptions, "pull"> = {},
  ): Promise<ResourceCount> {
    const { groupFilter, nameFilter, typeFilter, dryRun, autoConfirm, force } = opts;
    logger.debug("-*- Deleting DockerResources");

    let resources = this.collectResources("delete", groupFilter, nameFilter, typeFilter);
    resources.sort((a, b) => installOrderOf(b) - installOrderOf(a)); // reverse
    resources = this.dedupe(resources);
    const final = this.depsAfterReversed(resources);

    const total = final.length;
    let deleted = 0;
    if (total === 0) return [0, 0];

    if (dryRun) {
      printHeading("--**- Docker resources to delete:");
      this.printList("delete", final);
      return [0, 0];
    }
    if (!autoConfirm) {
      printHeading("\n--**-- Confirm resources to delete:");
      this.printList("delete", final);
      if (!(await confirmYesNo("\nConfirm delete"))) {
        printInfo("-*- Skipping delete");
        return [0, 0];
      }
    }

    for (const resource of final) {
      printInfo(`\n-==+==- ${resource.getResourceType()}: ${resource.getResourceName()}`);
      if (force === true) resource.force = true;
      if (isDockerContainer(resource)) {
        const c = resource as unknown as { network: string | null };
        if (c.network == null && this.network != null) c.network = this.network;
      }
      try {
        if (await resource.delete(this.dockerClient)) {
          deleted += 1;
        } else if (
          this.infraSettings != null &&
          !this.infraSettings.continueOnDeleteFailure
        ) {
          return [deleted, total];
        }
      } catch (e) {
        logger.error(
          `Failed to delete ${resource.getResourceType()}: ${resource.getResourceName()}`,
        );
        logger.error(e);
      }
    }

    printHeading(`\n--**-- Resources deleted: ${deleted}/${total}`);
    if (deleted !== total) {
      logger.error(`Resources deleted: ${deleted} do not match resources required: ${total}`);
    }
    return [deleted, total];
  }

  override async updateResources(opts: CreateResourcesOptions = {}): Promise<ResourceCount> {
    const { groupFilter, nameFilter, typeFilter, dryRun, autoConfirm, force, pull } = opts;
    logger.debug("-*- Updating DockerResources");

    let resources = this.collectResources("update", groupFilter, nameFilter, typeFilter);
    resources.sort((a, b) => installOrderOf(b) - installOrderOf(a)); // reverse (matches agno)
    resources = this.dedupe(resources);
    const final = this.depsBefore(resources);

    const total = final.length;
    let updated = 0;
    if (total === 0) return [0, 0];

    if (dryRun) {
      printHeading("--**- Docker resources to update:");
      this.printList("update", final);
      return [0, 0];
    }
    if (!autoConfirm) {
      printHeading("\n--**-- Confirm resources to update:");
      this.printList("update", final);
      if (!(await confirmYesNo("\nConfirm patch"))) {
        printInfo("-*- Skipping update");
        return [0, 0];
      }
    }

    for (const resource of final) {
      printInfo(`\n-==+==- ${resource.getResourceType()}: ${resource.getResourceName()}`);
      if (force === true) resource.force = true;
      if (pull === true) resource.pull = true;
      if (isDockerContainer(resource)) {
        const c = resource as unknown as { network: string | null };
        if (c.network == null && this.network != null) c.network = this.network;
      }
      try {
        if (await resource.update(this.dockerClient)) {
          updated += 1;
        } else if (
          this.infraSettings != null &&
          !this.infraSettings.continueOnPatchFailure
        ) {
          return [updated, total];
        }
      } catch (e) {
        logger.error(
          `Failed to update ${resource.getResourceType()}: ${resource.getResourceName()}`,
        );
        logger.error(e);
      }
    }

    printHeading(`\n--**-- Resources updated: ${updated}/${total}`);
    if (updated !== total) {
      logger.error(`Resources updated: ${updated} do not match resources required: ${total}`);
    }
    return [updated, total];
  }
}
