import { afterAll, describe, it, expect } from "vitest";

// agno replaces a run's user_id with the caller's token subject on a
// signed-in instance, so every `--user-id` on run/continue must say it is
// honoured only without auth.

process.env.IXORA_FEATURE_WORKFLOWS = "1";
const { createProgram } = await import("../../src/cli.js");

describe("--user-id help on runs", () => {
  afterAll(() => {
    delete process.env.IXORA_FEATURE_WORKFLOWS;
  });

  it.each([
    ["agents", "run"],
    ["agents", "continue"],
    ["teams", "run"],
    ["teams", "continue"],
    ["workflows", "run"],
    ["workflows", "continue"],
  ])("%s %s", (group, sub) => {
    const cmd = createProgram()
      .commands.find((c) => c.name() === group)
      ?.commands.find((c) => c.name() === sub);
    const userId = cmd?.options.find((o) => o.long === "--user-id");
    expect(userId?.description).toContain("ignored on a signed-in instance");
    expect(userId?.description).toContain("IXORA_AUTH=none");
  });
});
