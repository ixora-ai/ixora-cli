import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The interactive fallbacks shared by runtime commands. Asserts:
//   * canPick: a terminal on stdin and stderr, and table output (explicit or a
//     TTY stdout); never with -o json / -o compact / --json, without a
//     terminal, or with stderr redirected (the prompt would not show)
//   * pickOne: the choices go to select on stderr; no enabled choice throws
//     ConfigError(empty) before any prompt
//   * askText: input on stderr, answer trimmed, validate sees the trimmed value
//   * confirmAction: confirm on stderr, default no
//   * needArgument: a ConfigError naming the argument, with the optional hint

const selectFn = vi.fn();
const inputFn = vi.fn();
const confirmFn = vi.fn();

vi.mock("@inquirer/prompts", async () => {
  const actual =
    await vi.importActual<typeof import("@inquirer/prompts")>("@inquirer/prompts");
  return { ...actual, select: selectFn, input: inputFn, confirm: confirmFn };
});

const { canPick, pickOne, askText, confirmAction, needArgument } = await import(
  "../../src/lib/agentos-pick.js"
);
const { ConfigError } = await import("../../src/lib/agentos-errors.js");

function setTTY(stream: NodeJS.ReadStream | NodeJS.WriteStream, isTTY: boolean): void {
  Object.defineProperty(stream, "isTTY", { value: isTTY ? true : undefined, configurable: true });
}

/** A leaf command parsed under a root that owns -o/--output and --json, like the CLI. */
function parsed(args: string[]): Command {
  let leaf: Command | undefined;
  const root = new Command("ixora")
    .option("-o, --output <format>")
    .option("--json [fields]")
    .exitOverride();
  root.command("leaf").action((_opts, cmd: Command) => {
    leaf = cmd;
  });
  root.parse(["node", "ixora", "leaf", ...args]);
  if (!leaf) throw new Error("leaf did not run");
  return leaf;
}

describe("agentos-pick", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    setTTY(process.stdin, false);
    setTTY(process.stdout, false);
    setTTY(process.stderr, false);
  });

  describe("canPick", () => {
    it("is true in a terminal with -o table, -o wide, or a TTY stdout", () => {
      setTTY(process.stdin, true);
      setTTY(process.stderr, true);
      expect(canPick(parsed(["-o", "table"]))).toBe(true);
      expect(canPick(parsed(["-o", "wide"]))).toBe(true);
      setTTY(process.stdout, true);
      expect(canPick(parsed([]))).toBe(true);
    });

    it("is false with -o json, -o compact or --json, even in a terminal", () => {
      setTTY(process.stdin, true);
      setTTY(process.stderr, true);
      setTTY(process.stdout, true);
      expect(canPick(parsed(["-o", "json"]))).toBe(false);
      expect(canPick(parsed(["-o", "compact"]))).toBe(false);
      expect(canPick(parsed(["--json"]))).toBe(false);
    });

    it("is false without a terminal on stdin, or with a piped stdout", () => {
      setTTY(process.stdout, true);
      setTTY(process.stderr, true);
      expect(canPick(parsed(["-o", "table"]))).toBe(false);
      setTTY(process.stdin, true);
      setTTY(process.stdout, false);
      expect(canPick(parsed([]))).toBe(false);
    });

    it("is false when stderr is not a terminal, where the prompt would draw", () => {
      setTTY(process.stdin, true);
      setTTY(process.stdout, true);
      expect(canPick(parsed(["-o", "table"]))).toBe(false);
      expect(canPick(parsed([]))).toBe(false);
    });
  });

  describe("pickOne", () => {
    it("offers the choices on stderr and returns the chosen value", async () => {
      selectFn.mockResolvedValueOnce(2);
      const choices = [
        { name: "one", value: 1, disabled: "taken" },
        { name: "two", value: 2, description: "the second" },
      ];

      await expect(pickOne("Pick", choices, { empty: "none" })).resolves.toBe(2);

      expect(selectFn).toHaveBeenCalledWith({ message: "Pick", choices }, { output: process.stderr });
    });

    it.each([
      ["no choices", []],
      ["only disabled choices", [{ name: "a", value: "a", disabled: true }, { name: "b", value: "b", disabled: "taken" }]],
    ])("with %s throws ConfigError(empty) without prompting", async (_label, choices) => {
      const err = await pickOne("Pick", choices, {
        empty: "No connections yet. Add one first: ixora connections add",
      }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ConfigError);
      expect((err as Error).message).toBe("No connections yet. Add one first: ixora connections add");
      expect(selectFn).not.toHaveBeenCalled();
    });

    it("propagates a Ctrl-C from the prompt", async () => {
      const cancel = Object.assign(new Error("cancelled"), { name: "ExitPromptError" });
      selectFn.mockRejectedValueOnce(cancel);

      await expect(pickOne("Pick", [{ name: "a", value: "a" }], { empty: "none" })).rejects.toBe(cancel);
    });
  });

  describe("askText", () => {
    it("prompts on stderr and trims the answer", async () => {
      inputFn.mockResolvedValueOnce("  db.acmedev.example.com ");

      await expect(askText("Host", { default: "localhost" })).resolves.toBe("db.acmedev.example.com");

      expect(inputFn).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Host", default: "localhost" }),
        { output: process.stderr },
      );
    });

    it("validates the trimmed value", async () => {
      inputFn.mockResolvedValueOnce("alice");
      const validate = vi.fn((v: string) => (v === "alice" ? true : "Not alice"));

      await askText("User", { validate });

      const check = inputFn.mock.calls[0]?.[0].validate as (v: string) => true | string;
      expect(check("  alice ")).toBe(true);
      expect(check("bob")).toBe("Not alice");
      expect(validate).toHaveBeenCalledWith("alice");
    });

    it("passes no validate when none is given", async () => {
      inputFn.mockResolvedValueOnce("x");

      await askText("Anything");

      expect(inputFn.mock.calls[0]?.[0].validate).toBeUndefined();
    });
  });

  describe("confirmAction", () => {
    it("asks on stderr with default no", async () => {
      confirmFn.mockResolvedValueOnce(true);

      await expect(confirmAction("Remove connection acmedev?")).resolves.toBe(true);

      expect(confirmFn).toHaveBeenCalledWith(
        { message: "Remove connection acmedev?", default: false },
        { output: process.stderr },
      );
    });
  });

  describe("needArgument", () => {
    it("names the argument", () => {
      const err = needArgument("a connection name");

      expect(err).toBeInstanceOf(ConfigError);
      expect(err.message).toBe("Give a connection name, or run in a terminal to be asked");
    });

    it("adds the hint", () => {
      expect(needArgument("a connection name", "ixora connections list").message).toBe(
        "Give a connection name, or run in a terminal to be asked (ixora connections list)",
      );
    });
  });
});
