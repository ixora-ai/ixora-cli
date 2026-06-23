import { existsSync } from "node:fs";
import { basename, join } from "node:path";

import {
  AWS_REGION_ENV_VAR,
  IXORA_INFRA_DIR,
  IXORA_INFRA_NAME,
  IXORA_INFRA_ROOT,
} from "./constants.js";
import { getInfraDirPath } from "./helpers.js";
import { loadEnv } from "./load-env.js";
import { logger } from "./logging.js";
import { importWorkspaceModule, loadWorkspaceModules } from "./module-loader.js";
import { InfraResources, isInfraResources } from "./base/resources.js";
import { InfraSettings, isInfraSettings } from "./settings.js";

const SETTINGS_FILE_BASENAMES = [
  "settings.ts",
  "settings.mts",
  "settings.js",
  "settings.mjs",
];

export interface InfraConfigData {
  infraRootPath: string;
}

/** Configuration for a single Ixora infrastructure workspace. Port of InfraConfig. */
export class InfraConfig {
  infraRootPath: string;
  private internalInfraDirPath: string | null = null;
  private internalInfraSettings: InfraSettings | null = null;

  constructor(data: InfraConfigData) {
    this.infraRootPath = data.infraRootPath;
  }

  toDict(): InfraConfigData {
    return { infraRootPath: this.infraRootPath };
  }

  get infraDirPath(): string | null {
    if (this.internalInfraDirPath == null) {
      this.internalInfraDirPath = getInfraDirPath(this.infraRootPath);
    }
    return this.internalInfraDirPath;
  }

  get infraSettings(): InfraSettings | null {
    return this.internalInfraSettings;
  }

  validateInfraSettings(obj: unknown): obj is InfraSettings {
    if (!isInfraSettings(obj)) {
      throw new Error("InfraSettings must be of type InfraSettings");
    }
    if (obj.infraRoot != null && obj.infraRoot !== this.infraRootPath) {
      throw new Error(
        `InfraSettings.infraRoot (${obj.infraRoot}) must match ${this.infraRootPath}`,
      );
    }
    return true;
  }

  /** Load `infra/settings.*` if present and cache the exported InfraSettings. */
  async ensureInfraSettings(): Promise<InfraSettings | null> {
    if (this.internalInfraSettings != null) return this.internalInfraSettings;
    const dir = this.infraDirPath;
    if (dir == null) return null;

    let settingsFile: string | null = null;
    for (const base of SETTINGS_FILE_BASENAMES) {
      const candidate = join(dir, base);
      if (existsSync(candidate)) {
        settingsFile = candidate;
        break;
      }
    }
    if (settingsFile == null) {
      logger.debug("infra settings file not found");
      return null;
    }

    logger.debug(`Loading infra settings from ${settingsFile}`);
    // Import ONLY the settings file (like agno's infra_settings, which loads
    // settings.py alone). Loading the whole workspace here would couple a
    // settings-only command (e.g. `ixora workspace config`) to the health of every
    // unrelated resource module, and execute them as a side effect.
    let exports: Record<string, unknown>;
    try {
      exports = await importWorkspaceModule(settingsFile);
    } catch (e) {
      logger.warning(`Error in ${settingsFile}`);
      throw e;
    }
    for (const obj of Object.values(exports)) {
      if (isInfraSettings(obj) && this.validateInfraSettings(obj)) {
        this.internalInfraSettings = obj;
      }
    }
    return this.internalInfraSettings;
  }

  async setLocalEnv(): Promise<void> {
    await this.ensureInfraSettings();

    process.env[IXORA_INFRA_ROOT] = this.infraRootPath;
    const dir = this.infraDirPath;
    if (dir != null) process.env[IXORA_INFRA_DIR] = dir;
    if (this.infraSettings != null) {
      process.env[IXORA_INFRA_NAME] = String(this.infraSettings.infraName);
    }
    if (
      process.env[AWS_REGION_ENV_VAR] == null &&
      this.infraSettings != null &&
      this.infraSettings.awsRegion != null
    ) {
      process.env[AWS_REGION_ENV_VAR] = this.infraSettings.awsRegion;
    }
  }

  /**
   * Discover and return the InfraResources groups defined in this workspace,
   * filtered by env/infra. Port of agno's InfraConfig.get_resources.
   */
  async getResources(
    env?: string | null,
    infra?: string | null,
    _order: "create" | "delete" = "create",
  ): Promise<InfraResources[]> {
    if (this.infraRootPath == null) {
      logger.warning("InfraConfig.infraRootPath is None");
      return [];
    }

    logger.debug("**--> Loading InfraConfig");
    logger.debug(`Loading .env from ${this.infraRootPath}`);
    loadEnv(undefined, this.infraRootPath);

    const infraObjects = new Map<string, InfraResources>();
    const dir = this.infraDirPath;
    if (dir != null) {
      logger.debug(`--^^-- Loading Infra from: ${dir}`);
      const modules = await loadWorkspaceModules(dir);
      for (const mod of modules) {
        for (const [name, obj] of Object.entries(mod.exports)) {
          if (isInfraSettings(obj)) {
            if (this.validateInfraSettings(obj)) this.internalInfraSettings = obj;
          } else if (isInfraResources(obj)) {
            if (!obj.enabled) {
              logger.debug(`Skipping ${name}: disabled`);
              continue;
            }
            infraObjects.set(name, obj);
          }
        }
      }
    }
    logger.debug("**--> InfraConfig loaded");

    // Filter by infra type, then env.
    let filtered = new Map<string, InfraResources>();
    if (infra == null) {
      filtered = infraObjects;
    } else {
      for (const [name, r] of infraObjects) {
        if (r.infra === infra) filtered.set(name, r);
      }
    }
    let byEnv = new Map<string, InfraResources>();
    if (env == null) {
      byEnv = filtered;
    } else {
      for (const [name, r] of filtered) {
        if (r.env === env) byEnv.set(name, r);
      }
    }

    // Ensure infra settings exist (synthesize a default if the workspace has none).
    if (this.infraSettings == null) {
      this.internalInfraSettings = new InfraSettings({
        infraRoot: this.infraRootPath,
        infraName: basename(this.infraRootPath),
      });
      logger.debug("Created default InfraSettings");
    }
    for (const r of byEnv.values()) {
      r.setInfraSettings(this.infraSettings);
    }

    return [...byEnv.values()];
  }
}
