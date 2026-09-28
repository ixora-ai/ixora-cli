import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/lib/constants.js", async (importOriginal) => {
  const dir = mkdtempSync(join(tmpdir(), "ixora-secrets-status-"));
  return {
    ...(await importOriginal<typeof import("../../src/lib/constants.js")>()),
    ENV_FILE: join(dir, ".env"),
  };
});

vi.mock("../../src/lib/secrets.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/secrets.js")>()),
  keyringStatus: () => ({ available: true }),
}));

const { ENV_FILE } = await import("../../src/lib/constants.js");
const { KEYRING_SERVICE } = await import("../../src/lib/flavor.js");
const { cmdSecretsStatus } = await import("../../src/commands/secrets.js");

describe("stack secrets status", () => {
  it("names the keyring service this build uses", () => {
    writeFileSync(ENV_FILE, "GHCR_TOKEN='ref+keyring://GHCR_TOKEN'\n");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    cmdSecretsStatus();

    const output = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain(`service "${KEYRING_SERVICE}"`);
    log.mockRestore();
  });
});
