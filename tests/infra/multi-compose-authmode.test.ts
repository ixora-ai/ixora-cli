import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { addSystem, readSystems } from "../../src/lib/systems.js";
import { generateMultiCompose } from "../../src/lib/templates/multi-compose.js";

describe("multi-compose authMode branch", () => {
  let dir: string;
  let envFile: string;
  let cfgFile: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ixora-mc-"));
    envFile = join(dir, ".env");
    cfgFile = join(dir, "systems.yaml");
    writeFileSync(envFile, "");
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("a static system keeps DB2i_* creds and leaves auth off", () => {
    addSystem(
      { id: "stat", name: "Static", mode: "full", host: "h", port: "8076", user: "u", pass: "p" },
      envFile,
      cfgFile,
    );
    const compose = generateMultiCompose(envFile, cfgFile);

    expect(() => parse(compose)).not.toThrow();
    expect(compose).toContain("DB2i_HOST: ${SYSTEM_STAT_HOST}");
    expect(compose).toContain('AUTH_ENABLED: "false"');
    expect(compose).toContain('MCP_AUTH_MODE: "none"');
    // No authMode line emitted for the default (back-compat).
    expect(readFileSync(cfgFile, "utf-8")).not.toContain("authMode:");
  });

  it("an ibmi system drops DB2i_*, enables auth, and mints stable keys", () => {
    addSystem(
      { id: "sec", name: "Secure", mode: "full", authMode: "ibmi" },
      envFile,
      cfgFile,
    );
    const compose = generateMultiCompose(envFile, cfgFile);

    expect(() => parse(compose)).not.toThrow();
    // No baked IBM i creds anywhere for the ibmi system.
    expect(compose).not.toContain("SYSTEM_SEC_HOST");
    expect(compose).not.toContain("SYSTEM_SEC_PASS");
    // Auth turned on with the per-user MCP routing + local bootstrap.
    expect(compose).toContain('AUTH_ENABLED: "true"');
    expect(compose).toContain('MCP_AUTH_MODE: "ibmi"');
    expect(compose).toContain('IBMI_HTTP_AUTH_ENABLED: "true"');
    expect(compose).toContain(
      "AUTH_ENCRYPTION_KEY: ${SYSTEM_SEC_AUTH_ENCRYPTION_KEY}",
    );
    expect(compose).toContain("AUTH_MASTER_KEY: ${SYSTEM_SEC_AGENTOS_KEY}");
    expect(compose).toContain('IXORA_LOCAL_SINGLE_USER: "true"');
    // No ~/.ibmi mount or IBMI_SYSTEM (would outrank the per-request DB2i_*).
    expect(compose).not.toContain("IBMI_SYSTEM");
    expect(compose).not.toContain(".ibmi");

    // The keys were minted into the env file.
    // Values are single-quoted by updateEnvKey.
    const env = readFileSync(envFile, "utf-8");
    expect(env).toMatch(/SYSTEM_SEC_AUTH_ENCRYPTION_KEY='?\S+/);
    expect(env).toMatch(/SYSTEM_SEC_AGENTOS_KEY='?ixr_\S+/);

    // The system round-trips with authMode persisted.
    const managed = readSystems(cfgFile).find((s) => s.id === "sec");
    expect(managed).toMatchObject({ kind: "managed", authMode: "ibmi" });
  });

  it("re-adding an ibmi system does not rotate its encryption key", () => {
    addSystem({ id: "sec", name: "Secure", mode: "full", authMode: "ibmi" }, envFile, cfgFile);
    const env1 = readFileSync(envFile, "utf-8");
    const key1 = /SYSTEM_SEC_AUTH_ENCRYPTION_KEY=(\S+)/.exec(env1)?.[1];

    // Simulate a second add against the same env (idempotent key mint).
    addSystem({ id: "sec2", name: "Secure2", mode: "full", authMode: "ibmi" }, envFile, cfgFile);
    addSystem({ id: "sec", name: "Secure", mode: "full", authMode: "ibmi" }, envFile, cfgFile);
    const env2 = readFileSync(envFile, "utf-8");
    const key2 = /SYSTEM_SEC_AUTH_ENCRYPTION_KEY=(\S+)/.exec(env2)?.[1];

    expect(key1).toBeTruthy();
    expect(key2).toBe(key1);
  });
});
