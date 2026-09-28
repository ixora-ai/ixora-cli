import { existsSync } from "node:fs";
import { join } from "node:path";
import { getManagedSystems, readSystems } from "../systems.js";
import {
  CLI_NAME,
  DEFAULT_DB_PORT,
  DEFAULT_UI_PORT,
  ENV_FILE,
  SYSTEMS_CONFIG,
} from "../constants.js";
import { IXORA_DIR_NAME } from "../flavor.js";
import {
  envGetResolved,
  getApiPortBase,
  getPublishAddress,
  getSecretPassthroughKeys,
  isSharedDb,
} from "../env.js";
import { PROFILES_DIR } from "../profiles.js";
import { adminTokenKey, sha256Hex, vaultKeyName } from "../stack-keys.js";

// Env keys the api-<id> template sets explicitly. Secret-reference keys that
// collide with these are skipped — duplicate YAML keys are invalid, and the
// locked/computed values must stay authoritative.
const API_EXPLICIT_KEYS = new Set([
  "OLLAMA_HOST",
  "DB_HOST",
  "DB_PORT",
  "DB_USER",
  "DB_PASS",
  "DB_DATABASE",
  "IXORA_SYSTEM_ID",
  "IXORA_SYSTEM_NAME",
  "IAASSIST_DEPLOYMENT_CONFIG",
  "DATA_DIR",
  "RUNTIME_ENV",
  "WAIT_FOR_DB",
  "IXORA_AUTH",
  "IXORA_ADMIN_TOKEN_SHA256",
  "IXORA_VAULT_KEY_FILE",
  "IXORA_SCHEDULER",
]);

