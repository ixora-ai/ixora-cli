import { describe, it, expect, beforeEach, afterEach } from "vitest";

// The lifecycle verbs filter by infra with `--infra` only: a `-i` short flag
// lost to the program-global `-i, --instance`, so `workspace up -i docker`
// targeted an instance and never filtered.

const { createProgram } = await import("../../src/cli.js");

describe("workspace lifecycle --infra", () => {
  beforeEach(() => {
    process.env.IXORA_FEATURE_WORKSPACE = "1";
  });
  afterEach(() => {
    delete process.env.IXORA_FEATURE_WORKSPACE;
  });

  it.each(["up", "down", "patch", "restart"])(
    "`workspace %s --infra docker` reaches the command's own options",
    async (verb) => {
      const program = createProgram();
      const workspace = program.commands.find((c) => c.name() === "workspace")!;
      const command = workspace.commands.find((c) => c.name() === verb)!;
      expect(command.options.some((o) => o.short === "-i")).toBe(false);

      let seen: Record<string, unknown> | undefined;
      command.action((_filter: unknown, opts: Record<string, unknown>) => {
        seen = opts;
      });
      await program.parseAsync(["node", "ixora", "workspace", verb, "--infra", "docker"]);

      expect(seen).toMatchObject({ infra: "docker" });
    },
  );
});
