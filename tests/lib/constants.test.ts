import { describe, it, expect, vi } from "vitest";
import {
  SCRIPT_VERSION,
  HEALTH_TIMEOUT,
  UPGRADE_HEALTH_TIMEOUT,
  LAST_AGNO2_IMAGE_VERSION,
  COMPOSE_PROJECT,
  CLI_NAME,
  DEFAULT_API_PORT,
  DEFAULT_DB_PORT,
  DEFAULT_UI_PORT,
  IXORA_DIR,
  IXORA_DIR_DISPLAY,
  PACKAGE_NAME,
  COMPOSE_FILE,
  SYSTEMS_CONFIG,
  ENV_FILE,
  STACK_PROFILES,
  VALID_STACK_PROFILES,
  DB_ISOLATION_MODES,
  DEFAULT_DB_ISOLATION,
  PROVIDERS,
} from "../../src/lib/constants.js";
import { KEYRING_SERVICE } from "../../src/lib/secrets.js";
import { COMPOSE_PROJECT_ENV } from "../../src/lib/flavor.js";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = JSON.parse(
  readFileSync(
    join(fileURLToPath(import.meta.url), "..", "..", "..", "package.json"),
    "utf8",
  ),
) as { name: string; version: string; bin: Record<string, string> };

describe("constants", () => {
  it("matches the version in package.json", () => {
    expect(SCRIPT_VERSION).toBe(pkg.version);
  });

  it("has correct health timeout", () => {
    expect(HEALTH_TIMEOUT).toBe(30);
  });

  it("gives upgrade a longer health timeout than start/restart", () => {
    expect(UPGRADE_HEALTH_TIMEOUT).toBe(600);
    expect(UPGRADE_HEALTH_TIMEOUT).toBeGreaterThan(HEALTH_TIMEOUT);
  });

  it("names the last agno-2.x image as a plain vX.Y.Z tag", () => {
    expect(LAST_AGNO2_IMAGE_VERSION).toBe("v0.0.42");
    expect(LAST_AGNO2_IMAGE_VERSION).toMatch(/^v\d+\.\d+\.\d+$/);
  });

  it("names the compose project every container and volume is prefixed with", () => {
    // v1-dev flavor: never the released CLI's `ixora` project.
    expect(COMPOSE_PROJECT).toBe("ixora-v1");
  });

  it("lets COMPOSE_PROJECT_ENV rename the compose project for an isolated stack", async () => {
    vi.stubEnv(COMPOSE_PROJECT_ENV, "s2up");
    vi.resetModules();
    try {
      const fresh = await import("../../src/lib/constants.js");
      expect(fresh.COMPOSE_PROJECT).toBe("s2up");
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("ignores an empty COMPOSE_PROJECT_ENV", async () => {
    vi.stubEnv(COMPOSE_PROJECT_ENV, "  ");
    vi.resetModules();
    try {
      const fresh = await import("../../src/lib/constants.js");
      expect(fresh.COMPOSE_PROJECT).toBe("ixora-v1");
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("sets correct paths under ~/.ixora-v1", () => {
    const expected = join(homedir(), ".ixora-v1");
    expect(IXORA_DIR).toBe(expected);
    expect(IXORA_DIR_DISPLAY).toBe("~/.ixora-v1");
    expect(COMPOSE_FILE).toBe(join(expected, "docker-compose.yml"));
    expect(SYSTEMS_CONFIG).toBe(join(expected, "ixora-systems.yaml"));
    expect(ENV_FILE).toBe(join(expected, ".env"));
  });

  // The v1-dev flavor runs beside the released @ibm/ixora 0.7.x, whose values
  // are ixora / ~/.ixora / 18000 / 15432 / 13000; none may collide.
  it("names the v1-dev command and package, apart from the released ixora", () => {
    expect(CLI_NAME).toBe("ixora-v1");
    expect(PACKAGE_NAME).toBe("@ibm/ixora-v1");
    expect(PACKAGE_NAME).toBe(pkg.name);
    expect(Object.keys(pkg.bin)).toEqual([CLI_NAME, "ixora-use"]);
  });

  it("ignores the released CLI's IXORA_COMPOSE_PROJECT", async () => {
    expect(COMPOSE_PROJECT_ENV).toBe("IXORA_V1_COMPOSE_PROJECT");
    vi.stubEnv("IXORA_COMPOSE_PROJECT", "ixora-test");
    vi.resetModules();
    try {
      const fresh = await import("../../src/lib/constants.js");
      expect(fresh.COMPOSE_PROJECT).toBe("ixora-v1");
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("defaults the host ports away from the released stack's", () => {
    expect([DEFAULT_API_PORT, DEFAULT_DB_PORT, DEFAULT_UI_PORT]).toEqual([
      38000, 35432, 33000,
    ]);
  });

  it("uses its own keyring service", () => {
    expect(KEYRING_SERVICE).toBe("ixora-v1");
  });

  it("defines stack profiles full and headless", () => {
    expect(VALID_STACK_PROFILES).toEqual(["full", "headless"]);
    for (const p of VALID_STACK_PROFILES) {
      expect(STACK_PROFILES[p]).toBeDefined();
      expect(STACK_PROFILES[p].name).toBe(p);
      expect(STACK_PROFILES[p].description).toBeTruthy();
    }
  });

  it("defines the db isolation modes, defaulting to per-system", () => {
    expect(DB_ISOLATION_MODES).toEqual(["per-system", "shared"]);
    expect(DEFAULT_DB_ISOLATION).toBe("per-system");
  });

  it("defines the providers install offers", () => {
    const providerNames = ["anthropic", "openai", "openai-compatible", "google", "custom", "ollama"];
    for (const p of providerNames) {
      expect(PROVIDERS[p]).toBeDefined();
      expect(PROVIDERS[p].name).toBe(p);
    }
  });

  it("anthropic is the recommended provider", () => {
    expect(PROVIDERS["anthropic"].agentModel).toBe(
      "anthropic:claude-sonnet-4-6",
    );
  });

});
