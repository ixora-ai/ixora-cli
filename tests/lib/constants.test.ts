import { describe, it, expect } from "vitest";
import {
  SCRIPT_VERSION,
  CLI_NAME,
  IXORA_DIR,
  IXORA_DIR_DISPLAY,
  PACKAGE_NAME,
  SYSTEMS_CONFIG,
  ENV_FILE,
  LOCAL_UI_URL,
} from "../../src/lib/constants.js";
import { KEYRING_SERVICE } from "../../src/lib/secrets.js";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = JSON.parse(
  readFileSync(
    join(fileURLToPath(import.meta.url), "..", "..", "..", "package.json"),
    "utf8",
  ),
) as { name: string; version: string; bin: Record<string, string> };

describe("constants", () => {
  it("matches the version in package.json", () => {
    expect(SCRIPT_VERSION).toBe(pkg.version);
  });

  it("sets correct paths under ~/.ixora-v1", () => {
    const expected = join(homedir(), ".ixora-v1");
    expect(IXORA_DIR).toBe(expected);
    expect(IXORA_DIR_DISPLAY).toBe("~/.ixora-v1");
    expect(SYSTEMS_CONFIG).toBe(join(expected, "ixora-systems.yaml"));
    expect(ENV_FILE).toBe(join(expected, ".env"));
  });

  // The v1-dev flavor runs beside the released @ibm/ixora 0.7.x, whose values
  // are ixora / ~/.ixora; neither may collide.
  it("names the v1-dev command and package, apart from the released ixora", () => {
    expect(CLI_NAME).toBe("ixora-v1");
    expect(PACKAGE_NAME).toBe("@ibm/ixora-v1");
    expect(PACKAGE_NAME).toBe(pkg.name);
    expect(Object.keys(pkg.bin)).toEqual([CLI_NAME, "ixora-use"]);
  });

  it("uses its own keyring service", () => {
    expect(KEYRING_SERVICE).toBe("ixora-v1");
  });

  it("points a local instance's UI at the release compose file's default port", () => {
    expect(LOCAL_UI_URL).toBe("http://localhost:13000");
  });
});
