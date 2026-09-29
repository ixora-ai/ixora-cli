import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLI_NAME } from "../../src/lib/constants.js";

// `ixora instances default` and `remove` with no ID. In a terminal with table
// output: `default` chooses an instance or clears the default, `remove`
// chooses one and confirms. Otherwise `default` shows the default as before
// and `remove` requires the ID. Instances are local config: no request.

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/constants.js")>(
    "../../src/lib/constants.js",
  );
  const tmpDir = mkdtempSync(join(tmpdir(), "ixora-instances-pick-"));
  return {
    ...actual,
    IXORA_DIR: tmpDir,
    ENV_FILE: join(tmpDir, ".env"),
    COMPOSE_FILE: join(tmpDir, "docker-compose.yml"),
    SYSTEMS_CONFIG: join(tmpDir, "ixora-systems.yaml"),
  };
});

vi.mock("../../src/lib/compose.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/compose.js")>(
    "../../src/lib/compose.js",
  );
  return { ...actual, writeComposeFile: vi.fn() };
});

const selectFn = vi.fn();
const confirmFn = vi.fn();
vi.mock("@inquirer/prompts", async () => {
  const actual =
    await vi.importActual<typeof import("@inquirer/prompts")>("@inquirer/prompts");
  return { ...actual, select: selectFn, confirm: confirmFn };
});

const { ENV_FILE, SYSTEMS_CONFIG } = await import("../../src/lib/constants.js");
const { createProgram } = await import("../../src/cli.js");
const { readSystems } = await import("../../src/lib/systems.js");
const { readCachedJwt, writeCachedJwt } = await import("../../src/lib/agentos-auth.js");

const TWO = `systems:
  - id: dev
    name: 'Dev'
    kind: external
    url: 'https://dev.acmedev.example.com'
  - id: prod
    name: 'Prod'
    kind: external
    url: 'https://prod.acmedev.example.com'
`;
const NEED_ID = "Error: Give an instance ID, or run in a terminal to be asked (ixora instances list)";
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

/** A terminal on stdin and on stderr, where prompts draw; no identity line on exit. */
function setStdinTTY(isTTY: boolean): void {
  for (const stream of [process.stdin, process.stderr]) {
    Object.defineProperty(stream, "isTTY", { value: isTTY ? true : undefined, configurable: true });
  }
  if (isTTY) process.env.IXORA_NO_IDENTITY = "1";
  else delete process.env.IXORA_NO_IDENTITY;
}

async function run(args: string[]): Promise<void> {
  try {
    await createProgram().parseAsync(["node", "ixora", "instances", ...args]);
  } catch (err) {
    if (!(err instanceof Error && err.message === "__exit__")) throw err;
  }
}

