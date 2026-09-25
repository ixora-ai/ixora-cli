import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const pkg = JSON.parse(
  readFileSync(
    join(fileURLToPath(import.meta.url), "..", "..", "..", "package.json"),
    "utf8",
  ),
) as { version: string };

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/constants.js")
  >("../../src/lib/constants.js");
  const tmpDir = mkdtempSync(join(tmpdir(), "ixora-version-test-"));
  return {
    ...actual,
    IXORA_DIR: tmpDir,
    ENV_FILE: join(tmpDir, ".env"),
    COMPOSE_FILE: join(tmpDir, "docker-compose.yml"),
  };
});

const runComposeCaptureMock = vi.fn();
vi.mock("../../src/lib/compose.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/compose.js")>(
    "../../src/lib/compose.js",
  );
  return {
    ...actual,
    runComposeCapture: (...args: unknown[]) => runComposeCaptureMock(...args),
  };
});

vi.mock("../../src/lib/platform.js", () => ({
  detectComposeCmd: vi.fn().mockResolvedValue("docker compose"),
}));

// `docker compose images --format json` as docker compose v2.29 prints it:
// one JSON array, rows named by ContainerName (there is no Service key).
const DOCKER_COMPOSE_IMAGES_JSON = JSON.stringify([
  {
    ID: "sha256:2e016b20f23d7f0b5ca0fe04def8749662bf4b8278679917d827707b30c26a87",
    ContainerName: "ixora-agentos-db-1",
    Repository: "agnohq/pgvector",
    Tag: "18",
    Size: 550959556,
  },
  {
    ID: "sha256:fa4e543a85a21f5dabbc82cdb2d7e4dc162a88206eee3d881251bd85bb8e7709",
    ContainerName: "ixora-api-default-1",
    Repository: "ghcr.io/ibmi-agi/ixora-api",
    Tag: "v0.0.42",
    Size: 678890410,
  },
]);

const { ENV_FILE, COMPOSE_FILE } = await import("../../src/lib/constants.js");
const { cmdVersion } = await import("../../src/commands/version.js");

describe("version command", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    rmSync(ENV_FILE, { force: true });
    rmSync(COMPOSE_FILE, { force: true });
    runComposeCaptureMock.mockReset();
    consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  it("shows version number from package.json", async () => {
    await cmdVersion();

    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining(`ixora ${pkg.version}`),
    );
  });

  it("names each running container from docker compose's ContainerName", async () => {
    writeFileSync(ENV_FILE, "IXORA_VERSION='v0.0.42'\n");
    writeFileSync(COMPOSE_FILE, "services: {}\n");
    runComposeCaptureMock.mockResolvedValue(DOCKER_COMPOSE_IMAGES_JSON);

    await cmdVersion();

    const lines = consoleSpy.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes("Running containers:"))).toBe(true);
    const row = (name: string) => lines.find((l) => l.trimStart().startsWith(name));
    expect(row("ixora-agentos-db-1")).toContain("agnohq/pgvector:18");
    expect(row("ixora-api-default-1")).toContain("ghcr.io/ibmi-agi/ixora-api:v0.0.42");
  });

  it("prints no model: the default model lives on the instance (ixora models default)", async () => {
    writeFileSync(ENV_FILE, "IXORA_VERSION='v0.0.42'\nIXORA_AGENT_MODEL='openai:gpt-4o'\n");

    await cmdVersion();

    const lines = consoleSpy.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes("model"))).toBe(false);
  });
});
