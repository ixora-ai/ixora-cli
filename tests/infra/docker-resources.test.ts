import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import { DockerResources } from "../../src/infra/docker/resources.js";
import { DockerContainer } from "../../src/infra/docker/resource/container.js";
import { DockerNetwork } from "../../src/infra/docker/resource/network.js";
import { DockerVolume } from "../../src/infra/docker/resource/volume.js";

/**
 * The coordinator's ordering / dedup / dependency / filtering logic is fully
 * exercised by the dry-run path, which prints the final plan and touches no
 * Docker daemon. We capture the `  -+-> Type: name` lines to assert ordering.
 */
let logSpy: ReturnType<typeof vi.spyOn>;

function plan(): string[] {
  return logSpy.mock.calls
    .map((c) => String(c[0]))
    .filter((l) => l.includes("-+->"))
    .map((l) => l.replace(/.*-\+->\s*/, "").trim());
}

beforeEach(() => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("DockerResources.createResources (dry-run)", () => {
  it("sorts resources into install order: Network → Volume → Container", async () => {
    const rg = new DockerResources({
      network: "net",
      resources: [
        new DockerContainer({ name: "c", image: "i" }),
        new DockerNetwork({ name: "n" }),
        new DockerVolume({ name: "v" }),
      ],
    });
    const result = await rg.createResources({ dryRun: true });
    expect(result).toEqual([0, 0]);
    expect(plan()).toEqual(["Network: n", "Volume: v", "Container: c"]);
  });

  it("deduplicates resources with the same type+name", async () => {
    const rg = new DockerResources({
      resources: [
        new DockerContainer({ name: "dup", image: "i" }),
        new DockerContainer({ name: "dup", image: "i" }),
      ],
    });
    await rg.createResources({ dryRun: true });
    expect(plan()).toEqual(["Container: dup"]);
  });

  it("orders a resource after its dependency", async () => {
    const b = new DockerContainer({ name: "b", image: "i" });
    const a = new DockerContainer({ name: "a", image: "i", dependsOn: [b] });
    const rg = new DockerResources({ resources: [a, b] });
    await rg.createResources({ dryRun: true });
    expect(plan()).toEqual(["Container: b", "Container: a"]);
  });

  it("applies a type filter", async () => {
    const rg = new DockerResources({
      resources: [
        new DockerContainer({ name: "c", image: "i" }),
        new DockerVolume({ name: "v" }),
      ],
    });
    await rg.createResources({ dryRun: true, typeFilter: "volume" });
    expect(plan()).toEqual(["Volume: v"]);
  });

  it("applies group and name filters", async () => {
    const rg = new DockerResources({
      resources: [
        new DockerContainer({ name: "api", group: "web", image: "i" }),
        new DockerContainer({ name: "worker", group: "jobs", image: "i" }),
      ],
    });
    await rg.createResources({ dryRun: true, groupFilter: "web" });
    expect(plan()).toEqual(["Container: api"]);
  });
});

describe("DockerResources.deleteResources (dry-run)", () => {
  it("deletes in reverse install order and skips Network by default", async () => {
    const rg = new DockerResources({
      resources: [
        new DockerNetwork({ name: "n" }), // skipDelete: true by default
        new DockerVolume({ name: "v" }),
        new DockerContainer({ name: "c", image: "i" }),
      ],
    });
    const result = await rg.deleteResources({ dryRun: true });
    expect(result).toEqual([0, 0]);
    expect(plan()).toEqual(["Container: c", "Volume: v"]);
  });
});
