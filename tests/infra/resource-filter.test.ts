import { describe, it, expect } from "vitest";

import { parseResourceFilter } from "../../src/infra/resource-filter.js";

describe("parseResourceFilter", () => {
  it("parses a full ENV:INFRA:GROUP:NAME:TYPE filter", () => {
    expect(parseResourceFilter("dev:docker:web:api:container")).toEqual({
      env: "dev",
      infra: "docker",
      group: "web",
      name: "api",
      type: "container",
    });
  });

  it("treats empty segments as null", () => {
    expect(parseResourceFilter("prd:::s3")).toEqual({
      env: "prd",
      infra: null,
      group: null,
      name: "s3",
      type: null,
    });
  });

  it("fills omitted trailing segments with null", () => {
    expect(parseResourceFilter("dev")).toEqual({
      env: "dev",
      infra: null,
      group: null,
      name: null,
      type: null,
    });
  });

  it("treats a leading empty env as null", () => {
    expect(parseResourceFilter(":docker")).toEqual({
      env: null,
      infra: "docker",
      group: null,
      name: null,
      type: null,
    });
  });
});
