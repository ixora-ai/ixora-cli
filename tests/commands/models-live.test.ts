import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SAMPLE_ENV } from "../helpers/fixtures.js";

// What `stack models set` tells the user after the live apply: team leaders and
// members switch at runtime, standalone agents only on restart.

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/constants.js")
  >("../../src/lib/constants.js");
  const tmpDir = mkdtempSync(join(tmpdir(), "ixora-models-live-test-"));
  return {
    ...actual,
    IXORA_DIR: tmpDir,
    ENV_FILE: join(tmpDir, ".env"),
    COMPOSE_FILE: join(tmpDir, "docker-compose.yml"),
    SYSTEMS_CONFIG: join(tmpDir, "ixora-systems.yaml"),
  };
});

const applyMock = vi.fn();
vi.mock("../../src/lib/models-live-apply.js", () => ({
  applyModelLive: (...args: unknown[]) => applyMock(...args),
}));

const { ENV_FILE } = await import("../../src/lib/constants.js");
const { cmdModelsSet } = await import("../../src/commands/models.js");

describe("stack models set live apply", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  const output = (): string =>
    logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");

  beforeEach(() => {
    writeFileSync(ENV_FILE, SAMPLE_ENV);
    applyMock.mockReset();
    applyMock.mockResolvedValue({ applied: true, leaders: 2, members: 3 });
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  it("a base change applies to teams live and says agents need a restart", async () => {
    await cmdModelsSet("anthropic:claude-opus-4-6");

    expect(applyMock).toHaveBeenCalledWith("agent");
    const out = output();
    expect(out).toContain("Applied live to 2 team leaders, 3 team members.");
    expect(out).not.toContain("no restart needed");
    expect(out).toContain("Agents pick up the new model on restart.");
    expect(out).toContain("ixora stack restart");
  });

  it("a team-member change applies live with no restart", async () => {
    applyMock.mockResolvedValue({ applied: true, leaders: 0, members: 1 });

    await cmdModelsSet("anthropic:claude-opus-4-6", { teamMember: true });

    const out = output();
    expect(out).toContain("Applied live to 1 team member — no restart needed.");
    expect(out).not.toContain("ixora stack restart");
  });

  it("falls back to the restart hint when nothing was applied", async () => {
    applyMock.mockResolvedValue({ applied: false, leaders: 0, members: 0 });

    await cmdModelsSet("anthropic:claude-opus-4-6");

    const out = output();
    expect(out).not.toContain("Applied live");
    expect(out).toContain("ixora stack restart");
  });
});
