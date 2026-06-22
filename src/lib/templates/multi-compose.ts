import { getManagedSystems, readSystems } from "../systems.js";
import { DEFAULT_DB_ISOLATION, ENV_FILE, SYSTEMS_CONFIG } from "../constants.js";
import { envGet, getApiPortBase } from "../env.js";

export function generateMultiCompose(
  envFile: string = ENV_FILE,
  configFile: string = SYSTEMS_CONFIG,
): string {
  // External systems (kind: "external") have no docker compose footprint —
  // ixora targets their URL but doesn't lifecycle-manage them. They also
  // don't consume port slots so they can be added/removed without shifting
  // managed port assignments.
  const systems = getManagedSystems(readSystems(configFile));

  // CLI mode: agents in the api container talk to the local `ibmi` binary
  // (IBMiCLITools) instead of an ibmi-mcp-server. The MCP container(s) are
  // not spun up at all, and the api gets IBM i creds as IBMI_* env vars.
  // Enabled by the `cli` stack profile, or by setting IXORA_CLI_MODE
  // explicitly (an override usable with the `full`/`mcp` profiles too).
  // Truthy parsing mirrors src/lib/banner.ts.
  const profile = (envGet("IXORA_PROFILE", envFile) || "full").trim();
  const cliModeRaw = envGet("IXORA_CLI_MODE", envFile).toLowerCase();
  const cliMode =
    profile === "cli" ||
    cliModeRaw === "true" ||
    cliModeRaw === "1" ||
    cliModeRaw === "yes";

  // Per-system DB isolation (the default): each api-<id> gets its own
  // `ai_<id>` database inside the shared agentos-db container, so sessions,
  // memory, knowledge, and learning are isolated per system. Only the literal
  // `IXORA_DB_ISOLATION=shared` opts back into one shared `ai` database.
  const perSystemDb =
    (envGet("IXORA_DB_ISOLATION", envFile) || DEFAULT_DB_ISOLATION)
      .trim()
      .toLowerCase() !== "shared";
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

  let content = `# Auto-generated compose file
# Regenerated on every start. Edit ixora-systems.yaml instead.
services:
  agentos-db:
    image: \${IXORA_DB_IMAGE:-agnohq/pgvector:18}
    restart: unless-stopped
    ports:
      - "\${DB_PORT:-15432}:5432"
    environment:
      POSTGRES_USER: \${DB_USER:-ai}
      POSTGRES_PASSWORD: \${DB_PASS:-ai}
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
    image: \${IXORA_DB_IMAGE:-agnohq/pgvector:18}
    restart: "no"
    depends_on:
      agentos-db:
        condition: service_healthy
    environment:
      PGHOST: agentos-db
      PGUSER: \${DB_USER:-ai}
      PGPASSWORD: \${DB_PASS:-ai}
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
  const apiPortBase = apiPort;
  let firstApi = "";

  for (const sys of systems) {
    const idUpper = sys.id.toUpperCase().replace(/-/g, "_");

    if (!cliMode) {
      content += `  mcp-${sys.id}:
    image: ghcr.io/ibmi-agi/ixora-mcp-server:\${IXORA_VERSION:-latest}
    restart: unless-stopped
    environment:
      DB2i_HOST: \${SYSTEM_${idUpper}_HOST}
      DB2i_USER: \${SYSTEM_${idUpper}_USER}
      DB2i_PASS: \${SYSTEM_${idUpper}_PASS}
      DB2_PORT: \${SYSTEM_${idUpper}_PORT:-8076}
      MCP_TRANSPORT_TYPE: http
      MCP_SESSION_MODE: stateless
      YAML_AUTO_RELOAD: "true"
      TOOLS_YAML_PATH: /usr/src/app/tools
      YAML_ALLOW_DUPLICATE_SOURCES: "true"
      IBMI_ENABLE_EXECUTE_SQL: "true"
      IBMI_ENABLE_DEFAULT_TOOLS: "true"
      MCP_AUTH_MODE: "none"
      IBMI_HTTP_AUTH_ENABLED: "false"
      MCP_POOL_QUERY_TIMEOUT_MS: "120000"
    healthcheck:
      test: ["CMD-SHELL", "node -e \\"fetch('http://localhost:3010/healthz').then(function(r){process.exit(r.ok?0:1)}).catch(function(){process.exit(1)})\\""]
      interval: 5s
      timeout: 5s
      retries: 5
      start_period: 3s

`;
    }

    // In CLI mode the api reaches IBM i directly via the `ibmi` binary using
    // each system's stored creds; otherwise it points at the per-system MCP.
    const apiBackendEnv = cliMode
      ? `      IXORA_CLI_MODE: "true"
      IBMI_HOST: \${SYSTEM_${idUpper}_HOST}
      IBMI_USER: \${SYSTEM_${idUpper}_USER}
      IBMI_PASS: \${SYSTEM_${idUpper}_PASS}
      IBMI_PORT: \${SYSTEM_${idUpper}_PORT:-8076}`
      : `      MCP_URL: http://mcp-${sys.id}:3010/mcp`;
    const apiMcpDep = cliMode
      ? ""
      : `
      mcp-${sys.id}:
        condition: service_healthy`;

    // Per-system DB isolation: own database + own /data volume; wait on db-init
    // only when it exists (i.e. 2+ systems).
    const apiDbDatabase = perSystemDb ? dbName(sys.id) : "${DB_DATABASE:-ai}";
    const apiDataVolume = perSystemDb ? `agentos-data-${sys.id}` : "agentos-data";
    const apiDbInitDep = needsDbInit
      ? `
      db-init:
        condition: service_completed_successfully`
      : "";

    // Full mode: API loads the in-image full.yaml (every component).
    // Custom mode: bind-mount the user-authored ~/.ixora/profiles/<id>.yaml
    // into the well-known _user/ subdirectory. app/deployment.py reads it
    // unchanged — same schema as full.yaml, but with explicit selections.
    const customMode = (sys.mode || "full") === "custom";
    const deploymentConfigPath = customMode
      ? `app/config/deployments/_user/${sys.id}.yaml`
      : "app/config/deployments/full.yaml";
    const customProfileMount = customMode
      ? `
      - type: bind
        source: \${HOME}/.ixora/profiles/${sys.id}.yaml
        target: /app/app/config/deployments/_user/${sys.id}.yaml
        read_only: true`
      : "";

    content += `  api-${sys.id}:
    image: ghcr.io/ibmi-agi/ixora-api:\${IXORA_VERSION:-latest}
    command: uvicorn app.main:app --host 0.0.0.0 --port 8000
    restart: unless-stopped
    ports:
      - "${apiPort}:8000"
    environment:
      ANTHROPIC_API_KEY: \${ANTHROPIC_API_KEY:-}
      OPENAI_API_KEY: \${OPENAI_API_KEY:-}
      GOOGLE_API_KEY: \${GOOGLE_API_KEY:-}
      OLLAMA_HOST: \${OLLAMA_HOST:-http://host.docker.internal:11434}
      IXORA_OPENAI_BASE_URL: \${IXORA_OPENAI_BASE_URL:-}
      IXORA_MODEL_PROVIDER: \${IXORA_MODEL_PROVIDER:-}
      IXORA_AGENT_MODEL: \${IXORA_AGENT_MODEL:-anthropic:claude-sonnet-4-6}
      IXORA_TEAM_MODEL: \${IXORA_TEAM_MODEL:-anthropic:claude-haiku-4-5}
      IXORA_CONTEXT_PROVIDER_MODEL: \${IXORA_CONTEXT_PROVIDER_MODEL:-}
      IXORA_EMBEDDING_MODEL: \${IXORA_EMBEDDING_MODEL:-}
      IXORA_EMBEDDING_PROVIDER: \${IXORA_EMBEDDING_PROVIDER:-}
      DB_HOST: agentos-db
      DB_PORT: "5432"
      DB_USER: \${DB_USER:-ai}
      DB_PASS: \${DB_PASS:-ai}
      DB_DATABASE: ${apiDbDatabase}
${apiBackendEnv}
      IXORA_SYSTEM_ID: ${sys.id}
      IXORA_SYSTEM_NAME: ${sys.name}
      IAASSIST_DEPLOYMENT_CONFIG: ${deploymentConfigPath}
      DATA_DIR: /data
      RUNTIME_ENV: docker
      WAIT_FOR_DB: "True"
      CORS_ORIGINS: \${CORS_ORIGINS:-*}
      AUTH_ENABLED: "false"
      MCP_AUTH_MODE: "none"
      MCP_TOOL_TIMEOUT_SECONDS: \${MCP_TOOL_TIMEOUT_SECONDS:-30}
      IXORA_ENABLE_BUILDER: \${IXORA_ENABLE_BUILDER:-true}
      IXORA_ENABLE_EXPERIMENTAL: \${IXORA_ENABLE_EXPERIMENTAL:-false}
      A2A_INTERFACE: \${A2A_INTERFACE:-false}
      RAG_API_URL: \${RAG_API_URL:-}
      RAG_API_TIMEOUT: \${RAG_API_TIMEOUT:-120}
      DB2i_HOST: \${SYSTEM_${idUpper}_HOST}
      DB2i_USER: \${SYSTEM_${idUpper}_USER}
      DB2i_PASS: \${SYSTEM_${idUpper}_PASS}
      DB2_PORT: \${SYSTEM_${idUpper}_PORT:-8076}
    volumes:
      - ${apiDataVolume}:/data
      - type: bind
        source: \${HOME}/.ixora/user_tools
        target: /data/user_tools
        bind:
          create_host_path: true${customProfileMount}
    depends_on:
      agentos-db:
        condition: service_healthy${apiDbInitDep}${apiMcpDep}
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

  // UI points to first system. `profiles: ["full"]` gates the UI behind the
  // `full` stack profile — the `mcp` and `cli` profiles skip it.
  content += `  ui:
    image: ghcr.io/ibmi-agi/ixora-ui:\${IXORA_VERSION:-latest}
    profiles: ["full"]
    restart: unless-stopped
    ports:
      - "13000:3000"
    environment:
      NEXT_PUBLIC_BACKEND_URL: http://localhost:${apiPortBase}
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
