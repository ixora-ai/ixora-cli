import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  existsSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/constants.js")
  >("../../src/lib/constants.js");
  const tmpDir = mkdtempSync(join(tmpdir(), "ixora-agentos-cmd-"));
  return {
    ...actual,
    IXORA_DIR: tmpDir,
    ENV_FILE: join(tmpDir, ".env"),
    SYSTEMS_CONFIG: join(tmpDir, "ixora-systems.yaml"),
  };
});

// Every interactive prompt throws — the non-interactive paths rely on this to
// prove flag parsing never falls back to a prompt.
vi.mock("@inquirer/prompts", () => {
  const fail = (name: string) => () => {
    throw new Error(`unexpected interactive prompt: ${name}`);
  };
  return {
    input: fail("input"),
    password: fail("password"),
    select: fail("select"),
    confirm: fail("confirm"),
  };
});

describe("instances commands", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let ENV_FILE: string;
  let SYSTEMS_CONFIG: string;

  beforeEach(async () => {
    const constants = await import("../../src/lib/constants.js");
    ENV_FILE = constants.ENV_FILE;
    SYSTEMS_CONFIG = constants.SYSTEMS_CONFIG;
    consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  describe("cmdInstancesList (unified directory)", () => {
    it("labels each instance local or remote from its URL, and names entries with no URL", async () => {
      writeFileSync(ENV_FILE, "");
      writeFileSync(
        SYSTEMS_CONFIG,
        `systems:
  - id: local
    name: 'Local'
    url: 'http://127.0.0.1:8000'
  - id: cloud
    name: 'Cloud'
    url: 'https://agentos.example.com'
  - id: old
    name: 'Old stack'
    kind: stack
`,
      );

      const { cmdInstancesList } = await import("../../src/commands/instances.js");
      // The heading and help go through console.log; the table itself is
      // written to stdout by the shared table renderer.
      const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      await cmdInstancesList();
      const table = stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
      const warned = [...errSpy.mock.calls, ...warnSpy.mock.calls, ...consoleSpy.mock.calls]
        .map((c) => String(c[0]))
        .join("\n");
      stdoutSpy.mockRestore();
      errSpy.mockRestore();
      warnSpy.mockRestore();

      expect(table).toMatch(/ID\s+URL\s+LOCATION\s+USER\s+DEFAULT/);
      const line = (id: string) => table.split("\n").find((l) => l.trimStart().startsWith(`${id} `)) ?? "";
      expect(line("local")).toContain("http://127.0.0.1:8000");
      expect(line("local")).toContain("local");
      expect(line("cloud")).toContain("https://agentos.example.com");
      expect(line("cloud")).toContain("remote");
      // A 0.x entry with no URL is not listed, but named.
      expect(line("old")).toBe("");
      expect(warned).toContain("old in");
      expect(warned).toContain("0.x stack entry");
    });

    it("marks only a configured default", async () => {
      // No IXORA_DEFAULT_INSTANCE: the resolver has no `default` fallback, so
      // an instance named `default` gets no marker.
      writeFileSync(ENV_FILE, "");
      writeFileSync(
        SYSTEMS_CONFIG,
        `systems:
  - id: default
    name: 'Default'
    url: 'http://localhost:8000'
  - id: lab
    name: 'Lab'
    url: 'https://lab.example.com'
`,
      );

      const { cmdInstancesList } = await import("../../src/commands/instances.js");
      const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      const table = async (): Promise<string> => {
        stdoutSpy.mockClear();
        await cmdInstancesList();
        return stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
      };
      const line = (t: string, id: string) =>
        t.split("\n").find((l) => l.trimStart().startsWith(`${id} `)) ?? "";

      const unset = await table();
      expect(unset).not.toContain("*");

      writeFileSync(ENV_FILE, "IXORA_DEFAULT_INSTANCE='lab'\n");
      const set = await table();
      stdoutSpy.mockRestore();
      expect(line(set, "lab")).toContain("*");
      expect(line(set, "default")).not.toContain("*");
    });

    it("emits a flat JSON array when --json is passed", async () => {
      writeFileSync(ENV_FILE, "");
      writeFileSync(
        SYSTEMS_CONFIG,
        `systems:
  - id: local
    name: 'Local'
    url: 'http://localhost:8000'
  - id: cloud
    name: 'Cloud'
    kind: external
    url: 'https://agentos.example.com'
`,
      );

      const stdoutSpy = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);

      const { createProgram } = await import("../../src/cli.js");
      await createProgram().parseAsync([
        "node",
        "ixora",
        "instances",
        "list",
        "--json",
      ]);

      const out = stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
      stdoutSpy.mockRestore();
      const parsed = JSON.parse(out);
      expect(parsed).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "local",
            location: "local",
            url: "http://localhost:8000",
          }),
          expect.objectContaining({
            id: "cloud",
            location: "remote",
            url: "https://agentos.example.com",
          }),
        ]),
      );
    });

    it("shows who you are signed in as on each instance, in the table and in JSON", async () => {
      // An unsigned JWT: the column reads its claims without verifying them.
      const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const token = `${part({ alg: "HS256" })}.${part({ sub: "devuser", role: "member" })}.c2ln`;
      const key = "ixp_signinkeyexampleexampleexampleexample0123456";
      const { writeCachedJwt } = await import("../../src/lib/agentos-auth.js");
      writeCachedJwt(key, token, 900);
      writeFileSync(
        ENV_FILE,
        `SYSTEM_LOCAL_AGENTOS_KEY='${key}'\nSYSTEM_CLOUD_AGENTOS_KEY='agno_pat_5vNq3XkR9tLm2WcY7bP0dJ4hF8sA1gE6uZ3iO5nK7qT'\nSYSTEM_FRESH_AGENTOS_KEY='ixp_nevercachedexampleexampleexampleexample01'\n`,
      );
      writeFileSync(
        SYSTEMS_CONFIG,
        `systems:
  - id: local
    name: 'Local'
    url: 'http://localhost:8000'
  - id: cloud
    name: 'Cloud'
    kind: external
    url: 'https://agentos.example.com'
  - id: fresh
    name: 'Fresh'
    kind: external
    url: 'https://fresh.example.com'
  - id: lab
    name: 'Lab'
    kind: external
    url: 'https://lab.example.com'
`,
      );

      const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      const { cmdInstancesList } = await import("../../src/commands/instances.js");
      await cmdInstancesList();
      const table = stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
      stdoutSpy.mockClear();

      expect(table).toMatch(/ID\s+URL\s+LOCATION\s+USER\s+DEFAULT/);
      const line = (id: string) => table.split("\n").find((l) => l.trimStart().startsWith(`${id} `)) ?? "";
      expect(line("local")).toContain("devuser · member");
      expect(line("cloud")).toContain("sa token");
      expect(line("fresh")).toContain("signed in");
      expect(line("fresh")).not.toContain("not signed in");
      expect(line("lab")).toContain("not signed in");

      const { createProgram } = await import("../../src/cli.js");
      await createProgram().parseAsync(["node", "ixora", "instances", "list", "--json"]);
      const rows = JSON.parse(stdoutSpy.mock.calls.map((c) => String(c[0])).join("")) as {
        id: string;
        user: unknown;
      }[];
      stdoutSpy.mockRestore();
      const user = Object.fromEntries(rows.map((r) => [r.id, r.user]));
      expect(user).toEqual({
        local: { name: "devuser", role: "member", kind: "user" },
        cloud: { name: null, role: null, kind: "service_account" },
        fresh: { name: null, role: null, kind: "user" },
        lab: null,
      });
      // Neither the key nor the token is ever printed.
      expect(table).not.toContain("ixp_");
      expect(JSON.stringify(rows)).not.toContain(token);
    });

    it("shows the empty message when nothing is configured", async () => {
      writeFileSync(ENV_FILE, "");
      if (existsSync(SYSTEMS_CONFIG)) unlinkSync(SYSTEMS_CONFIG);

      const { cmdInstancesList } = await import("../../src/commands/instances.js");
      await cmdInstancesList();

      const output = consoleSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(output).toContain("No AgentOS configured");
    });

    it("with only 0.x entries, --json keeps stdout clean JSON and names them on stderr", async () => {
      writeFileSync(ENV_FILE, "");
      writeFileSync(SYSTEMS_CONFIG, `systems:\n  - id: default\n    name: 'Default'\n    kind: stack\n`);
      const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const { createProgram } = await import("../../src/cli.js");
      const { CLI_NAME, UPGRADE_GUIDE_URL } = await import("../../src/lib/constants.js");
      await createProgram().parseAsync(["node", "ixora", "instances", "list", "--json"]);
      const out = stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
      const err = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      expect(JSON.parse(out)).toEqual([]);
      expect(err).toContain("default in");
      expect(err).toContain(`${CLI_NAME} instances remove <id>`);
      expect(err).toContain(UPGRADE_GUIDE_URL);
    });
  });

  describe("cmdInstancesAdd", () => {
    it("registers an instance from flags without prompting", async () => {
      if (existsSync(SYSTEMS_CONFIG)) unlinkSync(SYSTEMS_CONFIG);
      writeFileSync(ENV_FILE, "");

      // The inquirer mock throws on any prompt, so this resolving at all proves
      // --agentos-url/--agentos-key reached the command (no interactive
      // fallback). Guards the program-global collision --url/--key would hit.
      const { createProgram } = await import("../../src/cli.js");
      await createProgram().parseAsync([
        "node",
        "ixora",
        "instances",
        "add",
        "--id",
        "cloud",
        "--name",
        "Cloud AgentOS",
        "--agentos-url",
        "https://ixora.up.railway.app/full",
        "--agentos-key",
        "ixr_test-key-123",
      ]);

      const { readSystems } = await import("../../src/lib/systems.js");
      const cloud = readSystems().find((s) => s.id === "cloud");
      expect(cloud).toEqual({
        id: "cloud",
        name: "Cloud AgentOS",
        url: "https://ixora.up.railway.app/full",
      });
      // The file has no kind line any more.
      expect(readFileSync(SYSTEMS_CONFIG, "utf-8")).not.toContain("kind:");

      // The API key is persisted to .env, not the systems YAML.
      const env = readFileSync(ENV_FILE, "utf-8");
      expect(env).toContain("SYSTEM_CLOUD_AGENTOS_KEY");
      expect(env).toContain("ixr_test-key-123");
    });

    it("warns that a plain-http URL on another host will not get credentials", async () => {
      if (existsSync(SYSTEMS_CONFIG)) unlinkSync(SYSTEMS_CONFIG);
      writeFileSync(ENV_FILE, "");

      const { cmdInstancesAdd } = await import("../../src/commands/instances.js");
      await cmdInstancesAdd({ id: "lab", name: "Lab", url: "http://lab.example.com:8000", key: "agno_pat_x" });

      const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(output).toContain("http://lab.example.com:8000 is plain HTTP to another host");
      expect(output).toContain("--allow-insecure-http");
    });

    it("defaults the optional key to blank when stdin is not a TTY", async () => {
      if (existsSync(SYSTEMS_CONFIG)) unlinkSync(SYSTEMS_CONFIG);
      writeFileSync(ENV_FILE, "");

      const ttyDesc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
      Object.defineProperty(process.stdin, "isTTY", {
        value: false,
        configurable: true,
      });
      try {
        // No --agentos-key against a non-TTY stdin: the key must default to
        // blank, not drop into the password prompt (the inquirer mock throws
        // on any prompt, so reaching this at all proves there was no hang).
        const { cmdInstancesAdd } = await import(
          "../../src/commands/instances.js"
        );
        await cmdInstancesAdd({
          id: "cloud",
          name: "Cloud AgentOS",
          url: "https://agentos.example.com",
        });
      } finally {
        if (ttyDesc) Object.defineProperty(process.stdin, "isTTY", ttyDesc);
        else delete (process.stdin as { isTTY?: boolean }).isTTY;
      }

      const { readSystems } = await import("../../src/lib/systems.js");
      expect(readSystems().find((s) => s.id === "cloud")).toMatchObject({
        id: "cloud",
        url: "https://agentos.example.com",
      });
      // Blank key → no credential written to .env.
      expect(readFileSync(ENV_FILE, "utf-8")).not.toContain(
        "SYSTEM_CLOUD_AGENTOS_KEY",
      );
    });

    it("fails fast with an Error when a required flag is missing and stdin is not a TTY", async () => {
      if (existsSync(SYSTEMS_CONFIG)) unlinkSync(SYSTEMS_CONFIG);
      writeFileSync(ENV_FILE, "");

      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const exitSpy = vi.spyOn(process, "exit").mockImplementation(((): never => {
        throw new Error("process.exit called");
      }) as never);
      const ttyDesc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
      Object.defineProperty(process.stdin, "isTTY", {
        value: false,
        configurable: true,
      });

      try {
        const { cmdInstancesAdd } = await import(
          "../../src/commands/instances.js"
        );
        // Missing --agentos-url against a non-TTY stdin: must die with an
        // actionable Error, never hang on a prompt against the closed stdin.
        await expect(
          cmdInstancesAdd({ id: "cloud", name: "Cloud AgentOS" }),
        ).rejects.toThrow("process.exit called");

        expect(exitSpy).toHaveBeenCalledWith(1);
        const errOut = errSpy.mock.calls.map((c) => String(c[0])).join("\n");
        expect(errOut).toContain("Error:");
        expect(errOut).toContain("--agentos-url is required");

        // Deterministic exit with nothing persisted.
        const { readSystems } = await import("../../src/lib/systems.js");
        expect(readSystems().find((s) => s.id === "cloud")).toBeUndefined();
      } finally {
        if (ttyDesc) Object.defineProperty(process.stdin, "isTTY", ttyDesc);
        else delete (process.stdin as { isTTY?: boolean }).isTTY;
        exitSpy.mockRestore();
        errSpy.mockRestore();
      }
    });

    it("refuses an id a 0.x entry still holds", async () => {
      writeFileSync(SYSTEMS_CONFIG, `systems:\n  - id: default\n    name: 'Default'\n    kind: stack\n`);
      const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("process.exit called");
      });
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const { cmdInstancesAdd } = await import("../../src/commands/instances.js");
        await expect(
          cmdInstancesAdd({ id: "default", name: "Local", url: "http://127.0.0.1:8000", key: "agno_pat_x" }),
        ).rejects.toThrow("process.exit called");

        const errOut = errSpy.mock.calls.map((c) => String(c[0])).join("\n");
        expect(errOut).toContain("is a 0.x entry");
        expect(errOut).toContain("instances remove default");
        // The 0.x entry is untouched and no second entry was written.
        expect(readFileSync(SYSTEMS_CONFIG, "utf8").match(/id: default/g)).toHaveLength(1);
      } finally {
        exitSpy.mockRestore();
        errSpy.mockRestore();
      }
    });
  });

  describe("cmdInstancesDefault", () => {
    it("sets and clears the default instance", async () => {
      writeFileSync(
        SYSTEMS_CONFIG,
        `systems:
  - id: dev
    name: 'Dev'
    url: 'http://localhost:8000'
`,
      );
      writeFileSync(ENV_FILE, "");

      const { cmdInstancesDefault } = await import(
        "../../src/commands/instances.js"
      );
      cmdInstancesDefault("dev", {});
      expect(readFileSync(ENV_FILE, "utf-8")).toMatch(
        /IXORA_DEFAULT_INSTANCE=['"]?dev/,
      );

      cmdInstancesDefault(undefined, { clear: true });
      expect(readFileSync(ENV_FILE, "utf-8")).not.toMatch(
        /IXORA_DEFAULT_INSTANCE=['"]?dev/,
      );
    });
  });

  describe("instances remove", () => {
    it("prunes the entry from the directory", async () => {
      writeFileSync(ENV_FILE, "SYSTEM_CLOUD_AGENTOS_KEY='k'\n");
      writeFileSync(
        SYSTEMS_CONFIG,
        `systems:
  - id: cloud
    name: 'Cloud'
    kind: external
    url: 'https://agentos.example.com'
`,
      );

      const { createProgram } = await import("../../src/cli.js");
      await createProgram().parseAsync([
        "node",
        "ixora",
        "instances",
        "remove",
        "cloud",
      ]);

      const { readSystems } = await import("../../src/lib/systems.js");
      expect(readSystems().find((s) => s.id === "cloud")).toBeUndefined();
    });
  });
});