describe("instances default/remove with no ID", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  const logged = () => strip(logSpy.mock.calls.map((c) => String(c[0])).join("\n"));
  const errors = () => strip(errSpy.mock.calls.map((c) => String(c[0])).join("\n"));
  const envFile = () => readFileSync(ENV_FILE, "utf-8");
  const ids = () => readSystems().map((s) => s.id);
  const choices = () =>
    selectFn.mock.calls[0]?.[0].choices as Array<{ name: string; value: string | null }>;

  beforeEach(() => {
    vi.clearAllMocks();
    writeFileSync(SYSTEMS_CONFIG, TWO);
    writeFileSync(ENV_FILE, "IXORA_DEFAULT_INSTANCE='dev'\n");
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setStdinTTY(false);
  });

  describe("default", () => {
    it("sets the instance chosen in a terminal", async () => {
      setStdinTTY(true);
      selectFn.mockResolvedValueOnce("prod");

      await run(["default", "-o", "table"]);

      const [prompt, context] = selectFn.mock.calls[0] ?? [];
      expect(prompt.message).toBe("Default instance (now dev)");
      expect(context).toEqual({ output: process.stderr });
      expect(choices().map((c) => c.value)).toEqual(["dev", "prod", null]);
      expect(strip(choices()[0]?.name ?? "")).toBe("dev  external  (default)");
      expect(choices()[2]?.name).toBe("Clear the default");
      expect(envFile()).toMatch(/IXORA_DEFAULT_INSTANCE=['"]?prod/);
      expect(logged()).toContain("Default instance set to 'prod'");
    });

    it("changes nothing when the current default is chosen", async () => {
      setStdinTTY(true);
      writeFileSync(ENV_FILE, "IXORA_DEFAULT_INSTANCE='dev'\nIXORA_DEFAULT_SYSTEM='old'\n");
      selectFn.mockResolvedValueOnce("dev");

      await run(["default", "-o", "table"]);

      expect(envFile()).toBe("IXORA_DEFAULT_INSTANCE='dev'\nIXORA_DEFAULT_SYSTEM='old'\n");
      expect(stderrSpy.mock.calls.map((c) => String(c[0])).join("")).toContain(
        "dev is already the default instance.",
      );
      expect(logged()).not.toContain("Default instance set");
    });

    it("clears the default when that is chosen", async () => {
      setStdinTTY(true);
      selectFn.mockResolvedValueOnce(null);

      await run(["default", "-o", "table"]);

      expect(envFile()).not.toMatch(/IXORA_DEFAULT_INSTANCE=['"]?dev/);
      expect(logged()).toContain("Default instance cleared");
    });

    it("offers no clear choice when no default is set", async () => {
      setStdinTTY(true);
      writeFileSync(ENV_FILE, "");
      selectFn.mockResolvedValueOnce("dev");

      await run(["default", "-o", "table"]);

      expect(selectFn.mock.calls[0]?.[0].message).toBe("Default instance");
      expect(choices().map((c) => c.value)).toEqual(["dev", "prod"]);
    });

    it.each([
      ["without a terminal", false, "table"],
      ["with -o json in a terminal", true, "json"],
    ])("shows the default %s, as before", async (_label, tty, output) => {
      setStdinTTY(tty);

      await run(["default", "-o", output]);

      expect(selectFn).not.toHaveBeenCalled();
      expect(logged()).toContain("Default instance: dev");
      expect(envFile()).toMatch(/IXORA_DEFAULT_INSTANCE=['"]?dev/);
    });

    it("says to add an instance first when none is configured", async () => {
      setStdinTTY(true);
      writeFileSync(SYSTEMS_CONFIG, "systems:\n");

      await run(["default", "-o", "table"]);

      expect(selectFn).not.toHaveBeenCalled();
      expect(errors()).toContain(
        `Error: No instances configured. Add one first: ixora instances add (or ${CLI_NAME} stack install)`,
      );
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });

  describe("remove", () => {
    it("removes the instance chosen in a terminal once confirmed", async () => {
      setStdinTTY(true);
      selectFn.mockResolvedValueOnce("prod");
      confirmFn.mockResolvedValueOnce(true);

      await run(["remove", "-o", "table"]);

      expect(selectFn.mock.calls[0]?.[0].message).toBe("Instance to remove");
      expect(choices().map((c) => c.value)).toEqual(["dev", "prod"]);
      expect(confirmFn).toHaveBeenCalledWith(
        { message: "Remove instance 'prod'?", default: false },
        { output: process.stderr },
      );
      expect(ids()).toEqual(["dev"]);
      expect(logged()).toContain("Removed instance 'prod'");
    });

    it("removes nothing when the removal is declined", async () => {
      setStdinTTY(true);
      selectFn.mockResolvedValueOnce("prod");
      confirmFn.mockResolvedValueOnce(false);

      await run(["remove", "-o", "table"]);

      expect(ids()).toEqual(["dev", "prod"]);
      expect(stderrSpy).toHaveBeenCalledWith("Nothing changed.\n");
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it("never confirms a removal by an explicit ID", async () => {
      setStdinTTY(true);

      await run(["remove", "prod", "-o", "table"]);

      expect(selectFn).not.toHaveBeenCalled();
      expect(confirmFn).not.toHaveBeenCalled();
      expect(ids()).toEqual(["dev"]);
    });

    it.each([
      ["without a terminal", false, "table"],
      ["with -o json in a terminal", true, "json"],
    ])("requires the ID %s", async (_label, tty, output) => {
      setStdinTTY(tty);

      await run(["remove", "-o", output]);

      expect(selectFn).not.toHaveBeenCalled();
      expect(errors()).toBe(NEED_ID);
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(ids()).toEqual(["dev", "prod"]);
    });

    it("says to add an instance first when none is configured", async () => {
      setStdinTTY(true);
      writeFileSync(SYSTEMS_CONFIG, "systems:\n");

      await run(["remove", "-o", "table"]);

      expect(selectFn).not.toHaveBeenCalled();
      expect(errors()).toContain("Error: No instances configured. Add one first: ixora instances add");
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    describe("an instance signed in with a sign-in key", () => {
      const KEY = "ixp_2mWcExampleExampleExampleExampleExample0aB3xY";
      let fetchFn: ReturnType<typeof vi.fn>;

      beforeEach(() => {
        writeFileSync(ENV_FILE, `SYSTEM_PROD_AGENTOS_KEY='${KEY}'\n`);
        writeCachedJwt(KEY, "jwt-1", 900);
        fetchFn = vi.fn(async () => new Response(null, { status: 204 }));
        vi.stubGlobal("fetch", fetchFn);
      });

      afterEach(() => vi.unstubAllGlobals());

      it("in a terminal, offers to sign out, revokes the key, and drops the JWT cache", async () => {
        setStdinTTY(true);
        confirmFn.mockResolvedValueOnce(true);

        await run(["remove", "prod", "-o", "table"]);

        expect(confirmFn).toHaveBeenCalledWith(
          { message: "Sign out of prod too (revokes its sign-in key on the server)?", default: true },
          { output: process.stderr },
        );
        const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
        expect(url).toBe("https://prod.acmedev.example.com/auth/logout");
        expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
        expect(readCachedJwt(KEY)).toBeNull();
        expect(ids()).toEqual(["dev"]);
        expect(envFile()).not.toContain("SYSTEM_PROD_AGENTOS_KEY");
      });

      it("without a terminal, drops the JWT cache and says the key stays valid", async () => {
        await run(["remove", "prod", "-o", "table"]);

        expect(fetchFn).not.toHaveBeenCalled();
        expect(readCachedJwt(KEY)).toBeNull();
        expect(stderrSpy).toHaveBeenCalledWith(
          "The sign-in key for prod stays valid until it expires. To revoke it, run `ixora logout -i prod` before removing the instance.\n",
        );
        expect(ids()).toEqual(["dev"]);
      });
    });

    it("propagates Ctrl-C at the picker", async () => {
      setStdinTTY(true);
      const cancelled = new Error("User force closed the prompt with SIGINT");
      cancelled.name = "ExitPromptError";
      selectFn.mockRejectedValueOnce(cancelled);

      await expect(run(["remove", "-o", "table"])).rejects.toBe(cancelled);
      expect(ids()).toEqual(["dev", "prod"]);
    });
  });
});
