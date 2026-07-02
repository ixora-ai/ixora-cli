import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mock the clone/registration so the create action only exercises flag parsing.
const createMock = vi.fn().mockResolvedValue(null);
vi.mock("../../src/infra/operator.js", async (importOriginal) => {
  const mod = (await importOriginal()) as typeof import(
    "../../src/infra/operator.js"
  );
  return { ...mod, createInfraFromTemplate: createMock };
});

const { createProgram } = await import("../../src/cli.js");

describe("workspace create — --url vs the program-global --url", () => {
  beforeEach(() => {
    createMock.mockClear();
    // The workspace command group is feature-gated (off by default); enable
    // it so createProgram() mounts the real command instead of the stub.
    process.env.IXORA_FEATURE_WORKSPACE = "1";
  });
  afterEach(() => {
    delete process.env.IXORA_FEATURE_WORKSPACE;
  });

  it("passes `--url` through (not swallowed by the global --url)", async () => {
    await createProgram().parseAsync([
      "node",
      "ixora",
      "workspace",
      "create",
      "--url",
      "https://github.com/ibmi-agi/ixora-template",
    ]);
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(createMock.mock.calls[0]![0]).toMatchObject({
      url: "https://github.com/ibmi-agi/ixora-template",
    });
  });

  it("honors the `-u` short flag", async () => {
    await createProgram().parseAsync([
      "node",
      "ixora",
      "workspace",
      "create",
      "-u",
      "https://example.com/repo.git",
    ]);
    expect(createMock.mock.calls[0]![0]).toMatchObject({
      url: "https://example.com/repo.git",
    });
  });

  it("leaves url null when neither flag is given", async () => {
    await createProgram().parseAsync([
      "node",
      "ixora",
      "workspace",
      "create",
      "-t",
      "ibmi-agentos-docker",
    ]);
    expect(createMock.mock.calls[0]![0]).toMatchObject({
      url: null,
      template: "ibmi-agentos-docker",
    });
  });

  it("still accepts the deprecated `infra` alias", async () => {
    await createProgram().parseAsync([
      "node",
      "ixora",
      "infra",
      "create",
      "--url",
      "https://github.com/ibmi-agi/ixora-template",
    ]);
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(createMock.mock.calls[0]![0]).toMatchObject({
      url: "https://github.com/ibmi-agi/ixora-template",
    });
  });
});
