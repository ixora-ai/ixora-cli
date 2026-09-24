import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// `ixora stack remove` removes stack instances only; other kinds are removed
// with `ixora instances remove`.

const tmpDir = mkdtempSync(join(tmpdir(), "ixora-stack-remove-"));

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/constants.js")
  >("../../src/lib/constants.js");
  return {
    ...actual,
    IXORA_DIR: tmpDir,
    ENV_FILE: join(tmpDir, ".env"),
    COMPOSE_FILE: join(tmpDir, "docker-compose.yml"),
    SYSTEMS_CONFIG: join(tmpDir, "ixora-systems.yaml"),
    API_ENV_FILE: join(tmpDir, "api.env"),
  };
});

const { createProgram } = await import("../../src/cli.js");

const SYSTEMS = join(tmpDir, "ixora-systems.yaml");
const YAML = `systems:
  - id: default
    name: 'Local'
  - id: prod
    name: 'Prod'
    kind: external
    url: 'https://acmedev.example.com'
`;

describe("stack remove", () => {
  let errSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    writeFileSync(join(tmpDir, ".env"), "IXORA_VERSION='latest'\n");
    writeFileSync(SYSTEMS, YAML);
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
  });

  afterEach(() => {
    errSpy.mockRestore();
    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it("refuses an external instance and points at instances remove", async () => {
    await expect(
      createProgram().parseAsync(["node", "ixora", "stack", "remove", "prod"]),
    ).rejects.toThrow("process.exit(1)");

    const stderr = errSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(stderr).toContain("'prod' is an external instance, not a stack instance");
    expect(stderr).toContain("ixora instances remove prod");
    expect(readFileSync(SYSTEMS, "utf-8")).toContain("id: prod");
  });

  it("instances remove still removes it", async () => {
    await createProgram().parseAsync(["node", "ixora", "instances", "remove", "prod"]);
    expect(readFileSync(SYSTEMS, "utf-8")).not.toContain("id: prod");
  });
});
