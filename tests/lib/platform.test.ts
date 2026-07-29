import { describe, it, expect, vi, beforeEach } from "vitest";
import { execa } from "execa";
import { envGet, updateEnvKey } from "../../src/lib/env.js";
import {
  detectComposeCmd,
  detectPlatform,
  getComposeParts,
  getRuntimeBin,
  persistRuntime,
  verifyComposeProvider,
  verifyRuntimeRunning,
  RUNTIME_ENV_KEY,
} from "../../src/lib/platform.js";

vi.mock("../../src/lib/env.js", () => ({
  envGet: vi.fn().mockReturnValue(""),
  updateEnvKey: vi.fn(),
}));

vi.mock("execa", () => ({
  execa: vi.fn(),
}));

describe("platform", () => {
  describe("detectPlatform", () => {
    it("returns empty object for non-ppc64 arch", () => {
      // Default CI/dev machine is x64 or arm64
      const result = detectPlatform();
      // On non-ppc64, dbImage should be undefined
      if (process.arch !== "ppc64") {
        expect(result.dbImage).toBeUndefined();
      }
    });
  });

  describe("getComposeParts", () => {
    it("splits 'docker compose' correctly", () => {
      const [bin, args] = getComposeParts("docker compose");
      expect(bin).toBe("docker");
      expect(args).toEqual(["compose"]);
    });

    it("splits 'podman compose' correctly", () => {
      const [bin, args] = getComposeParts("podman compose");
      expect(bin).toBe("podman");
      expect(args).toEqual(["compose"]);
    });

    it("handles 'docker-compose' as single binary", () => {
      const [bin, args] = getComposeParts("docker-compose");
      expect(bin).toBe("docker-compose");
      expect(args).toEqual([]);
    });
  });

  describe("getRuntimeBin", () => {
    it("returns docker for docker compose", () => {
      expect(getRuntimeBin("docker compose")).toBe("docker");
    });

    it("returns docker for docker-compose", () => {
      expect(getRuntimeBin("docker-compose")).toBe("docker");
    });

    it("returns podman for podman compose", () => {
      expect(getRuntimeBin("podman compose")).toBe("podman");
    });
  });

  describe("detectComposeCmd", () => {
    beforeEach(() => {
      vi.mocked(envGet).mockReturnValue("");
      vi.mocked(execa).mockReset();
    });

    it("explicit --runtime wins over the stored runtime", async () => {
      vi.mocked(envGet).mockReturnValue("podman");
      expect(await detectComposeCmd("docker")).toBe("docker compose");
      expect(execa).not.toHaveBeenCalled();
    });

    it("uses stored IXORA_RUNTIME=podman without probing", async () => {
      vi.mocked(envGet).mockReturnValue("podman");
      expect(await detectComposeCmd()).toBe("podman compose");
      expect(envGet).toHaveBeenCalledWith(RUNTIME_ENV_KEY);
      expect(execa).not.toHaveBeenCalled();
    });

    it("uses stored IXORA_RUNTIME=docker without probing", async () => {
      vi.mocked(envGet).mockReturnValue("docker");
      expect(await detectComposeCmd()).toBe("docker compose");
      expect(execa).not.toHaveBeenCalled();
    });

    it("falls back to probing when the stored value is unknown", async () => {
      vi.mocked(envGet).mockReturnValue("bogus");
      vi.mocked(execa).mockResolvedValue(
        {} as unknown as ReturnType<typeof execa>,
      );
      expect(await detectComposeCmd()).toBe("docker compose");
      expect(execa).toHaveBeenCalledWith("docker", ["compose", "version"]);
    });

    it("probes podman when docker compose is unavailable", async () => {
      vi.mocked(execa)
        .mockRejectedValueOnce(new Error("docker not found"))
        .mockResolvedValue({} as unknown as ReturnType<typeof execa>);
      expect(await detectComposeCmd()).toBe("podman compose");
      expect(execa).toHaveBeenCalledWith("podman", ["compose", "version"]);
    });

    it("rejects an unknown explicit runtime", async () => {
      await expect(detectComposeCmd("containerd")).rejects.toThrow(
        "Unknown runtime",
      );
    });
  });

  describe("verifyRuntimeRunning", () => {
    beforeEach(() => {
      vi.mocked(execa).mockReset();
    });

    it("throws an actionable error when the engine is not running", async () => {
      vi.mocked(execa).mockRejectedValue(new Error("cannot connect"));
      await expect(verifyRuntimeRunning("podman compose")).rejects.toThrow(
        "Podman is not running",
      );
    });

    it("verifies a compose provider once the podman engine is up", async () => {
      // podman info resolves, then `podman compose version` resolves.
      vi.mocked(execa).mockResolvedValue(
        {} as unknown as ReturnType<typeof execa>,
      );
      await expect(
        verifyRuntimeRunning("podman compose"),
      ).resolves.toBeUndefined();
      expect(execa).toHaveBeenCalledWith("podman", ["info"]);
      expect(execa).toHaveBeenCalledWith("podman", ["compose", "version"]);
    });

    it("throws a provider error when podman is up but no provider exists", async () => {
      vi.mocked(execa)
        // podman info succeeds (engine reachable)...
        .mockResolvedValueOnce({} as unknown as ReturnType<typeof execa>)
        // ...but `podman compose version` fails (no provider on PATH).
        .mockRejectedValueOnce(new Error("looking up compose provider failed"));
      await expect(verifyRuntimeRunning("podman compose")).rejects.toThrow(
        "Podman has no Compose provider installed",
      );
    });

    it("does not probe for a provider under docker", async () => {
      vi.mocked(execa).mockResolvedValue(
        {} as unknown as ReturnType<typeof execa>,
      );
      await verifyRuntimeRunning("docker compose");
      expect(execa).toHaveBeenCalledTimes(1);
      expect(execa).toHaveBeenCalledWith("docker", ["info"]);
    });
  });

  describe("verifyComposeProvider", () => {
    beforeEach(() => {
      vi.mocked(execa).mockReset();
    });

    it("is a no-op for docker compose (built-in provider)", async () => {
      await verifyComposeProvider("docker compose");
      expect(execa).not.toHaveBeenCalled();
    });

    it("is a no-op for v1 docker-compose (it is the provider)", async () => {
      await verifyComposeProvider("docker-compose");
      expect(execa).not.toHaveBeenCalled();
    });

    it("throws an actionable install hint when the podman provider is missing", async () => {
      vi.mocked(execa).mockRejectedValue(
        new Error("looking up compose provider failed"),
      );
      await expect(verifyComposeProvider("podman compose")).rejects.toThrow(
        /podman-compose/,
      );
    });
  });

  describe("persistRuntime", () => {
    beforeEach(() => {
      vi.mocked(updateEnvKey).mockClear();
    });

    it("records podman for podman compose", () => {
      persistRuntime("podman compose");
      expect(updateEnvKey).toHaveBeenCalledWith(RUNTIME_ENV_KEY, "podman");
    });

    it("records docker for docker compose", () => {
      persistRuntime("docker compose");
      expect(updateEnvKey).toHaveBeenCalledWith(RUNTIME_ENV_KEY, "docker");
    });

    it("does not record v1 docker-compose", () => {
      persistRuntime("docker-compose");
      expect(updateEnvKey).not.toHaveBeenCalled();
    });
  });
});
