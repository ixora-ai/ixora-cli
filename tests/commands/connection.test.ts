import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  SAMPLE_ENV,
  SAMPLE_SYSTEMS_YAML_SINGLE,
} from "../helpers/fixtures.js";

// Point ENV_FILE / SYSTEMS_CONFIG at a temp dir so the command touches a
// throwaway .env instead of the real ~/.ixora/.env.
vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/constants.js")
  >("../../src/lib/constants.js");
  const tmpDir = mkdtempSync(join(tmpdir(), "ixora-conn-test-"));
  return {
    ...actual,
    IXORA_DIR: tmpDir,
    ENV_FILE: join(tmpDir, ".env"),
    COMPOSE_FILE: join(tmpDir, "docker-compose.yml"),
    SYSTEMS_CONFIG: join(tmpDir, "ixora-systems.yaml"),
  };
});

const JDBC_KEY = "SYSTEM_DEFAULT_JDBC_OPTIONS";

describe("stack connection commands", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let ENV_FILE: string;
  let SYSTEMS_CONFIG: string;

  beforeEach(async () => {
    const constants = await import("../../src/lib/constants.js");
    ENV_FILE = constants.ENV_FILE;
    SYSTEMS_CONFIG = constants.SYSTEMS_CONFIG;
    writeFileSync(ENV_FILE, SAMPLE_ENV);
    writeFileSync(SYSTEMS_CONFIG, SAMPLE_SYSTEMS_YAML_SINGLE);
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit");
    });
  });

  afterEach(() => {
    logSpy.mockRestore();
    errSpy.mockRestore();
    exitSpy.mockRestore();
  });

  const env = () => readFileSync(ENV_FILE, "utf-8");
  const out = () => logSpy.mock.calls.map((c) => c[0]).join("\n");

  describe("show", () => {
    it("reports read-call read-only by default", async () => {
      const { cmdConnectionShow } = await import(
        "../../src/commands/connection.js"
      );
      cmdConnectionShow("default");
      const output = out();
      expect(output).toContain("access");
      expect(output).toContain("read call");
      expect(output).toContain("(default)");
    });

    it("errors on an unknown instance", async () => {
      const { cmdConnectionShow } = await import(
        "../../src/commands/connection.js"
      );
      expect(() => cmdConnectionShow("nope")).toThrow("process.exit");
      const errOut = errSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(errOut).toContain("nope");
    });
  });

  describe("set", () => {
    it("keeps access=read call sticky when setting another option", async () => {
      const { cmdConnectionSet } = await import(
        "../../src/commands/connection.js"
      );
      cmdConnectionSet("default", "naming", "system");
      expect(env()).toContain(
        `${JDBC_KEY}='access=read call;naming=system'`,
      );
    });

    it("warns and enables writes when access=all", async () => {
      const { cmdConnectionSet } = await import(
        "../../src/commands/connection.js"
      );
      cmdConnectionSet("default", "access", "all");
      expect(env()).toContain(`${JDBC_KEY}='access=all'`);
      expect(out()).toContain("Warning");
    });

    it("respects an explicit access=all when adding more options", async () => {
      const { cmdConnectionSet } = await import(
        "../../src/commands/connection.js"
      );
      cmdConnectionSet("default", "access", "all");
      cmdConnectionSet("default", "libraries", "QGPL,MYLIB");
      expect(env()).toContain(
        `${JDBC_KEY}='access=all;libraries=QGPL,MYLIB'`,
      );
    });

    it("rejects an empty key", async () => {
      const { cmdConnectionSet } = await import(
        "../../src/commands/connection.js"
      );
      expect(() => cmdConnectionSet("default", "  ", "x")).toThrow(
        "process.exit",
      );
    });

    it("rejects a value containing the ';' delimiter", async () => {
      const { cmdConnectionSet } = await import(
        "../../src/commands/connection.js"
      );
      expect(() => cmdConnectionSet("default", "naming", "a;b")).toThrow(
        "process.exit",
      );
    });
  });

  describe("unset", () => {
    it("drops the env key when reverting to the pure default", async () => {
      const { cmdConnectionSet, cmdConnectionUnset } = await import(
        "../../src/commands/connection.js"
      );
      cmdConnectionSet("default", "naming", "system");
      expect(env()).toContain(JDBC_KEY);
      cmdConnectionUnset("default", "naming");
      expect(env()).not.toContain(JDBC_KEY);
    });

    it("unset access reverts to the read-call default", async () => {
      const { cmdConnectionSet, cmdConnectionUnset } = await import(
        "../../src/commands/connection.js"
      );
      cmdConnectionSet("default", "access", "all");
      cmdConnectionUnset("default", "access");
      // access=all removed -> pure default -> key dropped -> compose fallback
      expect(env()).not.toContain(JDBC_KEY);
    });

    it("is a no-op for an option that is not set", async () => {
      const { cmdConnectionUnset } = await import(
        "../../src/commands/connection.js"
      );
      cmdConnectionUnset("default", "naming");
      expect(existsSync(ENV_FILE)).toBe(true);
      expect(env()).not.toContain(JDBC_KEY);
    });
  });

  describe("effectiveAccess", () => {
    it("returns the read-call default for an unconfigured instance", async () => {
      const { effectiveAccess } = await import(
        "../../src/commands/connection.js"
      );
      expect(effectiveAccess("default")).toEqual({
        access: "read call",
        isDefault: true,
      });
    });

    it("reflects an explicit access value", async () => {
      const { cmdConnectionSet, effectiveAccess } = await import(
        "../../src/commands/connection.js"
      );
      cmdConnectionSet("default", "access", "all");
      expect(effectiveAccess("default")).toEqual({
        access: "all",
        isDefault: false,
      });
    });
  });
});
