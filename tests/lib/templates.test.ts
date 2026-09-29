import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { DEFAULT_API_PORT, DEFAULT_DB_PORT, DEFAULT_UI_PORT, IXORA_DIR_NAME } from "../../src/lib/flavor.js";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { generateMultiCompose } from "../../src/lib/templates/multi-compose.js";
import {
  SAMPLE_ENV,
  SAMPLE_SYSTEMS_YAML,
  SAMPLE_SYSTEMS_YAML_SINGLE,
} from "../helpers/fixtures.js";

describe("templates", () => {
  let tmpDir: string;
  let envFile: string;
  let configFile: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "ixora-tmpl-"));
    envFile = join(tmpDir, ".env");
    configFile = join(tmpDir, "ixora-systems.yaml");
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("generateMultiCompose", () => {
    it("generates one API service per system and no MCP container", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      const content = generateMultiCompose(envFile, configFile);

      expect(content).toContain("api-default:");
      expect(content).toContain("api-dev:");
      expect(content).toContain("api-prod:");
      // The API reaches IBM i in-process (Mapepire); nothing else to run.
      expect(content).not.toContain("mcp-");
      expect(content).not.toContain("MCP_URL");
      expect(content).not.toContain("ixora-mcp-server");
    });

    it("assigns sequential ports starting at the default API port", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      const content = generateMultiCompose(envFile, configFile);

      expect(content).toContain(`"127.0.0.1:${DEFAULT_API_PORT}:8000"`);
      expect(content).toContain(`"127.0.0.1:${DEFAULT_API_PORT + 1}:8000"`);
      expect(content).toContain(`"127.0.0.1:${DEFAULT_API_PORT + 2}:8000"`);
    });

    it("includes shared DB service", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      const content = generateMultiCompose(envFile, configFile);
      expect(content).toContain("agentos-db:");
    });

    it("includes UI pointing to first API", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      const content = generateMultiCompose(envFile, configFile);
      expect(content).toContain("ui:");
      expect(content).toContain("api-default:");
    });

    it("gates UI service behind the 'full' stack profile", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      const content = generateMultiCompose(envFile, configFile);
      // The `profiles: ["full"]` tag is what makes `ixora --profile headless`
      // skip the UI container when starting/stopping/restarting.
      expect(content).toMatch(/ui:[\s\S]*?profiles: \["full"\]/);
      // Backend services have no `profiles:` field — they're always-on.
      expect(content).toMatch(/agentos-db:[\s\S]*?image:/);
      expect(content).not.toMatch(/agentos-db:[\s\S]*?profiles:[\s\S]*?image:/);
    });

    it("routes app-level config through the api.env env_file", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      const content = generateMultiCompose(envFile, configFile);
      // Every api-<id> service loads api.env (resolved relative to the
      // compose file, i.e. ~/.ixora/api.env).
      expect(content.match(/env_file:\n {6}- api\.env/g)).toHaveLength(3);
      // App-level keys are no longer hand-mapped in the template — they flow
      // through api.env, and unset keys fall back to backend defaults.
      expect(content).not.toContain("ANTHROPIC_API_KEY:");
      expect(content).not.toContain("IXORA_AGENT_MODEL:");
      expect(content).not.toContain("IXORA_EMBEDDING_MODEL:");
      expect(content).not.toContain("IXORA_ENABLE_BUILDER:");
      expect(content).not.toContain("MCP_TOOL_TIMEOUT_SECONDS:");
      expect(content).not.toContain("RAG_API_URL:");
      expect(content).not.toContain("CORS_ORIGINS:");
      // Dead flag (no platform consumer) is gone outright.
      expect(content).not.toContain("IXORA_ENABLE_EXPERIMENTAL");
      // Only the api services load api.env — the db has its own explicit env.
      const dbBlock = content.slice(
        content.indexOf("  agentos-db:"),
        content.indexOf("  api-default:"),
      );
      expect(dbBlock).not.toContain("env_file");
    });

    it("delivers secret-reference keys via interpolation lines", () => {
      writeFileSync(
        envFile,
        SAMPLE_ENV +
          "MY_TOKEN='ref+keyring://MY_TOKEN'\n" +
          // Collides with a locked explicit key — must NOT be duplicated.
          "IXORA_AUTH='ref+keyring://IXORA_AUTH'\n",
      );
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      const content = generateMultiCompose(envFile, configFile);
      // One ${MY_TOKEN:-} line per api service (3 systems).
      expect(content.match(/ {6}MY_TOKEN: \$\{MY_TOKEN:-\}/g)).toHaveLength(3);
      // The resolved ref value must never appear as a literal.
      expect(content).not.toContain("ref+keyring");
      // Locked key stays single and locked (line-anchored).
      expect(content.match(/^ {6}IXORA_AUTH:/gm)).toHaveLength(3);
      expect(content).not.toContain("IXORA_AUTH: ${IXORA_AUTH");
    });

    it("locks token auth and mounts each instance's vault key read-only", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      const content = generateMultiCompose(envFile, configFile);
      // Explicit environment: wins over api.env, so a stray
      // `config set IXORA_AUTH none` can't turn auth off.
      expect(content.match(/^ {6}IXORA_AUTH: token$/gm)).toHaveLength(3);
      expect(
        content.match(
          /^ {6}IXORA_VAULT_KEY_FILE: \/run\/secrets\/ixora-vault\.key$/gm,
        ),
      ).toHaveLength(3);
      for (const id of ["default", "dev", "prod"]) {
        const api = content.slice(content.indexOf(`  api-${id}:`));
        const volumes = api.slice(api.indexOf("volumes:"), api.indexOf("depends_on:"));
        expect(volumes).toContain(
          `      - type: bind
        source: \${HOME}/${IXORA_DIR_NAME}/secrets/${id}.vault.key
        target: /run/secrets/ixora-vault.key
        read_only: true`,
        );
      }
      // IBM i sign-ons live on the instance now: no per-instance IBM i
      // credentials, JDBC floor, or pre-token auth flags in the compose.
      expect(content).not.toMatch(/DB2i?_|MCP_AUTH_MODE|AUTH_ENABLED|\$\{SYSTEM_/);
      // Docker-context wiring that the backend can't default itself.
      expect(content).toContain(
        "OLLAMA_HOST: ${OLLAMA_HOST:-http://host.docker.internal:11434}",
      );
      expect(content).toContain("RUNTIME_ENV: docker");
    });

    it("hands each api only its own admin token's SHA-256", () => {
      const tokens = {
        DEFAULT: "ixp_00000000000000000000000000000000000000000002CZclj",
        PROD: "ixp_003aUlTJC7tjlCTQj2uNU3MFagCXG9LRKRcwGkBIDlf1Yo7hP",
      };
      writeFileSync(
        envFile,
        SAMPLE_ENV +
          `SYSTEM_DEFAULT_AGENTOS_KEY='${tokens.DEFAULT}'\n` +
          `SYSTEM_PROD_AGENTOS_KEY='${tokens.PROD}'\n`,
      );
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      const content = generateMultiCompose(envFile, configFile);
      const block = (id: string, next: string) =>
        content.slice(content.indexOf(`  api-${id}:`), content.indexOf(next));
      expect(block("default", "  api-dev:")).toContain(
        "IXORA_ADMIN_TOKEN_SHA256: a2d5df9c1e21b51689bf983879a37b20e84e00041c23f68ab7153955d08c4fb1",
      );
      expect(block("prod", "  ui:")).toContain(
        "IXORA_ADMIN_TOKEN_SHA256: aff129a8036ec62753f71d4e50bf11bcedfca19b4618d14adae8e67836ebe36c",
      );
      // An instance without a token yet gets no hash line.
      expect(block("dev", "  api-prod:")).not.toContain("IXORA_ADMIN_TOKEN_SHA256");
      // The plaintext tokens never reach the compose file.
      expect(content).not.toContain("ixp_");
    });

    it("bind-mounts only from its own config dir, never the released CLI's ~/.ixora", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);
      mkdirSync(join(tmpDir, "profiles"), { recursive: true });
      writeFileSync(join(tmpDir, "profiles", "dev.yaml"), "packs: [core]\n");

      const content = generateMultiCompose(envFile, configFile, join(tmpDir, "profiles"));
      const sources = content.match(/source: \$\{HOME\}\/[^/]+\//g) ?? [];
      expect(sources.length).toBeGreaterThan(0);
      for (const s of sources) expect(s).toBe(`source: \${HOME}/${IXORA_DIR_NAME}/`);
    });

    it("includes user_tools bind mount", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      const content = generateMultiCompose(envFile, configFile);
      expect(content).toContain(`source: \${HOME}/${IXORA_DIR_NAME}/user_tools`);
      expect(content).toContain("target: /data/user_tools");
      expect(content).toContain("create_host_path: true");
    });

    it("includes IXORA_SYSTEM_NAME and IXORA_SYSTEM_ID", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      const content = generateMultiCompose(envFile, configFile);
      expect(content).toContain("IXORA_SYSTEM_ID: default");
      expect(content).toContain("IXORA_SYSTEM_NAME: myibmi.example.com");
      expect(content).toContain("IXORA_SYSTEM_ID: dev");
      expect(content).toContain("IXORA_SYSTEM_NAME: Development");
    });

    it("bind-mounts a pack profile when present, full.yaml otherwise", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);
      // Only 'dev' gets a pack subset profile; 'default'/'prod' have none.
      const profilesDir = join(tmpDir, "profiles");
      mkdirSync(profilesDir, { recursive: true });
      writeFileSync(join(profilesDir, "dev.yaml"), "packs:\n  - ibmi-core\n");

      const content = generateMultiCompose(envFile, configFile, profilesDir);
      // Systems with no profile load the in-image full.yaml directly.
      expect(content).toContain("app/config/deployments/full.yaml");
      // 'dev' has a profile → _user/ path AND a read-only bind mount.
      expect(content).toContain("app/config/deployments/_user/dev.yaml");
      expect(content).toContain(`\${HOME}/${IXORA_DIR_NAME}/profiles/dev.yaml`);
      expect(content).toContain("read_only: true");
    });

    it("works with a single system in YAML", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML_SINGLE);

      const content = generateMultiCompose(envFile, configFile);
      expect(content).toContain("api-default:");
      expect(content).toContain("ui:");
      expect(content).toContain(`"127.0.0.1:${DEFAULT_API_PORT}:8000"`);
      expect(content).not.toContain(`"127.0.0.1:${DEFAULT_API_PORT + 1}:8000"`);
    });

    it("gives the UI no backend URL (it signs in to any instance at runtime)", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML_SINGLE);

      const content = generateMultiCompose(envFile, configFile);
      expect(content).not.toContain("NEXT_PUBLIC_BACKEND_URL");
      expect(content).not.toContain("NEXT_PUBLIC_API_URL");
      const ui = content.slice(content.indexOf("  ui:"), content.indexOf("volumes:\n  pgdata"));
      expect(ui).not.toContain("environment:");
    });

    it("respects IXORA_API_PORT for host port mapping", () => {
      writeFileSync(
        envFile,
        SAMPLE_ENV + "IXORA_API_PORT='9000'\n",
      );
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML_SINGLE);

      const content = generateMultiCompose(envFile, configFile);
      expect(content).toContain('"127.0.0.1:9000:8000"');
      expect(content).not.toContain(`"127.0.0.1:${DEFAULT_API_PORT}:8000"`);
    });

    it("preserves per-system stride above the configured base", () => {
      writeFileSync(
        envFile,
        SAMPLE_ENV + "IXORA_API_PORT='9000'\n",
      );
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      const content = generateMultiCompose(envFile, configFile);
      expect(content).toContain('"127.0.0.1:9000:8000"');
      expect(content).toContain('"127.0.0.1:9001:8000"');
      expect(content).toContain('"127.0.0.1:9002:8000"');
    });

    it("defaults the DB and UI host ports", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML_SINGLE);

      const content = generateMultiCompose(envFile, configFile);
      // DB host port stays compose-overridable via DB_PORT.
      // Published on loopback only: a database write bypasses sign-in.
      expect(content).toContain(`"127.0.0.1:\${DB_PORT:-${DEFAULT_DB_PORT}}:5432"`);
      // UI host port is fixed in the template
      expect(content).toContain(`"127.0.0.1:${DEFAULT_UI_PORT}:3000"`);
    });

    it("publishes the API and UI on IXORA_PUBLISH_ADDRESS when set; the database stays on loopback", () => {
      writeFileSync(envFile, `${SAMPLE_ENV}IXORA_PUBLISH_ADDRESS='0.0.0.0'\n`);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML_SINGLE);

      const content = generateMultiCompose(envFile, configFile);
      expect(content).toContain(`"0.0.0.0:${DEFAULT_API_PORT}:8000"`);
      expect(content).toContain(`"0.0.0.0:${DEFAULT_UI_PORT}:3000"`);
      expect(content).toContain(`"127.0.0.1:\${DB_PORT:-${DEFAULT_DB_PORT}}:5432"`);
    });

    it("falls back to loopback for an IXORA_PUBLISH_ADDRESS that is not an IPv4 address", () => {
      writeFileSync(envFile, `${SAMPLE_ENV}IXORA_PUBLISH_ADDRESS='everywhere'\n`);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML_SINGLE);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      const content = generateMultiCompose(envFile, configFile);
      expect(content).toContain(`"127.0.0.1:${DEFAULT_API_PORT}:8000"`);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Invalid IXORA_PUBLISH_ADDRESS='everywhere'"));
      warn.mockRestore();
    });

    it("gives the database password no default", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      const content = generateMultiCompose(envFile, configFile);
      expect(content).not.toContain("DB_PASS:-");
      expect(content.match(/\$\{DB_PASS:\?DB_PASS is not set in \.env\}/g)).toHaveLength(5);
    });
  });

  describe("generateMultiCompose (scheduler)", () => {
    it("turns the scheduler on, overridable from .env", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      const content = generateMultiCompose(envFile, configFile);
      // Compose interpolates ${IXORA_SCHEDULER} from .env, so
      // `ixora stack config set IXORA_SCHEDULER false` wins over the default.
      expect(content.match(/IXORA_SCHEDULER: \$\{IXORA_SCHEDULER:-true\}/g)).toHaveLength(3);
    });

    it("does not duplicate IXORA_SCHEDULER when .env holds it as a secret reference", () => {
      writeFileSync(
        envFile,
        SAMPLE_ENV + "IXORA_SCHEDULER='ref+cmd://echo false'\n",
      );
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML_SINGLE);

      const content = generateMultiCompose(envFile, configFile);
      expect(content.match(/^ +IXORA_SCHEDULER:/gm)).toHaveLength(1);
    });
  });

  describe("generateMultiCompose (per-system DB isolation)", () => {
    // per-system is the default; `SAMPLE_ENV` doesn't set the flag.
    const SHARED_ENV =
      SAMPLE_ENV + "IXORA_DB_ISOLATION='shared'\n";

    function dependsOnBlock(content: string, id: string): string {
      const block = content.slice(content.indexOf(`  api-${id}:`));
      return block.slice(
        block.indexOf("depends_on:"),
        block.indexOf("healthcheck:"),
      );
    }

    it("is the default — a single system gets ai_<id> with no db-init container", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML_SINGLE);

      const content = generateMultiCompose(envFile, configFile);
      expect(content).not.toContain("db-init:");
      expect(content).toContain("POSTGRES_DB: ai_default");
      expect(content).toContain("DB_DATABASE: ai_default");
      expect(content).toContain("- agentos-data-default:/data");
      expect(content).not.toContain("- agentos-data:/data");
      expect(content).toMatch(/volumes:\n {2}pgdata:\n {2}agentos-data-default:\n/);
      // No db-init means the api only waits on agentos-db.
      const deps = dependsOnBlock(content, "default");
      expect(deps).toContain("agentos-db:");
      expect(deps).not.toContain("db-init:");
    });

    it("with 2+ systems, adds a one-shot db-init that creates each ai_<id>", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      const content = generateMultiCompose(envFile, configFile);
      expect(content).toContain("  db-init:");
      expect(content).toContain('restart: "no"');
      expect(content).toContain("psql -v ON_ERROR_STOP=1 -d postgres");
      expect(content).toContain("CREATE DATABASE ai_default");
      expect(content).toContain("CREATE DATABASE ai_dev");
      expect(content).toContain("CREATE DATABASE ai_prod");
      expect(content).toContain("CREATE EXTENSION IF NOT EXISTS vector");
      // agentos-db itself creates the first system's db on init.
      expect(content).toContain("POSTGRES_DB: ai_default");
    });

    it("points each api at its own ai_<id> database and data volume", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      const content = generateMultiCompose(envFile, configFile);
      expect(content).toContain("DB_DATABASE: ai_default");
      expect(content).toContain("DB_DATABASE: ai_dev");
      expect(content).toContain("DB_DATABASE: ai_prod");
      expect(content).not.toContain("DB_DATABASE: ${DB_DATABASE:-ai}");
      expect(content).toContain("- agentos-data-default:/data");
      expect(content).toContain("- agentos-data-dev:/data");
      expect(content).not.toContain("- agentos-data:/data");
      expect(content).toMatch(
        /volumes:\n {2}pgdata:\n {2}agentos-data-default:\n {2}agentos-data-dev:\n {2}agentos-data-prod:\n/,
      );
    });

    it("makes each api wait on db-init completing (multi-system)", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      const content = generateMultiCompose(envFile, configFile);
      const deps = dependsOnBlock(content, "default");
      expect(deps).toContain("agentos-db:");
      expect(deps).toContain("db-init:");
      expect(deps).toContain("service_completed_successfully");
      expect(deps).not.toContain("mcp-");
    });

    it("sanitizes system ids into valid Postgres identifiers", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(
        configFile,
        "systems:\n  - id: default\n    name: 'A'\n    mode: full\n  - id: my-Prod.01\n    name: 'Weird'\n    mode: full\n",
      );

      const content = generateMultiCompose(envFile, configFile);
      expect(content).toContain("CREATE DATABASE ai_my_prod_01");
      expect(content).toContain("DB_DATABASE: ai_my_prod_01");
      expect(content).toContain("- agentos-data-my-Prod.01:/data");
    });

    it("honours the IXORA_DB_ISOLATION=shared opt-out", () => {
      writeFileSync(envFile, SHARED_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      const content = generateMultiCompose(envFile, configFile);
      expect(content).not.toContain("db-init:");
      expect(content).toContain("POSTGRES_DB: ${DB_DATABASE:-ai}");
      expect(content).toContain("DB_DATABASE: ${DB_DATABASE:-ai}");
      expect(content).toContain("- agentos-data:/data");
      expect(content).not.toContain("- agentos-data-default:/data");
      expect(content).toMatch(/volumes:\n {2}pgdata:\n {2}agentos-data:\n/);
    });

    it("mounts one shared vault key when every instance shares the database", () => {
      writeFileSync(envFile, SHARED_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML);

      const content = generateMultiCompose(envFile, configFile);
      // One vault table, so one key: a per-instance key would make every other
      // instance refuse to boot on secrets sealed with it.
      const sharedKey = `        source: \${HOME}/${IXORA_DIR_NAME}/secrets/shared.vault.key`;
      expect(content.split("\n").filter((l) => l === sharedKey)).toHaveLength(3);
      expect(content).not.toMatch(/secrets\/(default|dev|prod)\.vault\.key/);
    });
  });
});
