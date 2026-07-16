import { describe, it, expect, vi, beforeEach } from "vitest";
import { execa } from "execa";
import { envGet, updateEnvKey } from "../../src/lib/env.js";
import {
  detectComposeCmd,
  detectPlatform,
  getComposeParts,
  getRuntimeBin,
  persistRuntime,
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
