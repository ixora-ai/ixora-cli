import { describe, it, expect, vi, afterEach } from "vitest";
import { CLI_NAME, HEALTH_TIMEOUT } from "../../src/lib/constants.js";
import { findApiContainer, waitForHealthy } from "../../src/lib/health.js";
import { runComposeCapture } from "../../src/lib/compose.js";
import { DOCKER_PS_NDJSON, PODMAN_PS_JSON } from "../helpers/fixtures.js";

const execaMock = vi.fn();
vi.mock("execa", () => ({
  execa: (...args: unknown[]) => execaMock(...args),
}));

// ora prints its final line to stderr; capture it so the failure wording —
// what the user actually sees when a boot goes wrong — can be asserted.
const spinnerFailMock = vi.fn();
vi.mock("ora", () => ({
  default: () => {
    const spinner = {
      text: "",
      start: () => spinner,
      stop: () => spinner,
      succeed: () => spinner,
      warn: () => spinner,
      fail: (...args: unknown[]) => spinnerFailMock(...args),
    };
    return spinner;
  },
}));

/** Split the mocked execa calls into the state inspects and the health inspects. */
function inspectFormat(call: unknown[]): string {
  const args = call[1] as string[];
  return args.includes("inspect") ? args[2] : "";
}
const isStateInspect = (call: unknown[]) =>
  inspectFormat(call).startsWith("{{.State.Status}}");
