import { describe, it, expect, vi, afterEach } from "vitest";
import { HEALTH_TIMEOUT } from "../../src/lib/constants.js";
import { findApiContainerName, waitForHealthy } from "../../src/lib/health.js";
import { DOCKER_PS_NDJSON, PODMAN_PS_JSON } from "../helpers/fixtures.js";

const execaMock = vi.fn();
vi.mock("execa", () => ({
  execa: (...args: unknown[]) => execaMock(...args),
}));

vi.mock("../../src/lib/compose.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/compose.js")
  >("../../src/lib/compose.js");
  // vi.mock is hoisted above the fixture import, so load it here.
  const fixtures = await import("../helpers/fixtures.js");
  return {
    ...actual,
    runComposeCapture: vi.fn().mockResolvedValue(fixtures.DOCKER_PS_NDJSON),
  };
});

describe("health", () => {
  it("has a default timeout of 30 seconds", () => {
    expect(HEALTH_TIMEOUT).toBe(30);
  });

  describe("waitForHealthy", () => {
    afterEach(() => {
      vi.useRealTimers();
      execaMock.mockReset();
    });

    it("counts wall-clock time, so slow inspects cannot stretch the timeout", async () => {
      vi.useFakeTimers();
      // Every inspect reports a container that is up but not yet healthy, and
      // each one costs 5 s of (fake) wall-clock — a loaded engine.
      execaMock.mockImplementation(async (_bin: string, args: string[]) => {
        vi.advanceTimersByTime(5000);
        return {
          stdout: args.includes("{{.State.Status}}") ? "running" : "starting",
        };
      });

      const result = waitForHealthy("docker compose", { timeout: 20 });
      await vi.runAllTimersAsync();
      expect(await result).toBe(false);

      // 20 s budget at ~12 s per iteration (two inspects + the 2 s sleep) is
      // two iterations. Counting sleeps instead would have run ten.
      const inspects = execaMock.mock.calls.filter((c) =>
        (c[1] as string[]).includes("inspect"),
      );
      expect(inspects.length).toBeLessThanOrEqual(6);
    });

    it("fails immediately when the container has exited", async () => {
      execaMock.mockResolvedValue({ stdout: "exited" });
      await expect(waitForHealthy("docker compose", { timeout: 20 })).resolves.toBe(
        false,
      );
      expect(execaMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("findApiContainerName", () => {
    it("finds the api container in docker compose v2 NDJSON", () => {
      expect(findApiContainerName(DOCKER_PS_NDJSON)).toBe(
        "ixora-api-default-1",
      );
    });

    it("finds the api container in podman-compose ps JSON", () => {
      expect(findApiContainerName(PODMAN_PS_JSON)).toBe("ixora_api-default_1");
    });

    it("targets a specific api service when given", () => {
      const out = JSON.stringify([
        { Name: "ixora-api-default-1", Service: "api-default", State: "running" },
        { Name: "ixora-api-dev-1", Service: "api-dev", State: "running" },
      ]);
      expect(findApiContainerName(out, "api-dev")).toBe("ixora-api-dev-1");
    });

    it("returns empty string when no api container exists", () => {
      const out = JSON.stringify([
        { Name: "ixora-ui-1", Service: "ui", State: "running" },
      ]);
      expect(findApiContainerName(out)).toBe("");
      expect(findApiContainerName("")).toBe("");
    });
  });
});
