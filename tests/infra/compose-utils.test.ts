import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("execa", () => ({ execa: vi.fn() }));

const { execa } = await import("execa");
const { runDockerComposeUp, runDockerComposeDown } = await import(
  "../../src/commands/infra/compose-utils.js"
);

const mockedExeca = vi.mocked(execa);

describe("compose-utils exit-code propagation", () => {
  beforeEach(() => {
    mockedExeca.mockReset();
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
