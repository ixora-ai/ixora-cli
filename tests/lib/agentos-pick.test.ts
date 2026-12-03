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
//   * pickArgument: without a terminal, needArgument before any request; in
//     one, the loaded choices, the message saying when only a page is shown
//   * rowChoices / pageChoices: label, dim details, short id; rows without an
//     id left out

const selectFn = vi.fn();
const inputFn = vi.fn();
const confirmFn = vi.fn();

vi.mock("@inquirer/prompts", async () => {
  const actual =
    await vi.importActual<typeof import("@inquirer/prompts")>("@inquirer/prompts");
  return { ...actual, select: selectFn, input: inputFn, confirm: confirmFn };
});

const {
  canPick,
  pickOne,
  askText,
  confirmAction,
  needArgument,
  pickArgument,
  rowChoices,
  pageChoices,
} = await import(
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

  describe("pickArgument", () => {
    const opts = {
      what: "a session ID",
      listCommand: "ixora sessions list",
      message: "Session",
      empty: "No sessions.",
    };

    it("throws needArgument without a terminal, before loading anything", async () => {
      const load = vi.fn();

      await expect(pickArgument(parsed(["-o", "json"]), { ...opts, load })).rejects.toThrow(
        "Give a session ID, or run in a terminal to be asked (ixora sessions list)",
      );
      expect(load).not.toHaveBeenCalled();
    });

    it("picks from the loaded choices and says when only a page is shown", async () => {
      setTTY(process.stdin, true);
      setTTY(process.stderr, true);
      selectFn.mockResolvedValueOnce("s2");
      const choices = [
        { name: "one", value: "s1" },
        { name: "two", value: "s2" },
      ];

      const id = await pickArgument(parsed(["-o", "table"]), {
        ...opts,
        load: async () => ({ choices, total: 5 }),
      });

      expect(id).toBe("s2");
      expect(selectFn).toHaveBeenCalledWith(
        { message: "Session (2 of 5)", choices, default: undefined },
        { output: process.stderr },
      );
    });

    it("throws the empty message when there is nothing to choose", async () => {
      setTTY(process.stdin, true);
      setTTY(process.stderr, true);

      await expect(
        pickArgument(parsed(["-o", "table"]), { ...opts, load: async () => ({ choices: [] }) }),
      ).rejects.toThrow("No sessions.");
      expect(selectFn).not.toHaveBeenCalled();
    });
  });

  describe("rowChoices", () => {
    it("shows the label, the details and the short id; leaves out rows without an id", () => {
      const uuid = "0a1b2c3d-1111-2222-3333-444455556666";
      const rows = [
        { id: uuid, name: "nightly\nreport", type: "agent", when: "" },
        { id: "plain", name: "", type: "team" },
        { id: "same", name: "same" },
        { name: "no id" },
      ];

      const choices = rowChoices(rows, "id", (r) => ({ label: r.name, details: [r.type, r.when] }));

      expect(choices).toEqual([
        { name: "nightly  agent · 0a1b2c3d", value: uuid },
        { name: "plain  team", value: "plain" },
        { name: "same", value: "same" },
      ]);
    });

    it("cuts a long label to 60 characters", () => {
      const [choice] = rowChoices([{ id: "m1", text: "x".repeat(80) }], "id", (r) => ({ label: r.text }));

      expect(choice.name).toBe(`${"x".repeat(59)}…  m1`);
    });
  });

  describe("pageChoices", () => {
    it("reads data and meta.total_count from a paginated response", () => {
      const page = { data: [{ session_id: "s1", session_name: "a" }], meta: { total_count: 9 } };

      expect(pageChoices(page, "session_id", (r) => ({ label: r.session_name }))).toEqual({
        choices: [{ name: "a  s1", value: "s1" }],
        total: 9,
      });
    });
  });
});
