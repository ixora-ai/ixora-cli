import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import { stringify as stringifyYaml, parse as parseYaml } from "yaml";

import { writePrivateFile } from "../../lib/private-file.js";
import { logger } from "../logging.js";
import { InfraBase, type InfraBaseOptions } from "./base.js";

export interface InfraResourceOptions extends InfraBaseOptions {
  name: string;
  resourceType?: string | null;
  resourceTypeList?: string[] | null;
}

const INFRA_RESOURCE_DEFAULTS = {
  resourceType: null,
  resourceTypeList: null,
  activeResource: null,
  resourceCreated: false,
  resourceUpdated: false,
  resourceDeleted: false,
};

/** Base class for infrastructure resources. Port of agno's InfraResource. */
export class InfraResource extends InfraBase {
  declare name: string;
  declare resourceType: string | null;
  declare resourceTypeList: string[] | null;

  declare activeResource: unknown;
  declare resourceCreated: boolean;
  declare resourceUpdated: boolean;
  declare resourceDeleted: boolean;

  constructor(opts: InfraResourceOptions) {
    super(opts);
    Object.assign(this, INFRA_RESOURCE_DEFAULTS, opts);
  }

  override get __isIxoraInfra(): true {
    return true;
  }

  get __infraKind(): "resource" {
    return "resource";
  }

  // Lifecycle — overridden by backend resources (Docker).
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async read(_client: unknown): Promise<unknown> {
    throw new Error("read not implemented");
  }
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async isActive(_client: unknown): Promise<boolean> {
    throw new Error("isActive not implemented");
  }
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async create(_client: unknown): Promise<boolean> {
    throw new Error("create not implemented");
  }
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async update(_client: unknown): Promise<boolean> {
    throw new Error("update not implemented");
  }
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async delete(_client: unknown): Promise<boolean> {
    throw new Error("delete not implemented");
  }

  getResourceName(): string {
    return this.name || this.constructor.name;
  }

  getResourceType(): string {
    return this.resourceType ?? this.constructor.name;
  }

  getResourceTypeList(): string[] {
    if (this.resourceTypeList == null) return [this.getResourceType().toLowerCase()];
    const typeList = this.resourceTypeList.map((t) => t.toLowerCase());
    const ownType = this.getResourceType().toLowerCase();
    if (!typeList.includes(ownType)) typeList.push(ownType);
    return typeList;
  }

  /** Stable identity used for dedup (replaces agno's __hash__/__eq__). */
  resourceKey(): string {
    return `${this.getResourceType()}:${this.getResourceName()}`;
  }

  private resolveIoDir(kind: "input" | "output"): string | null {
    const infraDir = this.infraDir;
    if (infraDir == null) return null;
    const explicit = kind === "input" ? this.inputDir : this.outputDir;
    let dir = explicit != null ? join(infraDir, explicit) : join(infraDir, kind);
    if (explicit == null) {
      if (this.env != null) dir = join(dir, this.env);
      if (this.group != null) dir = join(dir, this.group);
      dir = join(dir, this.getResourceType().toLowerCase());
    }
    return join(dir, `${this.getResourceName()}.yaml`);
  }

  getInputFilePath(): string | null {
    return this.resolveIoDir("input");
  }

  getOutputFilePath(): string | null {
    return this.resolveIoDir("output");
  }

  saveOutputFile(): boolean {
    const outputFilePath = this.getOutputFilePath();
    if (outputFilePath == null) return false;
    try {
      mkdirSync(dirname(outputFilePath), { recursive: true });
      // `docker inspect` output carries the container's Env, secrets included.
      writePrivateFile(outputFilePath, stringifyYaml(this.activeResource ?? null));
      logger.info(`Resource saved to: ${outputFilePath}`);
      return true;
    } catch (e) {
      logger.error(`Could not write ${this.getResourceName()} to file: ${String(e)}`);
      return false;
    }
  }

  readResourceFromFile(): Record<string, unknown> | null {
    const outputFilePath = this.getOutputFilePath();
    if (outputFilePath == null || !existsSync(outputFilePath)) return null;
    try {
      const data = parseYaml(readFileSync(outputFilePath, "utf8"));
      if (data != null && typeof data === "object") {
        return data as Record<string, unknown>;
      }
      logger.warning(`Could not read ${this.getResourceName()} from ${outputFilePath}`);
    } catch (e) {
      logger.error(`Could not read ${this.getResourceName()} from file: ${String(e)}`);
    }
    return null;
  }

  deleteOutputFile(): boolean {
    const outputFilePath = this.getOutputFilePath();
    if (outputFilePath == null || !existsSync(outputFilePath)) return false;
    try {
      rmSync(outputFilePath);
      logger.debug(`Output file deleted: ${outputFilePath}`);
      return true;
    } catch (e) {
      logger.error(`Could not delete output file: ${String(e)}`);
      return false;
    }
  }

  matchesFilters(
    groupFilter?: string | null,
    nameFilter?: string | null,
    typeFilter?: string | null,
  ): boolean {
    if (groupFilter != null) {
      const groupName = this.getGroupName();
      if (groupName == null || !groupName.includes(groupFilter)) return false;
    }
    if (nameFilter != null) {
      const resourceName = this.getResourceName();
      if (resourceName == null || !resourceName.includes(nameFilter)) return false;
    }
    if (typeFilter != null) {
      const typeList = this.getResourceTypeList();
      if (!typeList.includes(typeFilter.toLowerCase())) return false;
    }
    return true;
  }

  shouldCreate(
    groupFilter?: string | null,
    nameFilter?: string | null,
    typeFilter?: string | null,
  ): boolean {
    if (!this.enabled || this.skipCreate) return false;
    return this.matchesFilters(groupFilter, nameFilter, typeFilter);
  }

  shouldDelete(
    groupFilter?: string | null,
    nameFilter?: string | null,
    typeFilter?: string | null,
  ): boolean {
    if (!this.enabled || this.skipDelete) return false;
    return this.matchesFilters(groupFilter, nameFilter, typeFilter);
  }

  shouldUpdate(
    groupFilter?: string | null,
    nameFilter?: string | null,
    typeFilter?: string | null,
  ): boolean {
    if (!this.enabled || this.skipUpdate) return false;
    return this.matchesFilters(groupFilter, nameFilter, typeFilter);
  }
}

export function isInfraResource(o: unknown): o is InfraResource {
  return (
    o != null &&
    typeof o === "object" &&
    (o as { __infraKind?: unknown }).__infraKind === "resource"
  );
}
