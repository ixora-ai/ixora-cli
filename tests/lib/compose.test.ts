import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { CLI_NAME, DEFAULT_API_PORT, DEFAULT_UI_PORT } from "../../src/lib/flavor.js";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import {
  discoverWorkspaceEndpoint,
  dropProviderExitLine,
  parseComposeImages,
  parseComposePs,
  requireInstalled,
  resolveService,
  runCompose,
  writeComposeFile,
} from "../../src/lib/compose.js";
import { sha256Hex } from "../../src/lib/stack-keys.js";
import { error as uiError } from "../../src/lib/ui.js";
import { generateMultiCompose } from "../../src/lib/templates/multi-compose.js";
import {
  DOCKER_PS_NDJSON,
  PODMAN_PS_JSON,
  SAMPLE_ENV,
  SAMPLE_SYSTEMS_YAML_SINGLE,
} from "../helpers/fixtures.js";
import { COMPOSE_PROJECT } from "../../src/lib/constants.js";

// Redirect the ~/.ixora paths at a throwaway dir so requireInstalled() never
// reads the developer's real install. Hoisted so the value exists before
// compose.js (and thus constants.js) is eagerly imported.
const { CONSTANTS_DIR } = vi.hoisted(() => ({
  CONSTANTS_DIR: `${(process.env.TMPDIR || "/tmp").replace(/\/$/, "")}/ixora-compose-const-${process.pid}`,
}));

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/constants.js")
  >("../../src/lib/constants.js");
  return {
    ...actual,
    IXORA_DIR: CONSTANTS_DIR,
    ENV_FILE: join(CONSTANTS_DIR, ".env"),
    COMPOSE_FILE: join(CONSTANTS_DIR, "docker-compose.yml"),
    SYSTEMS_CONFIG: join(CONSTANTS_DIR, "ixora-systems.yaml"),
    API_ENV_FILE: join(CONSTANTS_DIR, "api.env"),
    // Not the default: proves the project name reaches compose through the
    // constant (IXORA_COMPOSE_PROJECT sets it) rather than a literal.
    COMPOSE_PROJECT: "s2up",
  };
});

vi.mock("execa", () => ({
  execa: vi.fn(),
}));

vi.mock("../../src/lib/ui.js", () => ({
  error: vi.fn(),
  warn: vi.fn(),
  bold: (s: string) => s,
}));