const isHealthInspect = (call: unknown[]) =>
  inspectFormat(call) === "{{.State.Health.Status}}";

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
    // Not vi.restoreAllMocks(): that would also wipe the hoisted
    // runComposeCapture mock and every later test would skip the health check.
    afterEach(() => {
      vi.useRealTimers();
      execaMock.mockReset();
      spinnerFailMock.mockReset();
      vi.mocked(runComposeCapture).mockClear();
    });

    it("looks for the API container across every state, not just running ones", async () => {
      // A crash-looping container is between restarts most of the time and a
      // plain `ps` hides it — the wait then skipped itself as a success.
      execaMock.mockResolvedValue({ stdout: "exited|0|false" });
      await expect(waitForHealthy("docker compose", { timeout: 20 })).resolves.toBe(
        false,
      );
      expect(vi.mocked(runComposeCapture)).toHaveBeenCalledWith("docker compose", [
        "ps",
        "--all",
        "--format",
        "json",
      ]);
    });

    it("falls back to a plain ps when the compose implementation rejects --all", async () => {
      // podman-compose has no --all flag (its ps lists every state anyway).
      vi.mocked(runComposeCapture).mockRejectedValueOnce(
        new Error("unrecognized arguments: --all"),
      );
      execaMock.mockResolvedValue({ stdout: "exited|0|false" });
      await expect(waitForHealthy("docker compose", { timeout: 20 })).resolves.toBe(
        false,
      );
      expect(vi.mocked(runComposeCapture)).toHaveBeenLastCalledWith(
        "docker compose",
        ["ps", "--format", "json"],
      );
      expect(spinnerFailMock).toHaveBeenCalledWith("API container failed to start");
    });

    it("fails immediately when podman reports the container as stopped", async () => {
      // podman's state between an exit and its cleanup or policy restart; a
      // fast crash loop is sampled here almost every time.
      execaMock.mockResolvedValue({ stdout: "stopped|0|false" });
      await expect(waitForHealthy("docker compose", { timeout: 20 })).resolves.toBe(
        false,
      );
      expect(execaMock).toHaveBeenCalledTimes(1);
    });

    it("counts wall-clock time, so slow inspects cannot stretch the timeout", async () => {
      vi.useFakeTimers();
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      // Every inspect reports a container that is up but not yet healthy, and
      // each one costs 5 s of (fake) wall-clock — a loaded engine.
      execaMock.mockImplementation(async (_bin: string, args: string[]) => {
        vi.advanceTimersByTime(5000);
        return {
          stdout: isHealthInspect([_bin, args]) ? "starting" : "running|0|false",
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

      // The timeout hint names the service it judged — there is no bare
      // `api` service for `ixora stack logs` to tail.
      const output = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
      logSpy.mockRestore();
      expect(output).toContain(`${CLI_NAME} stack logs api-default`);
    });

    it("points the failure hint at the api service it was asked to wait on", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.mocked(runComposeCapture).mockResolvedValueOnce(
        JSON.stringify([
          { Name: "ixora-api-default-1", Service: "api-default", State: "running" },
          { Name: "ixora-api-dev-1", Service: "api-dev", State: "exited" },
        ]),
      );
      execaMock.mockResolvedValue({ stdout: "exited|0|false" });
      await expect(
        waitForHealthy("docker compose", { timeout: 20, service: "api-dev" }),
      ).resolves.toBe(false);
      expect(execaMock.mock.calls[0]?.[1]).toContain("ixora-api-dev-1");
      const output = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
      logSpy.mockRestore();
      expect(output).toContain(`${CLI_NAME} stack logs api-dev`);
    });

    it("fails immediately when the container has exited", async () => {
      execaMock.mockResolvedValue({ stdout: "exited|0|false" });
      await expect(waitForHealthy("docker compose", { timeout: 20 })).resolves.toBe(
        false,
      );
      expect(execaMock).toHaveBeenCalledTimes(1);
      expect(spinnerFailMock).toHaveBeenCalledWith("API container failed to start");
    });

    it("fails within seconds when the container keeps restarting (restart: unless-stopped)", async () => {
      vi.useFakeTimers();
      // podman restarts a crashed container immediately, so every sample is
      // `running` — only the restart count moves. Without reading it, this
      // loop is indistinguishable from a slow boot until the timeout expires.
      let restartCount = 0;
      execaMock.mockImplementation(async (_bin: string, args: string[]) => ({
        stdout: isHealthInspect([_bin, args])
          ? "starting"
          : `running|${restartCount++}|false`,
      }));

      const result = waitForHealthy("docker compose", { timeout: 600 });
      await vi.runAllTimersAsync();
      expect(await result).toBe(false);

      // One sample to learn the baseline, one that shows growth — 2 s in, not
      // 600.
      expect(execaMock.mock.calls.filter(isStateInspect)).toHaveLength(2);
      expect(spinnerFailMock).toHaveBeenCalledWith(
        expect.stringContaining("keeps crashing (restarted 1 time in 2s)"),
      );
    });

    it("fails immediately when docker reports the container as restarting", async () => {
      // docker's restart backoff parks the container in `restarting`; podman
      // never reports that state, hence the restart-count path above.
      execaMock.mockResolvedValue({ stdout: "restarting|1|false" });
      await expect(waitForHealthy("docker compose", { timeout: 20 })).resolves.toBe(
        false,
      );
      expect(execaMock).toHaveBeenCalledTimes(1);
      expect(spinnerFailMock).toHaveBeenCalledWith(
        expect.stringContaining("keeps crashing"),
      );
    });

    it("does not mistake a high but stable restart count for a crash loop", async () => {
      // podman keeps RestartCount across stop/start, so only growth during
      // this wait may count — a container that comes up healthy at 57 is fine.
      execaMock.mockImplementation(async (_bin: string, args: string[]) => ({
        stdout: isHealthInspect([_bin, args]) ? "healthy" : "running|57|false",
      }));
      await expect(waitForHealthy("docker compose", { timeout: 20 })).resolves.toBe(
        true,
      );
      expect(spinnerFailMock).not.toHaveBeenCalled();
    });

    it("names an OOM kill on a container that failed to boot", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      execaMock.mockResolvedValue({ stdout: "exited|0|true" });
      await expect(waitForHealthy("docker compose", { timeout: 20 })).resolves.toBe(
        false,
      );
      const output = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
      logSpy.mockRestore();
      expect(output).toContain("OOM-killed");
      expect(output).toContain(`${CLI_NAME} stack logs api-default`);
    });

    it("never fails on the OOMKilled flag alone", async () => {
      // podman sets OOMKilled when any process in the cgroup was OOM-killed
      // and keeps it across restarts — a healthy container can carry it.
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      execaMock.mockImplementation(async (_bin: string, args: string[]) => ({
        stdout: isHealthInspect([_bin, args]) ? "healthy" : "running|1|true",
      }));
      await expect(waitForHealthy("docker compose", { timeout: 20 })).resolves.toBe(
        true,
      );
      const output = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
      logSpy.mockRestore();
      expect(spinnerFailMock).not.toHaveBeenCalled();
      expect(output).not.toContain("OOM-killed");
    });
  });

  describe("findApiContainer", () => {
    it("finds the api container in docker compose v2 NDJSON", () => {
      expect(findApiContainer(DOCKER_PS_NDJSON)).toEqual({
        name: "ixora-api-default-1",
        service: "api-default",
      });
    });

    it("finds the api container in podman-compose ps JSON", () => {
      expect(findApiContainer(PODMAN_PS_JSON)).toEqual({
        name: "ixora_api-default_1",
        service: "api-default",
      });
    });

    it("targets a specific api service when given", () => {
      const out = JSON.stringify([
        { Name: "ixora-api-default-1", Service: "api-default", State: "running" },
        { Name: "ixora-api-dev-1", Service: "api-dev", State: "running" },
      ]);
      expect(findApiContainer(out, "api-dev")?.name).toBe("ixora-api-dev-1");
    });

    it("returns undefined when no api container exists", () => {
      const out = JSON.stringify([
        { Name: "ixora-ui-1", Service: "ui", State: "running" },
      ]);
      expect(findApiContainer(out)).toBeUndefined();
      expect(findApiContainer("")).toBeUndefined();
    });
  });
});
