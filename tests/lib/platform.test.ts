import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  platformComposeEnv,
  getComposeParts,
  getRuntimeBin,
} from "../../src/lib/platform.js";

// We can't easily mock execa in ESM for detectComposeCmd, but we can test the pure functions

describe("platform", () => {
  describe("platformComposeEnv", () => {
    let tmpDir: string;
    let envFile: string;
    let savedDbImage: string | undefined;

    beforeEach(() => {
      tmpDir = mkdtempSync(join(tmpdir(), "ixora-test-"));
      envFile = join(tmpDir, ".env");
      savedDbImage = process.env["IXORA_DB_IMAGE"];
      delete process.env["IXORA_DB_IMAGE"];
    });

    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true });
      if (savedDbImage === undefined) {
        delete process.env["IXORA_DB_IMAGE"];
      } else {
        process.env["IXORA_DB_IMAGE"] = savedDbImage;
      }
    });

    it("returns empty object on non-ppc64 arch", () => {
      writeFileSync(envFile, "IXORA_VERSION='v1.2.3'\n");
      expect(platformComposeEnv(envFile, "x64")).toEqual({});
      expect(platformComposeEnv(envFile, "arm64")).toEqual({});
    });

    it("injects the stack-version-tagged ixora-db image on ppc64", () => {
      writeFileSync(envFile, "IXORA_VERSION='v1.2.3'\n");
      expect(platformComposeEnv(envFile, "ppc64")).toEqual({
        IXORA_DB_IMAGE: "ghcr.io/ibmi-agi/ixora-db:v1.2.3",
      });
    });

    it("falls back to :latest when no version is pinned", () => {
      expect(platformComposeEnv(envFile, "ppc64")).toEqual({
        IXORA_DB_IMAGE: "ghcr.io/ibmi-agi/ixora-db:latest",
      });
    });

    it("injects nothing when IXORA_DB_IMAGE is set in .env", () => {
      writeFileSync(
        envFile,
        "IXORA_VERSION='v1.2.3'\nIXORA_DB_IMAGE='my.registry/custom-db:1'\n",
      );
      expect(platformComposeEnv(envFile, "ppc64")).toEqual({});
    });

    it("injects nothing when IXORA_DB_IMAGE is set in the process env", () => {
      process.env["IXORA_DB_IMAGE"] = "my.registry/custom-db:1";
      expect(platformComposeEnv(envFile, "ppc64")).toEqual({});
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
});
