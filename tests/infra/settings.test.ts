import { describe, it, expect } from "vitest";

import { InfraSettings, isInfraSettings } from "../../src/infra/settings.js";

describe("InfraSettings", () => {
  it("derives env keys from infraName + env when not provided", () => {
    const s = new InfraSettings({ infraName: "acme", infraRoot: "/tmp/acme" });
    expect(s.devKey).toBe("acme-dev");
    expect(s.stgKey).toBe("acme-stg");
    expect(s.prdKey).toBe("acme-prd");
    expect(s.testKey).toBe("acme-test");
  });

  it("respects explicitly provided keys", () => {
    const s = new InfraSettings({ infraName: "acme", infraRoot: "/x", devKey: "custom" });
    expect(s.devKey).toBe("custom");
  });

  it("combines public+private subnets into awsSubnetIds when unset", () => {
    const s = new InfraSettings({
      infraName: "acme",
      infraRoot: "/x",
      awsPublicSubnets: ["pub-1"],
      awsPrivateSubnets: ["priv-1"],
    });
    expect(s.awsSubnetIds).toEqual(["pub-1", "priv-1"]);
  });

  it("does not override explicitly set awsSubnetIds", () => {
    const s = new InfraSettings({
      infraName: "acme",
      infraRoot: "/x",
      awsSubnetIds: ["explicit"],
      awsPublicSubnets: ["pub-1"],
    });
    expect(s.awsSubnetIds).toEqual(["explicit"]);
  });

  it("requires infraName and infraRoot", () => {
    // @ts-expect-error intentionally missing required fields
    expect(() => new InfraSettings({ infraName: "x" })).toThrow();
  });

  it("is recognized by brand", () => {
    expect(isInfraSettings(new InfraSettings({ infraName: "a", infraRoot: "/b" }))).toBe(true);
    expect(isInfraSettings({})).toBe(false);
  });
});
