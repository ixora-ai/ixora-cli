import { describe, it, expect, vi } from "vitest";
import {
  SCRIPT_VERSION,
  HEALTH_TIMEOUT,
  UPGRADE_HEALTH_TIMEOUT,
  LAST_AGNO2_IMAGE_VERSION,
  COMPOSE_PROJECT,
  IXORA_DIR,
  COMPOSE_FILE,
  SYSTEMS_CONFIG,
  ENV_FILE,
  STACK_PROFILES,
  VALID_STACK_PROFILES,
  DB_ISOLATION_MODES,
  DEFAULT_DB_ISOLATION,
  PROVIDERS,
} from "../../src/lib/constants.js";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = JSON.parse(
  readFileSync(
    join(fileURLToPath(import.meta.url), "..", "..", "..", "package.json"),
    "utf8",
  ),
) as { version: string };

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
    expect(COMPOSE_PROJECT).toBe("ixora");
  });

  it("lets IXORA_COMPOSE_PROJECT rename the compose project for an isolated stack", async () => {
    vi.stubEnv("IXORA_COMPOSE_PROJECT", "s2up");
    vi.resetModules();
    try {
      const fresh = await import("../../src/lib/constants.js");
      expect(fresh.COMPOSE_PROJECT).toBe("s2up");
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("ignores an empty IXORA_COMPOSE_PROJECT", async () => {
    vi.stubEnv("IXORA_COMPOSE_PROJECT", "  ");
    vi.resetModules();
    try {
      const fresh = await import("../../src/lib/constants.js");
      expect(fresh.COMPOSE_PROJECT).toBe("ixora");
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("sets correct paths under ~/.ixora", () => {
    const expected = join(homedir(), ".ixora");
    expect(IXORA_DIR).toBe(expected);
    expect(COMPOSE_FILE).toBe(join(expected, "docker-compose.yml"));
    expect(SYSTEMS_CONFIG).toBe(join(expected, "ixora-systems.yaml"));
    expect(ENV_FILE).toBe(join(expected, ".env"));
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

  it("defines all providers", () => {
    const providerNames = ["anthropic", "openai", "google", "ollama", "custom"];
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

  it("ollama needs no API key", () => {
    expect(PROVIDERS["ollama"].apiKeyVar).toBe("");
  });

});
