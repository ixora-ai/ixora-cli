import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";

import { DockerContainer } from "../../src/infra/docker/resource/container.js";
import { DockerNetwork } from "../../src/infra/docker/resource/network.js";
import {
  isInfraResource,
} from "../../src/infra/base/resource.js";
import { isInfraResources } from "../../src/infra/base/resources.js";
import { DockerResources } from "../../src/infra/docker/resources.js";

describe("InfraResource filtering (via DockerContainer)", () => {
  const c = new DockerContainer({ name: "api", group: "web", env: "dev", image: "x" });

  it("getResourceType / getResourceTypeList reflect the concrete type", () => {
    expect(c.getResourceType()).toBe("Container");
    expect(c.getResourceTypeList()).toEqual(["container"]);
  });

  it("matchesFilters does substring matching on group/name and exact-lower on type", () => {
    expect(c.matchesFilters("we", "ap", "container")).toBe(true);
    expect(c.matchesFilters("db", null, null)).toBe(false);
    expect(c.matchesFilters(null, null, "volume")).toBe(false);
  });

  it("shouldCreate honors enabled and skipCreate", () => {
    expect(c.shouldCreate()).toBe(true);
    const disabled = new DockerContainer({ name: "x", enabled: false, image: "i" });
    expect(disabled.shouldCreate()).toBe(false);
    const skipped = new DockerContainer({ name: "x", skipCreate: true, image: "i" });
    expect(skipped.shouldCreate()).toBe(false);
  });

  it("shouldDelete honors skipDelete (Network skips delete by default)", () => {
    const net = new DockerNetwork({ name: "n" });
    expect(net.shouldDelete()).toBe(false);
    expect(net.shouldCreate()).toBe(true);
  });

  it("resourceKey combines type and name for dedup", () => {
    expect(c.resourceKey()).toBe("Container:api");
  });
});

describe("brand checks survive across constructions", () => {
  it("isInfraResource / isInfraResources detect by brand, not instanceof", () => {
    expect(isInfraResource(new DockerContainer({ name: "a", image: "i" }))).toBe(true);
    expect(isInfraResources(new DockerResources({}))).toBe(true);
    expect(isInfraResource(new DockerResources({}))).toBe(false);
    expect(isInfraResources({})).toBe(false);
    expect(isInfraResource(null)).toBe(false);
  });

  it("plain objects carrying the brand string are recognized (cross-bundle case)", () => {
    expect(isInfraResources({ __infraKind: "resources" })).toBe(true);
    expect(isInfraResource({ __infraKind: "resource" })).toBe(true);
  });
});

describe("InfraResource.saveOutputFile", () => {
  it("writes the inspect output, Env included, owner-only (0600)", () => {
    const c = new DockerContainer({ name: "api", image: "x" });
    const dir = mkdtempSync(join(tmpdir(), "ixora-infra-out-"));
    (c as unknown as { cachedInfraDir: string }).cachedInfraDir = dir;
    c.activeResource = { Config: { Env: ["OPENAI_API_KEY=sk-secret"] } };

    expect(c.saveOutputFile()).toBe(true);

    const file = c.getOutputFilePath()!;
    expect(readFileSync(file, "utf-8")).toContain("sk-secret");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});
