import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

import { INFRA_CONFIG_DIR, INFRA_CONFIG_FILE } from "./constants.js";
import { printHeading, printInfo } from "./console.js";
import { InfraConfig } from "./config.js";
import { logger } from "./logging.js";

interface SavedConfig {
  active_infra_dir: string | null;
  infra_config_map: Record<string, { infraRootPath: string }>;
}

/**
 * Manages the user's infra workspace registry (active workspace + known
 * workspaces), persisted to `~/.ixora/infra/config.json`. Port of agno's
 * AgnoCliConfig.
 */
export class IxoraInfraConfig {
  private _activeInfraDir: string | null;
  infraConfigMap: Map<string, InfraConfig>;

  constructor(
    activeInfraDir: string | null = null,
    infraConfigMap?: Map<string, InfraConfig>,
  ) {
    this._activeInfraDir = activeInfraDir;
    this.infraConfigMap = infraConfigMap ?? new Map();
  }

  get activeInfraDir(): string | null {
    return this._activeInfraDir;
  }

  setActiveInfraDir(infraRootPath: string | null): void {
    if (infraRootPath != null) {
      logger.debug(`Setting active infra to: ${infraRootPath}`);
      this._activeInfraDir = infraRootPath;
      this.saveConfig();
    }
  }

  get availableInfra(): InfraConfig[] {
    return [...this.infraConfigMap.values()];
  }

  private addOrUpdateInfraConfig(infraRootPath: string): InfraConfig | null {
    if (!infraRootPath) throw new Error(`Invalid infra root: ${infraRootPath}`);

    const existing = this.infraConfigMap.get(infraRootPath);
    if (existing == null) {
      logger.debug(`Creating infra at: ${infraRootPath}`);
      const created = new InfraConfig({ infraRootPath });
      this.infraConfigMap.set(infraRootPath, created);
      return created;
    }
    logger.debug(`Updating infra at: ${infraRootPath}`);
    return existing;
  }

  addNewInfraToConfig(infraRootPath: string): InfraConfig | null {
    const cfg = this.addOrUpdateInfraConfig(infraRootPath);
    this.saveConfig();
    return cfg;
  }

  createOrUpdateInfraConfig(
    infraRootPath: string,
    setAsActive = true,
  ): InfraConfig | null {
    const cfg = this.addOrUpdateInfraConfig(infraRootPath);
    if (setAsActive) this._activeInfraDir = infraRootPath;
    this.saveConfig();
    return cfg;
  }

  deleteInfra(infraRootPath: string): void {
    printHeading(`Deleting record for workspace: ${infraRootPath}`);
    if (!this.infraConfigMap.has(infraRootPath)) {
      logger.warning(`No record of infra at ${infraRootPath}`);
      return;
    }
    this.infraConfigMap.delete(infraRootPath);
    if (this._activeInfraDir === infraRootPath) {
      printInfo(`Removing ${infraRootPath} as the active workspace`);
      this._activeInfraDir = null;
    }
    this.saveConfig();
    printInfo("Workspace record deleted");
  }

  getInfraConfigByDirName(infraDirName: string): InfraConfig | null {
    for (const [key, cfg] of this.infraConfigMap) {
      if (basename(cfg.infraRootPath) === infraDirName) {
        return this.infraConfigMap.get(key) ?? null;
      }
    }
    return null;
  }

  getInfraConfigByPath(infraRootPath: string): InfraConfig | null {
    return this.infraConfigMap.get(infraRootPath) ?? null;
  }

  getActiveInfraConfig(): InfraConfig | null {
    if (this._activeInfraDir != null && this.infraConfigMap.has(this._activeInfraDir)) {
      return this.infraConfigMap.get(this._activeInfraDir) ?? null;
    }
    return null;
  }

  saveConfig(): void {
    const data: SavedConfig = {
      active_infra_dir: this._activeInfraDir,
      infra_config_map: {},
    };
    for (const [key, cfg] of this.infraConfigMap) {
      data.infra_config_map[key] = cfg.toDict();
    }
    if (!existsSync(INFRA_CONFIG_DIR)) {
      mkdirSync(INFRA_CONFIG_DIR, { recursive: true });
    }
    writeFileSync(INFRA_CONFIG_FILE, JSON.stringify(data, null, 2));
  }

  static fromSavedConfig(): IxoraInfraConfig | null {
    try {
      if (!existsSync(INFRA_CONFIG_FILE)) {
        logger.debug("No config found");
        return null;
      }
      const raw = JSON.parse(readFileSync(INFRA_CONFIG_FILE, "utf8")) as SavedConfig;
      if (raw == null || typeof raw !== "object") {
        logger.debug("No config found");
        return null;
      }
      const config = new IxoraInfraConfig(raw.active_infra_dir ?? null);
      for (const [key, value] of Object.entries(raw.infra_config_map ?? {})) {
        config.infraConfigMap.set(key, new InfraConfig({ infraRootPath: value.infraRootPath }));
      }
      return config;
    } catch (e) {
      logger.warning(e);
      return null;
    }
  }

  printToCli(showAll = false): void {
    if (this._activeInfraDir) {
      printHeading(`Active workspace directory: ${this._activeInfraDir}\n`);
    } else {
      printInfo("No active workspace found.");
      printInfo(
        "Please create a workspace using `ixora workspace create` or run from an infra directory",
      );
    }
    if (showAll && this.infraConfigMap.size > 0) {
      printHeading("Available workspaces:\n");
      let c = 1;
      for (const key of this.infraConfigMap.keys()) {
        printInfo(`  ${c}. Path: ${key}`);
        c += 1;
      }
    }
  }
}