describe("compose", () => {
  describe("resolveService", () => {
    // The mocked project ("s2up"): the prefix comes from COMPOSE_PROJECT.
    const P = COMPOSE_PROJECT;

    it("returns service name as-is", () => {
      expect(resolveService("api")).toBe("api");
    });

    it("strips the compose project prefix", () => {
      expect(resolveService(`${P}-api`)).toBe("api");
    });

    it("strips trailing replica number", () => {
      expect(resolveService(`${P}-api-1`)).toBe("api");
    });

    it("handles container name with just prefix", () => {
      expect(resolveService(`${P}-ui-1`)).toBe("ui");
    });

    it("preserves multi-part service names", () => {
      expect(resolveService("api-default")).toBe("api-default");
    });

    it("strips both prefix and suffix from full container name", () => {
      expect(resolveService(`${P}-api-default-1`)).toBe("api-default");
    });

    it("strips podman-compose underscore prefix and suffix", () => {
      expect(resolveService(`${P}_api-default_1`)).toBe("api-default");
      expect(resolveService(`${P}_ui_1`)).toBe("ui");
    });
  });

  describe("parseComposePs", () => {
    it("parses docker compose v2 NDJSON with top-level Service/Name", () => {
      const entries = parseComposePs(DOCKER_PS_NDJSON);
      expect(entries).toHaveLength(3);
      const api = entries.find((e) => e.Service === "api-default");
      expect(api?.Name).toBe("ixora-api-default-1");
      expect(api?.State).toBe("running");
    });

    it("parses docker compose v2 JSON-array output (older versions)", () => {
      const arr = JSON.stringify([
        { Name: "ixora-api-default-1", Service: "api-default", State: "running" },
      ]);
      const entries = parseComposePs(arr);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.Service).toBe("api-default");
    });

    it("normalizes podman ps JSON: Service from labels, Name from Names[0]", () => {
      const entries = parseComposePs(PODMAN_PS_JSON);
      expect(entries).toHaveLength(3);
      const api = entries.find((e) => e.Service === "api-default");
      expect(api?.Name).toBe("ixora_api-default_1");
      expect(api?.State).toBe("running");
      expect(entries.map((e) => e.Service)).toEqual([
        "agentos-db",
        "api-default",
        "ui",
      ]);
    });

    it("extracts the service from a docker-style labels string", () => {
      const out = JSON.stringify([
        {
          Names: ["ixora_api-default_1"],
          State: "running",
          Labels:
            "com.docker.compose.project=ixora,com.docker.compose.service=api-default",
        },
      ]);
      expect(parseComposePs(out)[0]?.Service).toBe("api-default");
    });

    it("returns empty array for empty or garbage output", () => {
      expect(parseComposePs("")).toEqual([]);
      expect(parseComposePs("   \n  ")).toEqual([]);
      expect(parseComposePs("not json at all")).toEqual([]);
    });
  });

  describe("parseComposeImages", () => {
    it("parses docker compose v2 images NDJSON", () => {
      const out = `{"Service":"api-default","Repository":"ghcr.io/ibmi-agi/ixora-api","Tag":"v0.0.27","ID":"sha256:abc"}
{"Service":"ui","Repository":"ghcr.io/ibmi-agi/ixora-ui","Tag":"v0.0.27","ID":"sha256:def"}`;
      const images = parseComposeImages(out);
      expect(images).toHaveLength(2);
      expect(images[0]?.Repository).toBe("ghcr.io/ibmi-agi/ixora-api");
    });

    it("returns entries without Repository for podman images JSON (callers filter)", () => {
      const out = JSON.stringify([
        { Id: "abc", Names: ["ghcr.io/ibmi-agi/ixora-api:v0.0.27"] },
      ]);
      const images = parseComposeImages(out);
      expect(images).toHaveLength(1);
      expect(images[0]?.Repository).toBeUndefined();
    });
  });

  describe("generateMultiCompose (single system)", () => {
    let tmpDir: string;
    let envFile: string;
    let configFile: string;

    beforeEach(() => {
      tmpDir = mkdtempSync(join(tmpdir(), "ixora-compose-"));
      envFile = join(tmpDir, ".env");
      configFile = join(tmpDir, "ixora-systems.yaml");
    });

    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true });
    });

    it("generates valid compose with all services", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML_SINGLE);

      const content = generateMultiCompose(envFile, configFile);
      expect(content).toContain("services:");
      expect(content).toContain("agentos-db:");
      expect(content).toContain("api-default:");
      expect(content).toContain("ui:");
      expect(content).toContain("volumes:");
    });

    it("includes correct image references", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML_SINGLE);

      const content = generateMultiCompose(envFile, configFile);
      expect(content).not.toContain("ghcr.io/ibmi-agi/ixora-mcp-server");
      expect(content).toContain("ghcr.io/ibmi-agi/ixora-api");
      expect(content).toContain("ghcr.io/ibmi-agi/ixora-ui");
    });

    it("includes correct port mappings", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML_SINGLE);

      const content = generateMultiCompose(envFile, configFile);
      expect(content).toContain(`${DEFAULT_API_PORT}:8000`);
      expect(content).toContain(`${DEFAULT_UI_PORT}:3000`);
    });

    it("includes health checks", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML_SINGLE);

      const content = generateMultiCompose(envFile, configFile);
      expect(content).toContain("healthcheck:");
      expect(content).toContain("pg_isready");
      expect(content).toContain("http://127.0.0.1:8000/health");
    });

    it("interpolates the image version", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML_SINGLE);

      const content = generateMultiCompose(envFile, configFile);
      expect(content).toContain("${IXORA_VERSION:-latest}");
    });
  });

  describe("generateMultiCompose (in-process IBM i backend)", () => {
    let tmpDir: string;
    let envFile: string;
    let configFile: string;

    beforeEach(() => {
      tmpDir = mkdtempSync(join(tmpdir(), "ixora-compose-backend-"));
      envFile = join(tmpDir, ".env");
      configFile = join(tmpDir, "ixora-systems.yaml");
      writeFileSync(configFile, SAMPLE_SYSTEMS_YAML_SINGLE);
    });

    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true });
    });

    function assertInProcessCompose(content: string): void {
      // The api opens Mapepire jobs itself (through the connections stored on
      // the instance): no MCP container, no MCP_URL, no removed CLI-mode wiring.
      expect(content).not.toContain("mcp-default:");
      expect(content).not.toContain("MCP_URL");
      expect(content).not.toContain('IXORA_CLI_MODE: "true"');
      expect(content).not.toContain("IBMI_HOST:");
      const apiBlock = content.slice(content.indexOf("api-default:"));
      expect(apiBlock).toContain("IXORA_AUTH: token");
      expect(apiBlock).toContain(
        "IXORA_VAULT_KEY_FILE: /run/secrets/ixora-vault.key",
      );
      const dependsOn = apiBlock.slice(
        apiBlock.indexOf("depends_on:"),
        apiBlock.indexOf("healthcheck:"),
      );
      expect(dependsOn).toContain("agentos-db:");
      expect(dependsOn).not.toContain("mcp-default");
    }

    it("generates the in-process backend wiring for the default profile", () => {
      writeFileSync(envFile, SAMPLE_ENV);
      assertInProcessCompose(generateMultiCompose(envFile, configFile));
    });

    it("ignores a stale IXORA_CLI_MODE env var", () => {
      writeFileSync(envFile, `${SAMPLE_ENV}IXORA_CLI_MODE=true\n`);
      assertInProcessCompose(generateMultiCompose(envFile, configFile));
    });
  });

  describe("runCompose", () => {
    let mockExeca: ReturnType<typeof vi.fn>;
    let exitSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(async () => {
      const execaMod = await import("execa");
      mockExeca = execaMod.execa as unknown as ReturnType<typeof vi.fn>;
      exitSpy = vi
        .spyOn(process, "exit")
        .mockImplementation((() => {}) as unknown as (code?: number) => never);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });

    it("throws Error when throwOnError is true and command fails", async () => {
      mockExeca.mockRejectedValueOnce({ exitCode: 1 });

      await expect(
        runCompose("docker compose", ["pull"], { throwOnError: true }),
      ).rejects.toThrow("Compose command failed (exit 1): pull");
    });

    it("calls process.exit when throwOnError is not set and command fails", async () => {
      mockExeca.mockRejectedValueOnce({ exitCode: 2 });

      await runCompose("docker compose", ["up", "-d"]);

      expect(exitSpy).toHaveBeenCalledWith(2);
    });

    it("returns result on success with throwOnError true", async () => {
      mockExeca.mockResolvedValueOnce({
        stdout: "ok",
        stderr: "",
        exitCode: 0,
      });

      const result = await runCompose("docker compose", ["ps"], {
        throwOnError: true,
      });

      expect(result).toEqual({ stdout: "ok", stderr: "", exitCode: 0 });
    });

    it("includes failed args in thrown error message", async () => {
      mockExeca.mockRejectedValueOnce({ exitCode: 3 });

      await expect(
        runCompose("docker compose", ["up", "-d", "--remove-orphans"], {
          throwOnError: true,
        }),
      ).rejects.toThrow("up -d --remove-orphans");
    });

    it("prints the registry auth hint when a pull command fails", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      mockExeca.mockRejectedValueOnce({ exitCode: 1 });

      await runCompose("docker compose", ["pull"]);

      const output = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(output).toContain(`${CLI_NAME} stack register`);
      expect(output).toContain(`${CLI_NAME} stack logs`);
    });

    it("reports a failure as one Error line without the compose command line", async () => {
      // The engine's own reason has already been relayed on stderr; the
      // verdict names the operation and exit code, never the argv.
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      mockExeca.mockRejectedValueOnce({
        exitCode: 1,
        stderr: "no such service: api",
      });

      await runCompose("podman compose", ["logs", "-f", "api"]);

      expect(uiError).toHaveBeenCalledTimes(1);
      expect(uiError).toHaveBeenCalledWith("podman compose logs failed (exit 1)");
      // A failed `stack logs` must not recommend `stack logs`.
      const output = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(output).not.toContain(`${CLI_NAME} stack logs`);
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it("relays compose stderr live through a filter that drops podman's provider exit line", async () => {
      mockExeca.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 });

      await runCompose("podman compose", ["logs", "-f", "api"]);

      const opts = mockExeca.mock.calls[0][2] as {
        stdout: unknown;
        stderr: unknown[];
      };
      expect(opts.stdout).toBe("inherit");
      expect(opts.stderr).toEqual([dropProviderExitLine, "inherit"]);
      // The reason line passes, the wrapper line that restates the full
      // provider argv (binary, -p, -f, --env-file paths) does not.
      expect([...dropProviderExitLine("no such service: api")]).toEqual([
        "no such service: api",
      ]);
      expect([
        ...dropProviderExitLine(
          "Error: executing /usr/local/bin/docker-compose -p ixora -f /home/u/.ixora/docker-compose.yml --env-file /home/u/.ixora/.env --profile mcp logs -f api: exit status 1",
        ),
      ]).toEqual([]);
      expect([...dropProviderExitLine("Error response from daemon: manifest unknown")]).toEqual([
        "Error response from daemon: manifest unknown",
      ]);
    });

    it("targets the configured compose project on every invocation", async () => {
      mockExeca.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 });

      await runCompose("docker compose", ["ps"], { throwOnError: true });

      const argv = mockExeca.mock.calls[0][1] as string[];
      expect(argv.indexOf("-p")).toBeGreaterThanOrEqual(0);
      expect(argv[argv.indexOf("-p") + 1]).toBe("s2up");
    });

    it("passes the shell's HOME through to the compose subprocess", async () => {
      vi.stubEnv("HOME", "/custom/home");
      mockExeca.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 });

      await runCompose("docker compose", ["ps"], { throwOnError: true });

      const env = mockExeca.mock.calls[0][2].env as Record<string, string>;
      expect(env["HOME"]).toBe("/custom/home");
    });

    it("falls back to homedir() when HOME is unset (Windows shells)", async () => {
      // Windows sets USERPROFILE, not HOME; compose interpolates the unset
      // var to "" and the ${HOME}/.ixora bind mounts break without this.
      vi.stubEnv("HOME", undefined);
      mockExeca.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 });

      await runCompose("docker compose", ["ps"], { throwOnError: true });

      const env = mockExeca.mock.calls[0][2].env as Record<string, string>;
      expect(env["HOME"]).toBeTruthy();
      expect(env["HOME"]).toBe(homedir());
    });
  });

  describe("writeComposeFile", () => {
    it("generates each instance's vault key and admin token once, handing the api only the hash", async () => {
      const { ENV_FILE, SYSTEMS_CONFIG, COMPOSE_FILE } = await import(
        "../../src/lib/constants.js"
      );
      rmSync(CONSTANTS_DIR, { recursive: true, force: true });
      mkdirSync(CONSTANTS_DIR, { recursive: true });
      writeFileSync(ENV_FILE, "IXORA_VERSION='v1.0.0'\nDB_PASS='s3cr3t'\n");
      writeFileSync(SYSTEMS_CONFIG, SAMPLE_SYSTEMS_YAML_SINGLE);

      writeComposeFile();

      const keyFile = join(CONSTANTS_DIR, "secrets", "default.vault.key");
      expect(statSync(keyFile).mode & 0o777).toBe(0o644);
      const token = /^SYSTEM_DEFAULT_AGENTOS_KEY='(ixp_\w+)'$/m.exec(
        readFileSync(ENV_FILE, "utf-8"),
      )?.[1];
      expect(token).toBeDefined();
      const compose = readFileSync(COMPOSE_FILE, "utf-8");
      expect(compose).toContain(`IXORA_ADMIN_TOKEN_SHA256: ${sha256Hex(token!)}`);
      expect(compose).not.toContain(token!);
      // The plaintext token is CLI state — never passed to the container env.
      expect(readFileSync(join(CONSTANTS_DIR, "api.env"), "utf-8")).not.toContain(
        token!,
      );

      const key = readFileSync(keyFile, "utf-8");
      const env = readFileSync(ENV_FILE, "utf-8");
      writeComposeFile();
      expect(readFileSync(keyFile, "utf-8")).toBe(key);
      expect(readFileSync(ENV_FILE, "utf-8")).toBe(env);
    });

    it.each(["", "DB_PASS='ai'\n"])(
      "refuses a database on the default password (%j), writing nothing",
      async (dbLine) => {
        const { ENV_FILE, SYSTEMS_CONFIG, COMPOSE_FILE } = await import(
          "../../src/lib/constants.js"
        );
        rmSync(CONSTANTS_DIR, { recursive: true, force: true });
        mkdirSync(CONSTANTS_DIR, { recursive: true });
        writeFileSync(ENV_FILE, `IXORA_VERSION='v1.0.0'\n${dbLine}`);
        writeFileSync(SYSTEMS_CONFIG, SAMPLE_SYSTEMS_YAML_SINGLE);

        expect(() => writeComposeFile()).toThrow(
          /The stack's database uses the default password 'ai'.*"The database uses the default password" in the CLI's docs\/troubleshooting\.md/s,
        );
        expect(existsSync(COMPOSE_FILE)).toBe(false);
      },
    );

    it("creates the one shared vault key the compose mounts when instances share a database", async () => {
      const { ENV_FILE, SYSTEMS_CONFIG, COMPOSE_FILE } = await import(
        "../../src/lib/constants.js"
      );
      rmSync(CONSTANTS_DIR, { recursive: true, force: true });
      mkdirSync(CONSTANTS_DIR, { recursive: true });
      writeFileSync(ENV_FILE, "IXORA_VERSION='v1.0.0'\nDB_PASS='s3cr3t'\nIXORA_DB_ISOLATION='shared'\n");
      writeFileSync(
        SYSTEMS_CONFIG,
        "systems:\n  - id: default\n    name: 'A'\n  - id: dev\n    name: 'B'\n",
      );

      writeComposeFile();

      const secrets = join(CONSTANTS_DIR, "secrets");
      expect(readdirSync(secrets)).toEqual(["shared.vault.key"]);
      const compose = readFileSync(COMPOSE_FILE, "utf-8");
      expect(compose.match(/secrets\/shared\.vault\.key/g)).toHaveLength(2);
      // One bootstrap admin key too: each boot revokes the admin's other
      // bootstrap keys on the shared database.
      const hashes = compose.match(/IXORA_ADMIN_TOKEN_SHA256: \w+/g);
      expect(hashes).toHaveLength(2);
      expect(hashes![0]).toBe(hashes![1]);
    });
  });

  describe("requireInstalled", () => {
    it("throws when .env exists but no system is configured (register-before-install)", async () => {
      const { ENV_FILE, SYSTEMS_CONFIG } = await import(
        "../../src/lib/constants.js"
      );
      mkdirSync(CONSTANTS_DIR, { recursive: true });
      writeFileSync(ENV_FILE, "GHCR_TOKEN='ghp_early'\n");
      rmSync(SYSTEMS_CONFIG, { force: true });

      expect(() => requireInstalled()).toThrow("not installed");
    });
  });

  describe("parseComposePs — published ports", () => {
    it("passes docker v2 Publishers through (real v2.37 shape)", () => {
      // Verified verbatim from `docker compose ps --format json` (v2.37.1).
      const json = JSON.stringify({
        Service: "web",
        State: "running",
        Publishers: [
          { URL: "", TargetPort: 8000, PublishedPort: 18099, Protocol: "tcp" },
        ],
      });
      expect(parseComposePs(json)[0]?.Publishers).toEqual([
        { URL: "", TargetPort: 8000, PublishedPort: 18099, Protocol: "tcp" },
      ]);
    });

    it("normalizes a podman Ports array to Publishers", () => {
      const json = JSON.stringify([
        {
          Names: ["agentos-api-x"],
          State: "running",
          Ports: [{ host_port: 8000, container_port: 8000, protocol: "tcp" }],
        },
      ]);
      expect(parseComposePs(json)[0]?.Publishers).toEqual([
        { TargetPort: 8000, PublishedPort: 8000, Protocol: "tcp" },
      ]);
    });

    it("normalizes a docker-style Ports string to Publishers", () => {
      const json = JSON.stringify({
        Service: "web",
        State: "running",
        Ports: "0.0.0.0:8000->8000/tcp, :::8000->8000/tcp",
      });
      const pubs = parseComposePs(json)[0]?.Publishers ?? [];
      expect(pubs[0]).toEqual({
        PublishedPort: 8000,
        TargetPort: 8000,
        Protocol: "tcp",
      });
    });
  });

  describe("discoverWorkspaceEndpoint", () => {
    let wsDir: string;
    beforeEach(() => {
      wsDir = mkdtempSync(join(tmpdir(), "ixora-tpl-"));
      writeFileSync(join(wsDir, "compose.yaml"), "services: {}\n");
    });
    afterEach(() => rmSync(wsDir, { recursive: true, force: true }));

    const psWith = (json: string) => () => Promise.resolve(json);

    it("derives the host port from the container-8000 mapping (name-independent)", async () => {
      const json = JSON.stringify([
        {
          Name: "agentos-api-coolness", // project-suffixed; must NOT be matched by name
          Service: "agentos-api",
          State: "running",
          Publishers: [{ TargetPort: 8000, PublishedPort: 18099 }],
        },
      ]);
      const ep = await discoverWorkspaceEndpoint(wsDir, 8000, {
        runPs: psWith(json),
      });
      expect(ep).toEqual({ baseUrl: "http://localhost:18099", publishedPort: 18099 });
    });

    it("resolves the host port from a `<hostPort>:8000` mapping", async () => {
      // Correct mapping: host 8123 → container 8000 (where uvicorn listens).
      const json = JSON.stringify([
        {
          Service: "agentos-db",
          State: "running",
          Publishers: [{ TargetPort: 5432, PublishedPort: 5432 }],
        },
        {
          Name: "agentos-api-coolness",
          Service: "agentos-api",
          State: "running",
          Publishers: [{ TargetPort: 8000, PublishedPort: 8123 }],
        },
      ]);
      const ep = await discoverWorkspaceEndpoint(wsDir, 8000, {
        runPs: psWith(json),
      });
      expect(ep).toEqual({ baseUrl: "http://localhost:8123", publishedPort: 8123 });
    });

    it("returns null when the AgentOS container port is not published (e.g. `8000:8123`)", async () => {
      // host 8000 → container 8123, but the app listens on container 8000 →
      // unreachable. Must NOT report a host port that nothing serves.
      const json = JSON.stringify([
        {
          Name: "agentos-api-coolness",
          Service: "agentos-api",
          State: "running",
          Publishers: [{ TargetPort: 8123, PublishedPort: 8000 }],
        },
      ]);
      expect(
        await discoverWorkspaceEndpoint(wsDir, 8000, { runPs: psWith(json) }),
      ).toBeNull();
    });

    it("returns null when running but nothing maps the container port", async () => {
      const json = JSON.stringify([
        {
          Service: "db",
          State: "running",
          Publishers: [{ TargetPort: 5432, PublishedPort: 5432 }],
        },
      ]);
      expect(await discoverWorkspaceEndpoint(wsDir, 8000, { runPs: psWith(json) })).toBeNull();
    });

    it("returns null when the container mapping exists but is not running", async () => {
      const json = JSON.stringify([
        {
          Service: "agentos-api",
          State: "exited",
          Publishers: [{ TargetPort: 8000, PublishedPort: 8000 }],
        },
      ]);
      expect(await discoverWorkspaceEndpoint(wsDir, 8000, { runPs: psWith(json) })).toBeNull();
    });

    it("honors a non-default container port", async () => {
      const json = JSON.stringify([
        {
          Service: "agentos-api",
          State: "running",
          Publishers: [{ TargetPort: 9001, PublishedPort: 7000 }],
        },
      ]);
      const ep = await discoverWorkspaceEndpoint(wsDir, 9001, { runPs: psWith(json) });
      expect(ep?.baseUrl).toBe("http://localhost:7000");
    });

    it("returns null when the workspace has no compose file", async () => {
      const empty = mkdtempSync(join(tmpdir(), "ixora-empty-"));
      try {
        expect(await discoverWorkspaceEndpoint(empty, 8000)).toBeNull();
      } finally {
        rmSync(empty, { recursive: true, force: true });
      }
    });

    it("returns null when the ps call throws", async () => {
      const ep = await discoverWorkspaceEndpoint(wsDir, 8000, {
        runPs: () => Promise.reject(new Error("boom")),
      });
      expect(ep).toBeNull();
    });

    it("returns null on empty/garbage ps output", async () => {
      expect(await discoverWorkspaceEndpoint(wsDir, 8000, { runPs: psWith("") })).toBeNull();
    });
  });
});
