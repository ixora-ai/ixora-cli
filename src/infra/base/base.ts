import { existsSync, readFileSync } from "node:fs";

import { parse as parseYaml } from "yaml";

import { getInfraDirPath } from "../helpers.js";
import { logger } from "../logging.js";
import type { InfraSettings } from "../settings.js";

/**
 * Options accepted by {@link InfraBase} (and inherited by every resource/app).
 * Mirrors agno's InfraBase fields, camelCased for the TS public API.
 */
export interface InfraBaseOptions {
  name?: string | null;
  group?: string | null;
  env?: string | null;
  infra?: string | null;
  enabled?: boolean;

  skipCreate?: boolean;
  skipRead?: boolean;
  skipUpdate?: boolean;
  skipDelete?: boolean;
  recreateOnUpdate?: boolean;

  useCache?: boolean;
  force?: boolean | null;

  waitForCreate?: boolean;
  waitForUpdate?: boolean;
  waitForDelete?: boolean;
  waiterDelay?: number;
  waiterMaxAttempts?: number;

  envVars?: Record<string, unknown> | null;
  envFile?: string | null;
  secretsFile?: string | null;

  debugMode?: boolean;
  saveOutput?: boolean;
  inputDir?: string | null;
  outputDir?: string | null;

  dependsOn?: unknown[] | null;

  infraSettings?: InfraSettings | null;
}

const INFRA_BASE_DEFAULTS = {
  name: null,
  group: null,
  env: null,
  infra: null,
  enabled: true,
  skipCreate: false,
  skipRead: false,
  skipUpdate: false,
  skipDelete: false,
  recreateOnUpdate: false,
  useCache: true,
  force: null,
  waitForCreate: true,
  waitForUpdate: true,
  waitForDelete: true,
  waiterDelay: 30,
  waiterMaxAttempts: 50,
  envVars: null,
  envFile: null,
  secretsFile: null,
  debugMode: false,
  saveOutput: false,
  inputDir: null,
  outputDir: null,
  dependsOn: null,
  infraSettings: null,
};

/** Base class for all InfraResource, InfraApp and InfraResources objects. */
export class InfraBase {
  declare name: string | null;
  declare group: string | null;
  declare env: string | null;
  declare infra: string | null;
  declare enabled: boolean;

  declare skipCreate: boolean;
  declare skipRead: boolean;
  declare skipUpdate: boolean;
  declare skipDelete: boolean;
  declare recreateOnUpdate: boolean;

  declare useCache: boolean;
  declare force: boolean | null;

  declare waitForCreate: boolean;
  declare waitForUpdate: boolean;
  declare waitForDelete: boolean;
  declare waiterDelay: number;
  declare waiterMaxAttempts: number;

  declare envVars: Record<string, unknown> | null;
  declare envFile: string | null;
  declare secretsFile: string | null;

  declare debugMode: boolean;
  declare saveOutput: boolean;
  declare inputDir: string | null;
  declare outputDir: string | null;

  declare dependsOn: unknown[] | null;

  declare infraSettings: InfraSettings | null;

  // Cached data (not part of the public options).
  protected cachedInfraDir: string | null = null;
  protected cachedEnvFileData: Record<string, unknown> | null = null;
  protected cachedSecretFileData: Record<string, unknown> | null = null;

  constructor(opts: InfraBaseOptions = {}) {
    Object.assign(this, INFRA_BASE_DEFAULTS, opts);
  }

  /** Stable brand checked across the CLI/workspace bundle boundary. */
  get __isIxoraInfra(): true {
    return true;
  }

  getGroupName(): string | null {
    return this.group ?? this.name;
  }

  get infraRoot(): string | null {
    return this.infraSettings != null ? this.infraSettings.infraRoot : null;
  }

  get infraName(): string | null {
    return this.infraSettings != null ? this.infraSettings.infraName : null;
  }

  get infraDir(): string | null {
    if (this.cachedInfraDir != null) return this.cachedInfraDir;
    const root = this.infraRoot;
    if (root != null) {
      const dir = getInfraDirPath(root);
      if (dir != null) {
        this.cachedInfraDir = dir;
        return dir;
      }
    }
    return null;
  }

  setInfraSettings(infraSettings?: InfraSettings | null): void {
    if (infraSettings != null) this.infraSettings = infraSettings;
  }

  getEnvFileData(): Record<string, unknown> | null {
    if (this.cachedEnvFileData == null) {
      this.cachedEnvFileData = readYamlFile(this.envFile);
    }
    return this.cachedEnvFileData;
  }

  getSecretFileData(): Record<string, unknown> | null {
    if (this.cachedSecretFileData == null) {
      this.cachedSecretFileData = readYamlFile(this.secretsFile);
    }
    return this.cachedSecretFileData;
  }

  getSecretFromFile(secretName: string): unknown {
    const data = this.getSecretFileData();
    return data != null ? data[secretName] : null;
  }

  /** Returns an InfraResources object for this resource. Overridden by apps. */
  getInfraResources(): unknown {
    throw new Error("getInfraResources method not implemented");
  }
}

function readYamlFile(filePath: string | null): Record<string, unknown> | null {
  if (filePath == null || !existsSync(filePath)) return null;
  try {
    const parsed = parseYaml(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : null;
  } catch (e) {
    logger.error(`Could not read ${filePath}: ${String(e)}`);
    return null;
  }
}