export function generateMultiCompose(
  envFile: string = ENV_FILE,
  configFile: string = SYSTEMS_CONFIG,
  profilesDir: string = PROFILES_DIR,
): string {
  // External systems (kind: "external") have no docker compose footprint —
  // ixora targets their URL but doesn't lifecycle-manage them. They also
  // don't consume port slots so they can be added/removed without shifting
  // managed port assignments.
  const systems = getManagedSystems(readSystems(configFile));

  // Per-system DB isolation (the default): each api-<id> gets its own
  // `ai_<id>` database inside the shared agentos-db container, so sessions,
  // memory, knowledge, and learning are isolated per system. Only the literal
  // `IXORA_DB_ISOLATION=shared` opts back into one shared `ai` database.
  const perSystemDb = !isSharedDb(envFile);
  // Postgres database names must be valid identifiers — lowercase the system
  // id, map anything non-alphanumeric to `_`, and keep the `ai_` prefix so
  // the name always starts with a letter.
  const dbName = (id: string): string =>
    `ai_${id.toLowerCase().replace(/[^a-z0-9_]/g, "_")}`;
  // The db agentos-db creates on first init: the first system's database in
  // per-system mode (so a single-system deployment needs no db-init at all),
  // or the plain shared `ai` otherwise.
  const primaryDb =
    perSystemDb && systems.length > 0
      ? dbName(systems[0].id)
      : "${DB_DATABASE:-ai}";
  // A db-init container is only needed to create the *extra* databases — i.e.
  // when there are 2+ systems. One system → agentos-db's POSTGRES_DB covers it.
  const needsDbInit = perSystemDb && systems.length > 1;

  // No default password: writeComposeFile refuses a stack without DB_PASS.
  const dbPass = "${DB_PASS:?DB_PASS is not set in .env}";
  // API and UI listen on loopback unless IXORA_PUBLISH_ADDRESS opts in.
  const publish = getPublishAddress(envFile);

  let content = `# Auto-generated compose file
# Regenerated on every start (together with api.env). Edit ixora-systems.yaml instead.
services:
  agentos-db:
    image: \${IXORA_DB_IMAGE:-docker.io/agnohq/pgvector:18}
    restart: unless-stopped
    # Loopback only: a database write would bypass the API's sign-in.
    ports:
      - "127.0.0.1:\${DB_PORT:-${DEFAULT_DB_PORT}}:5432"
    environment:
      POSTGRES_USER: \${DB_USER:-ai}
      POSTGRES_PASSWORD: ${dbPass}
      POSTGRES_DB: ${primaryDb}
    volumes:
      - pgdata:/var/lib/postgresql
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U \${DB_USER:-ai}"]
      interval: 5s
      timeout: 5s
      retries: 5

`;

  if (needsDbInit) {
    // One-shot, idempotent: create any missing per-system databases (Postgres
    // has no CREATE DATABASE IF NOT EXISTS — hence the SELECT … \gexec dance),
    // then enable pgvector in each. Connects through the always-present
    // `postgres` maintenance db. Re-runs harmlessly on every `up`, so adding a
    // system just works. The api-<id> services wait on it via depends_on:
    // db-init: service_completed_successfully.
    const createLines = systems
      .map((sys) => {
        const db = dbName(sys.id);
        return `        SELECT 'CREATE DATABASE ${db}' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '${db}')\\gexec`;
      })
      .join("\n");
    const extensionLines = systems
      .map((sys) => `        \\c ${dbName(sys.id)}\n        CREATE EXTENSION IF NOT EXISTS vector;`)
      .join("\n");
    content += `  db-init:
    image: \${IXORA_DB_IMAGE:-docker.io/agnohq/pgvector:18}
    restart: "no"
    depends_on:
      agentos-db:
        condition: service_healthy
    environment:
      PGHOST: agentos-db
      PGUSER: \${DB_USER:-ai}
      PGPASSWORD: ${dbPass}
    entrypoint: ["sh", "-c"]
    command:
      - |
        psql -v ON_ERROR_STOP=1 -d postgres <<'SQL'
${createLines}
${extensionLines}
        SQL

`;
  }

  let apiPort = getApiPortBase(envFile);
  let firstApi = "";

  // Secret references never enter api.env (their resolved values must not
  // rest on disk) — deliver them via interpolation instead. The CLI resolves
  // the refs and injects the values into the compose subprocess env, which
  // takes precedence over --env-file, so ${KEY} interpolates to the secret.
  const secretEnvLines = getSecretPassthroughKeys(envFile)
    .filter((key) => !API_EXPLICIT_KEYS.has(key))
    .map((key) => `      ${key}: \${${key}:-}`)
    .join("\n");
  const secretEnvBlock = secretEnvLines ? `\n${secretEnvLines}` : "";

  for (const sys of systems) {
    // Per-system DB isolation: own database + own /data volume; wait on db-init
    // only when it exists (i.e. 2+ systems).
    const apiDbDatabase = perSystemDb ? dbName(sys.id) : "${DB_DATABASE:-ai}";
    const apiDataVolume = perSystemDb ? `agentos-data-${sys.id}` : "agentos-data";
    const apiDbInitDep = needsDbInit
      ? `
      db-init:
        condition: service_completed_successfully`
      : "";

    // No profile ⇒ API loads the in-image full.yaml (`packs: all`). A profile
    // ⇒ bind-mount the user-authored ~/.ixora/profiles/<id>.yaml into the
    // well-known _user/ subdirectory, where app/packs reads its `packs:` key.
    const hasProfile = existsSync(join(profilesDir, `${sys.id}.yaml`));
    const deploymentConfigPath = hasProfile
      ? `app/config/deployments/_user/${sys.id}.yaml`
      : "app/config/deployments/full.yaml";
    const customProfileMount = hasProfile
      ? `
      - type: bind
        source: \${HOME}/${IXORA_DIR_NAME}/profiles/${sys.id}.yaml
        target: /app/app/config/deployments/_user/${sys.id}.yaml
        read_only: true`
      : "";

    // The CLI keeps the bootstrap sign-in key (SYSTEM_<ID>_AGENTOS_KEY in .env,
    // generated by writeComposeFile); the container only ever sees its SHA-256.
    const adminToken = envGetResolved(adminTokenKey(sys.id), envFile);
    const adminTokenHashLine = adminToken
      ? `
      IXORA_ADMIN_TOKEN_SHA256: ${sha256Hex(adminToken)}`
      : "";

    content += `  api-${sys.id}:
    image: ghcr.io/ibmi-agi/ixora-api:\${IXORA_VERSION:-latest}
    command: uvicorn app.main:app --host 0.0.0.0 --port 8000
    restart: unless-stopped
    ports:
      - "${publish}:${apiPort}:8000"
    # App-level config (API keys, IXORA_* settings, anything set via
    # \`${CLI_NAME} stack config set\`) flows in generically via api.env — regenerated
    # from .env on every start, minus the CLI's SYSTEM_* keys. Unset keys fall
    # back to the backend's own defaults.
    env_file:
      - api.env
    environment:
      # Explicit entries override api.env (compose precedence): only computed,
      # per-system, and docker-wiring values live here.
      OLLAMA_HOST: \${OLLAMA_HOST:-http://host.docker.internal:11434}
      DB_HOST: agentos-db
      DB_PORT: "5432"
      DB_USER: \${DB_USER:-ai}
      DB_PASS: ${dbPass}
      DB_DATABASE: ${apiDbDatabase}
      IXORA_SYSTEM_ID: ${sys.id}
      IXORA_SYSTEM_NAME: ${sys.name}
      IAASSIST_DEPLOYMENT_CONFIG: ${deploymentConfigPath}
      DATA_DIR: /data
      RUNTIME_ENV: docker
      WAIT_FOR_DB: "True"
      # Locked auth posture (explicit environment wins over api.env, so
      # \`config set\` can't turn it off). IBM i passwords stored with
      # \`ixora connections add\` are encrypted with the mounted vault key.
      IXORA_AUTH: token${adminTokenHashLine}
      IXORA_VAULT_KEY_FILE: /run/secrets/ixora-vault.key
      # Schedules fire on a CLI-installed stack; \`${CLI_NAME} stack config set
      # IXORA_SCHEDULER false\` turns them off.
      IXORA_SCHEDULER: \${IXORA_SCHEDULER:-true}${secretEnvBlock}
    volumes:
      - ${apiDataVolume}:/data
      - type: bind
        source: \${HOME}/${IXORA_DIR_NAME}/user_tools
        target: /data/user_tools
        bind:
          create_host_path: true
      - type: bind
        source: \${HOME}/${IXORA_DIR_NAME}/secrets/${vaultKeyName(sys.id, envFile)}.vault.key
        target: /run/secrets/ixora-vault.key
        read_only: true${customProfileMount}
    depends_on:
      agentos-db:
        condition: service_healthy${apiDbInitDep}
    healthcheck:
      test: ["CMD-SHELL", "python -c \\"import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=3).getcode()==200 else 1)\\""]
      interval: 10s
      timeout: 5s
      retries: 6
      start_period: 30s

`;

    if (!firstApi) firstApi = `api-${sys.id}`;
    apiPort++;
  }

  // The UI signs in to any instance (`ixora ui -i <id>`); it waits on the
  // first api only to start after the stack. `profiles: ["full"]` gates the UI
  // behind the `full` stack profile — the `headless` profile skips it.
  content += `  ui:
    image: ghcr.io/ibmi-agi/ixora-ui:\${IXORA_VERSION:-latest}
    profiles: ["full"]
    restart: unless-stopped
    ports:
      - "${publish}:${DEFAULT_UI_PORT}:3000"
    depends_on:
      ${firstApi}:
        condition: service_healthy

`;

  // In per-system DB mode each api-<id> has its own /data volume; otherwise
  // one shared agentos-data volume (the historical layout).
  const dataVolumes = perSystemDb
    ? systems.map((sys) => `  agentos-data-${sys.id}:`).join("\n")
    : "  agentos-data:";
  content += `volumes:
  pgdata:
${dataVolumes}
`;

  return content;
}
