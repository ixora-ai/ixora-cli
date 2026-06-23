import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";

import { INFRA_CONFIG_DIR } from "./constants.js";
import { printHeading } from "./console.js";
import { IxoraInfraConfig } from "./cli-config.js";
import { logger } from "./logging.js";

/**
 * Initialize the infra CLI config directory and return a config object.
 * Port of agno's initialize_agno_cli.
 */
export function initializeCli(reset = false): IxoraInfraConfig | null {
  printHeading("Welcome to Ixora workspace!");
  if (reset && existsSync(INFRA_CONFIG_DIR)) {
    rmSync(INFRA_CONFIG_DIR, { recursive: true, force: true });
  }

  if (existsSync(INFRA_CONFIG_DIR)) {
    if (!statSync(INFRA_CONFIG_DIR).isDirectory()) {
      try {
        rmSync(INFRA_CONFIG_DIR, { recursive: true, force: true });
      } catch (e) {
        logger.exception(e);
        throw new Error(`Please delete ${INFRA_CONFIG_DIR} and run again`);
      }
      mkdirSync(INFRA_CONFIG_DIR, { recursive: true });
    }
  } else {
    mkdirSync(INFRA_CONFIG_DIR, { recursive: true });
    logger.debug(`Created ${INFRA_CONFIG_DIR}`);
  }

  let config = IxoraInfraConfig.fromSavedConfig();
  if (config == null) {
    logger.debug("Creating new IxoraInfraConfig");
    config = new IxoraInfraConfig();
    config.saveConfig();
  }
  logger.debug("Ixora workspace CLI initialized");
  return config;
}
