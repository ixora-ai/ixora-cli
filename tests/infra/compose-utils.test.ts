import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("execa", () => ({ execa: vi.fn() }));

// Mock compose-cmd detection so it doesn't consume an execa call (and so we can
// drive docker-vs-podman per test). getComposeParts stays real.
vi.mock("../../src/lib/platform.js", async (importOriginal) => {
  const mod = (await importOriginal()) as typeof import(
    "../../src/lib/platform.js"
  );
  return { ...mod, detectComposeCmd: vi.fn().mockResolvedValue("docker compose") };
});

const { execa } = await import("execa");
const { detectComposeCmd } = await import("../../src/lib/platform.js");
const { runDockerComposeUp, runDockerComposeDown } = await import(
  "../../src/commands/workspace/compose-utils.js"
);

const mockedExeca = vi.mocked(execa);
const mockedDetect = vi.mocked(detectComposeCmd);

describe("compose-utils exit-code propagation", () => {
  beforeEach(() => {
    mockedExeca.mockReset();
    mockedDetect.mockReset();
    mockedDetect.mockResolvedValue("docker compose");
  });

  it("returns 0 when docker compose succeeds", async () => {
    mockedExeca.mockResolvedValue({} as never);
    expect(await runDockerComposeUp("/ws/compose.yaml")).toBe(0);
    expect(await runDockerComposeDown("/ws/compose.yaml")).toBe(0);
  });

  it("returns the compose exit code on failure", async () => {
    mockedExeca.mockRejectedValue(Object.assign(new Error("boom"), { exitCode: 17 }));
    expect(await runDockerComposeUp("/ws/compose.yaml")).toBe(17);
  });

  it("defaults to exit code 1 when the error carries no exitCode", async () => {
    mockedExeca.mockRejectedValue(new Error("nope"));
    expect(await runDockerComposeDown("/ws/compose.yaml")).toBe(1);
  });
});

describe("compose-utils runtime routing (podman support)", () => {
  beforeEach(() => {
    mockedExeca.mockReset();
    mockedExeca.mockResolvedValue({} as never);
    mockedDetect.mockReset();
    mockedDetect.mockResolvedValue("docker compose");
  });

  it("uses the docker binary + `compose` subcommand by default", async () => {
    await runDockerComposeUp("/ws/compose.yaml");
    expect(mockedExeca).toHaveBeenCalledWith(
      "docker",
      ["compose", "-f", "/ws/compose.yaml", "up", "-d", "--build"],
      expect.objectContaining({ cwd: "/ws" }),
    );
  });

  it("routes through podman when detectComposeCmd returns 'podman compose'", async () => {
    mockedDetect.mockResolvedValue("podman compose");
    await runDockerComposeDown("/ws/compose.yaml");
    expect(mockedExeca).toHaveBeenCalledWith(
      "podman",
      ["compose", "-f", "/ws/compose.yaml", "down"],
      expect.objectContaining({ cwd: "/ws" }),
    );
  });

  it("uses the docker-compose v1 binary with no subcommand", async () => {
    mockedDetect.mockResolvedValue("docker-compose");
    await runDockerComposeUp("/ws/compose.yaml");
    expect(mockedExeca).toHaveBeenCalledWith(
      "docker-compose",
      ["-f", "/ws/compose.yaml", "up", "-d", "--build"],
      expect.objectContaining({ cwd: "/ws" }),
    );
  });
});
