import { join } from "node:path";

import { IXORA_DIR } from "../lib/constants.js";
import { DEFAULT_COMPOSE_PROJECT } from "../lib/flavor.js";

/**
 * Environment variables exported into the process before workspace resources
 * are built, so apps/resources can resolve their own paths. Mirrors agno's
 * `AGNO_INFRA_*` constants, ixora-branded.
 */
export const IXORA_INFRA_NAME = "IXORA_INFRA_NAME";
export const IXORA_INFRA_ROOT = "IXORA_INFRA_ROOT";
export const IXORA_INFRA_DIR = "IXORA_INFRA_DIR";

export const AWS_REGION_ENV_VAR = "AWS_REGION";

/**
 * Where the infra workspace registry lives. agno stores this at
 * `~/.config/ag/config.json`; we keep it under the ixora home so all CLI state
 * lives in one place.
 */
export const INFRA_CONFIG_DIR = join(IXORA_DIR, "infra");
export const INFRA_CONFIG_FILE = join(INFRA_CONFIG_DIR, "config.json");

/**
 * Default Docker network attached to workspace containers. Named by the
 * flavor, so this build never shares (or removes) the released CLI's `ixora`.
 */
export const DEFAULT_INFRA_NETWORK = DEFAULT_COMPOSE_PROJECT;
